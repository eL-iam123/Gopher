const vscode = require('vscode');
const { ModelEngine } = require('./modelEngine');
const {
  buildInlinePrompt,
  cleanInlineCompletionText,
  trimCompletionPrefixOverlap,
  trimCompletionSuffixOverlap
} = require('./shared');

class GopherInlineCompletionProvider {
  constructor({ getConfig, outputChannel }) {
    this.getConfig = getConfig;
    this.outputChannel = outputChannel;
    this.engine = new ModelEngine();
    this.lastRefreshAt = 0;
    this.refreshPromise = null;
    this.lastLoggedError = '';
    this.lastLoggedErrorAt = 0;
    this.currentRequest = null;
    this.cache = new Map();
  }

  invalidate() {
    this.lastRefreshAt = 0;
    this.engine.modelProfiles = [];
    this.engine.availableModels = [];
    this.currentRequest?.controller?.abort();
    this.currentRequest = null;
    this.cache.clear();
  }

  async provideInlineCompletionItems(document, position, context, token) {
    const config = this.getConfig();

    if (!config.inlineCompletionsEnabled || !isSupportedDocument(document)) {
      return [];
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== document.uri.toString()) {
      return [];
    }

    if (editor.selections.length !== 1 || !editor.selection.isEmpty || !editor.selection.active.isEqual(position)) {
      return [];
    }

    const snapshot = createSnapshot(document, position, config);
    if (!shouldRequestCompletion(snapshot, context, config)) {
      return [];
    }

    const initialVersion = document.version;
    await waitFor(config.inlineCompletionsDebounceMs, token);
    if (token.isCancellationRequested || document.version !== initialVersion) {
      return [];
    }

    const abortController = new AbortController();
    const cancellationSubscription = token.onCancellationRequested(() => abortController.abort());

    try {
      await this.ensureModels(config, abortController.signal);

      const model = this.engine.pickInlineModel({
        selectedModel: config.model,
        override: config.inlineCompletionsModel,
        preferSelected: config.inlineCompletionsUseSelectedModel
      });

      if (!model) {
        return [];
      }

      const requestKey = buildRequestKey({
        baseUrl: config.baseUrl,
        model,
        document,
        position,
        snapshot
      });
      const cachedCompletion = this.getCachedCompletion(requestKey, config);
      if (cachedCompletion !== null) {
        return toInlineCompletionItems(cachedCompletion, position);
      }

      if (this.currentRequest?.key === requestKey && this.currentRequest.promise) {
        const sharedCompletion = await this.currentRequest.promise;
        if (token.isCancellationRequested) {
          return [];
        }

        return toInlineCompletionItems(sharedCompletion, position);
      }

      this.currentRequest?.controller?.abort();
      const requestState = {
        key: requestKey,
        controller: abortController,
        promise: null
      };
      this.currentRequest = requestState;

      requestState.promise = this.requestCompletion({
        config,
        model,
        snapshot,
        signal: abortController.signal
      }).finally(() => {
        if (this.currentRequest === requestState) {
          this.currentRequest = null;
        }
      });

      const completion = await requestState.promise;
      this.storeCachedCompletion(requestKey, completion, config);
      return toInlineCompletionItems(completion, position);
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) {
        this.logError(error);
      }
      return [];
    } finally {
      cancellationSubscription.dispose();
    }
  }

  async ensureModels(config, signal) {
    const cacheMs = Math.max(1000, Number(config.modelCatalogCacheMs) || 60000);
    if (this.lastRefreshAt && Date.now() - this.lastRefreshAt < cacheMs) {
      return this.engine.getAvailableModelNames();
    }

    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.engine
      .refreshModels(config.baseUrl, {
        timeoutMs: Math.min(config.inlineCompletionsTimeoutMs, 10000),
        maxRetries: 0,
        signal
      })
      .then(() => {
        return this.engine.getAvailableModelNames();
      })
      .finally(() => {
        this.lastRefreshAt = Date.now();
        this.refreshPromise = null;
      });

    return this.refreshPromise;
  }

  async requestCompletion({ config, model, snapshot, signal }) {
    const rawCompletion = await this.engine.client.generate(
      {
        baseUrl: config.baseUrl,
        model,
        prompt: buildInlinePrompt({
          prefix: snapshot.prefix,
          suffix: snapshot.suffix
        }),
        raw: true,
        stream: false,
        keepAlive: config.keepAlive,
        signal,
        timeoutMs: Math.min(config.timeoutMs, config.inlineCompletionsTimeoutMs),
        maxRetries: 0,
        options: {
          temperature: 0.2,
          num_predict: config.inlineCompletionsMaxPredict,
          num_ctx: Math.max(256, config.inlineCompletionsNumCtx || 2048)
        }
      },
      {}
    );

    let completion = cleanInlineCompletionText(rawCompletion);
    completion = trimCompletionPrefixOverlap(completion, snapshot.linePrefix);
    completion = trimCompletionSuffixOverlap(completion, snapshot.suffix);

    return completion.trim() ? completion : '';
  }

  getCachedCompletion(requestKey, config) {
    const entry = this.cache.get(requestKey);
    if (!entry) {
      return null;
    }

    if (entry.expiresAt <= Date.now()) {
      this.cache.delete(requestKey);
      return null;
    }

    touchCacheEntry(this.cache, requestKey, entry);
    return entry.text;
  }

  storeCachedCompletion(requestKey, completion, config) {
    const ttlMs = Math.max(0, Number(config.inlineCompletionsCacheTtlMs) || 0);
    if (!ttlMs) {
      return;
    }

    this.cache.set(requestKey, {
      text: completion,
      expiresAt: Date.now() + ttlMs
    });
    pruneCache(this.cache, 40);
  }

  logError(error) {
    const message = error instanceof Error ? error.message : 'Unknown inline completion error.';
    const now = Date.now();

    if (message === this.lastLoggedError && now - this.lastLoggedErrorAt < 30000) {
      return;
    }

    this.lastLoggedError = message;
    this.lastLoggedErrorAt = now;
    this.outputChannel.appendLine(`[${new Date().toISOString()}] inline-completion: ${message}`);
  }
}

function createSnapshot(document, position, config) {
  const documentEnd = new vscode.Position(
    document.lineCount - 1,
    document.lineAt(document.lineCount - 1).text.length
  );
  const documentLength = document.offsetAt(documentEnd);
  const cursorOffset = document.offsetAt(position);
  const prefixStart = document.positionAt(Math.max(0, cursorOffset - config.inlineCompletionsPrefixChars));
  const suffixEnd = document.positionAt(Math.min(documentLength, cursorOffset + config.inlineCompletionsSuffixChars));
  const prefix = document.getText(new vscode.Range(prefixStart, position));
  const suffix = document.getText(new vscode.Range(position, suffixEnd));
  const linePrefix = document.lineAt(position.line).text.slice(0, position.character);

  return {
    prefix,
    suffix,
    linePrefix
  };
}

function shouldRequestCompletion(snapshot, context, config) {
  if (!snapshot.prefix.trim() && !snapshot.suffix.trim()) {
    return false;
  }

  if (context.triggerKind !== vscode.InlineCompletionTriggerKind.Automatic) {
    return true;
  }

  if (snapshot.prefix.trim().length >= config.inlineCompletionsMinPromptChars) {
    return true;
  }

  return snapshot.linePrefix.trim().length >= 2;
}

function toInlineCompletionItems(completion, position) {
  if (!completion || !completion.trim()) {
    return [];
  }

  return [
    new vscode.InlineCompletionItem(
      completion,
      new vscode.Range(position, position)
    )
  ];
}

function buildRequestKey({ baseUrl, model, document, position, snapshot }) {
  return [
    baseUrl,
    model,
    document.uri.toString(),
    document.version,
    `${position.line}:${position.character}`,
    hashString(snapshot.prefix),
    hashString(snapshot.suffix)
  ].join('::');
}

function hashString(value) {
  const normalized = String(value || '');
  let hash = 2166136261;

  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(36);
}

function touchCacheEntry(cache, key, entry) {
  cache.delete(key);
  cache.set(key, entry);
}

function pruneCache(cache, maxEntries) {
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) {
      break;
    }

    cache.delete(oldestKey);
  }
}

function isSupportedDocument(document) {
  return ['file', 'untitled'].includes(document.uri.scheme)
    && !['log', 'output', 'search-result'].includes(document.languageId);
}

function waitFor(delayMs, token) {
  return new Promise((resolve) => {
    if (!delayMs || token.isCancellationRequested) {
      resolve();
      return;
    }

    const timeoutId = setTimeout(() => {
      subscription.dispose();
      resolve();
    }, delayMs);

    const subscription = token.onCancellationRequested(() => {
      clearTimeout(timeoutId);
      subscription.dispose();
      resolve();
    });
  });
}

module.exports = {
  GopherInlineCompletionProvider
};
