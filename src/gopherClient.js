const { looksLikeIncompleteCodeResponse, normalizeBaseUrl, sanitizeModelList } = require('./shared');

class GopherChatClient {
  async listModelDetails(baseUrl, options = {}) {
    const response = await this.fetchResponse({
      baseUrl,
      path: '/api/tags',
      timeoutMs: options.timeoutMs ?? 10000,
      maxRetries: options.maxRetries ?? 0,
      signal: options.signal
    });

    const payload = await response.json();
    return Array.isArray(payload?.models) ? payload.models : [];
  }

  async listModels(baseUrl, options = {}) {
    return sanitizeModelList({
      models: await this.listModelDetails(baseUrl, options)
    });
  }

  async chat(request, callbacks = {}) {
    const baseMessages = cloneMessages(request.messages);
    const maxContinuations = request.autoContinueResponses === false
      ? 0
      : Math.max(0, Number(request.maxContinuations) || 0);
    const maxRetries = request.maxRetries ?? 1;
    let fullResponse = '';
    let finalMeta = null;
    let requestMessages = baseMessages;

    for (let continuation = 0; continuation <= maxContinuations; continuation += 1) {
      let result;
      try {
        result = await this.chatOnce({
          ...request,
          messages: requestMessages,
          maxRetries: continuation === 0 ? maxRetries : 0,
          timeoutMs: continuation === 0
            ? request.timeoutMs
            : getContinuationTimeoutMs(request)
        }, callbacks);
      } catch (error) {
        if (continuation > 0 && fullResponse) {
          callbacks.onStatus?.('Continuation stalled. Returning the current response.');
          return fullResponse;
        }

        throw error;
      }

      finalMeta = result.meta;
      fullResponse += trimContinuationOverlap(fullResponse, result.content);

      if (!shouldContinueChatResponse(request, finalMeta, fullResponse, continuation, maxContinuations)) {
        return fullResponse;
      }

      callbacks.onStatus?.(
        shouldContinueForIncompleteCode(request, finalMeta, fullResponse)
          ? `Code response is still incomplete. Continuing with ${request.model}...`
          : `Response hit the token limit. Continuing with ${request.model}...`
      );
      requestMessages = [
        ...baseMessages,
        {
          role: 'assistant',
          content: fullResponse
        },
        {
          role: 'user',
          content: buildContinuationPrompt(fullResponse, {
            preferCompleteCode: request.preferCompleteCode,
            languageHint: request.codeLanguageHint
          })
        }
      ];
    }

    return fullResponse;
  }

  async generate(request, callbacks = {}) {
    const maxRetries = request.maxRetries ?? 0;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      callbacks.onStatus?.(attempt === 0 ? 'Connecting to Ollama...' : `Retrying Ollama request (${attempt}/${maxRetries})...`);

      try {
        const response = await this.fetchResponse({
          baseUrl: request.baseUrl,
          path: '/api/generate',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: request.model,
            prompt: request.prompt,
            suffix: request.suffix,
            stream: request.stream ?? false,
            raw: request.raw ?? true,
            keep_alive: request.keepAlive,
            options: request.options
          }),
          timeoutMs: request.timeoutMs ?? 10000,
          maxRetries: 0,
          signal: request.signal
        });

        if (request.stream && response.body) {
          callbacks.onStatus?.(`Streaming from ${request.model}...`);

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let fullResponse = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              fullResponse += this.handleChunk(line, callbacks, 'response').content;
            }
          }

          if (buffer.trim()) {
            fullResponse += this.handleChunk(buffer, callbacks, 'response').content;
          }

          return fullResponse;
        }

        const payload = await response.json();
        const content = payload.response ?? '';
        if (content) {
          callbacks.onToken?.(content);
        }
        return content;
      } catch (error) {
        if (!shouldRetry(error, attempt, maxRetries)) {
          throw error;
        }
      }
    }

    throw new Error('Ollama request failed after exhausting retries.');
  }

  async warmModel(request) {
    await this.fetchResponse({
      baseUrl: request.baseUrl,
      path: '/api/generate',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: request.model,
        prompt: request.prompt ?? '',
        stream: false,
        raw: true,
        keep_alive: request.keepAlive,
        options: {
          temperature: 0,
          num_predict: 0,
          ...(request.options || {})
        }
      }),
      timeoutMs: request.timeoutMs ?? 10000,
      maxRetries: 0,
      signal: request.signal
    }).then((response) => response.json()).catch((error) => {
      if (error instanceof Error && error.name === 'AbortError') {
        return null;
      }

      throw error;
    });
  }

  handleChunk(rawLine, callbacks, contentKey = 'message') {
    const line = rawLine.trim();
    if (!line) {
      return { content: '', meta: null };
    }

    const chunk = JSON.parse(line);

    if (chunk.error) {
      throw new Error(chunk.error);
    }

    const content = contentKey === 'response'
      ? chunk.response ?? ''
      : chunk.message?.content ?? '';
    if (content) {
      callbacks.onToken?.(content);
    }

    return {
      content,
      meta: chunk.done ? chunk : null
    };
  }

  async chatOnce(request, callbacks = {}) {
    const maxRetries = request.maxRetries ?? 1;
    const shouldStream = request.stream ?? true;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      callbacks.onStatus?.(attempt === 0 ? 'Connecting to Ollama...' : `Retrying Ollama request (${attempt}/${maxRetries})...`);

      try {
        const response = await this.fetchResponse({
          baseUrl: request.baseUrl,
          path: '/api/chat',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: request.model,
            messages: request.messages,
            stream: shouldStream,
            keep_alive: request.keepAlive,
            options: request.options
          }),
          timeoutMs: request.timeoutMs ?? 300000,
          maxRetries: 0,
          signal: request.signal
        });

        if (!shouldStream || !response.body) {
          const payload = await response.json();
          const content = payload.message?.content ?? '';
          if (content) {
            callbacks.onToken?.(content);
          }
          return {
            content,
            meta: payload
          };
        }

        callbacks.onStatus?.(`Streaming from ${request.model}...`);

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullResponse = '';
        let finalMeta = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const chunk = this.handleChunk(line, callbacks);
            fullResponse += chunk.content;
            finalMeta = chunk.meta || finalMeta;
          }
        }

        if (buffer.trim()) {
          const chunk = this.handleChunk(buffer, callbacks);
          fullResponse += chunk.content;
          finalMeta = chunk.meta || finalMeta;
        }

        return {
          content: fullResponse,
          meta: finalMeta
        };
      } catch (error) {
        if (!shouldRetry(error, attempt, maxRetries)) {
          throw error;
        }
      }
    }

    throw new Error('Ollama request failed after exhausting retries.');
  }

  async fetchResponse(options) {
    const requestSignal = createRequestSignal(options.signal, options.timeoutMs ?? 10000);

    try {
      const response = await fetch(`${normalizeBaseUrl(options.baseUrl)}${options.path}`, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        signal: requestSignal.signal
      });

      if (!response.ok) {
        const error = new Error(await safeReadError(response));
        error.status = response.status;
        throw error;
      }

      return response;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        if (requestSignal.didTimeout()) {
          throw new Error(`Ollama request to ${normalizeBaseUrl(options.baseUrl)} timed out after ${options.timeoutMs}ms.`);
        }

        throw error;
      }

      if (error instanceof Error && error.status) {
        throw error;
      }

      throw new Error(`Could not reach Ollama at ${normalizeBaseUrl(options.baseUrl)}.`);
    } finally {
      requestSignal.cleanup();
    }
  }
}

function cloneMessages(messages) {
  return Array.isArray(messages)
    ? messages.map((message) => ({
        role: message?.role,
        content: message?.content
      }))
    : [];
}

function trimContinuationOverlap(existing, next) {
  const source = String(existing || '');
  const candidate = normalizeContinuationCandidate(source, String(next || ''));

  if (!source || !candidate) {
    return candidate;
  }

  const sourceWindow = source.slice(-200);
  const maxOverlap = Math.min(sourceWindow.length, candidate.length, 200);

  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (sourceWindow.slice(-overlap) === candidate.slice(0, overlap)) {
      return candidate.slice(overlap);
    }
  }

  return candidate;
}

function normalizeContinuationCandidate(existing, candidate) {
  let normalized = String(candidate || '');
  if (!normalized) {
    return normalized;
  }

  if (/```/.test(existing)) {
    normalized = normalized.replace(/^\s*```[a-zA-Z0-9_-]*\s*\n/, '');
  }

  const existingShebang = String(existing || '').match(/^\s*(#!\/[^\n]+)/)?.[1];
  const candidateShebang = normalized.match(/^\s*(#!\/[^\n]+)/)?.[1];
  if (existingShebang && candidateShebang && existingShebang === candidateShebang) {
    normalized = normalized.replace(/^\s*#!\/[^\n]+\n?/, '');
  }

  return normalized;
}

function shouldContinueChatResponse(request, meta, responseSoFar, continuation, maxContinuations) {
  if (request.autoContinueResponses === false || continuation >= maxContinuations) {
    return false;
  }

  const doneReason = String(meta?.done_reason || meta?.doneReason || '').trim().toLowerCase();
  if (doneReason === 'length' || doneReason === 'max_tokens') {
    return true;
  }

  const predictedLimit = Number(request.options?.num_predict);
  const evalCount = Number(meta?.eval_count || meta?.evalCount);
  if (!doneReason
    && Number.isFinite(predictedLimit)
    && predictedLimit > 0
    && Number.isFinite(evalCount)
    && evalCount >= predictedLimit) {
    return true;
  }

  return shouldContinueForIncompleteCode(request, meta, responseSoFar);
}

function shouldContinueForIncompleteCode(request, meta, responseSoFar) {
  if (!request.preferCompleteCode) {
    return false;
  }

  const doneReason = String(meta?.done_reason || meta?.doneReason || '').trim().toLowerCase();
  if (doneReason === 'length' || doneReason === 'max_tokens') {
    return true;
  }

  if (hasOpenCodeFence(responseSoFar)) {
    return true;
  }

  return looksLikeAbruptCodeEnding(responseSoFar, request.codeLanguageHint);
}

function buildContinuationPrompt(responseSoFar, options = {}) {
  const normalized = String(responseSoFar || '');
  const openCodeFence = hasOpenCodeFence(normalized);
  const incompleteCode = Boolean(options.preferCompleteCode)
    && (openCodeFence || looksLikeAbruptCodeEnding(normalized, options.languageHint));

  if (openCodeFence) {
    return 'Continue exactly from where you stopped. Do not repeat any previous text. Stay inside the current code block until the code is complete, then close the fence if needed.';
  }

  if (incompleteCode) {
    return 'Continue exactly from where you stopped. Do not repeat any previous text. Finish the code completely. Re-open a fenced code block only if needed to continue the same snippet.';
  }

  return 'Continue exactly from where you stopped. Do not repeat any previous text. Finish the same answer only.';
}

function hasOpenCodeFence(value) {
  return (String(value || '').match(/```/g) || []).length % 2 === 1;
}

function looksLikeAbruptCodeEnding(value, languageHint = '') {
  const normalized = String(value || '').replace(/\r/g, '').trimEnd();
  if (!normalized) {
    return false;
  }

  const language = String(languageHint || '').trim().toLowerCase();
  const snippet = String(normalized).trimEnd();
  const lastLine = snippet.split('\n').map((line) => line.trimEnd()).filter(Boolean).at(-1) || '';
  const tail = lastLine.trim();
  if (!tail) {
    return false;
  }

  if (/[([{]$/.test(tail) || /(?:=>|=|:|,|\.|\+|-|\*|\/|%|&&|\|\|)\s*$/.test(tail)) {
    return true;
  }

  if (/\b(?:return|const|let|var|export|import|from|extends|implements|throws|throw|await|yield|case|new)\s*$/i.test(tail)) {
    return true;
  }

  if (['python', 'py', 'yaml', 'yml'].includes(language) && /:$/.test(tail)) {
    return true;
  }

  return false;
}

function getContinuationTimeoutMs(request) {
  const configured = Number(request.continuationTimeoutMs);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }

  return Math.min(Number(request.timeoutMs) || 300000, 45000);
}

function shouldRetry(error, attempt, maxRetries) {
  if (attempt >= maxRetries) {
    return false;
  }

  if (error instanceof Error && error.name === 'AbortError') {
    return false;
  }

  if (error instanceof Error && typeof error.status === 'number' && error.status < 500) {
    return false;
  }

  return true;
}

function createRequestSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const abortFromExternalSignal = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', abortFromExternalSignal, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', abortFromExternalSignal);
      }
    }
  };
}

async function safeReadError(response) {
  try {
    const text = await response.text();
    if (text.trim()) {
      return `Ollama request failed (${response.status}): ${text.trim()}`;
    }
  } catch {
    // Ignore body parsing failures and fall back to status text below.
  }

  return `Ollama request failed (${response.status} ${response.statusText}).`;
}

module.exports = {
  GopherChatClient
};
