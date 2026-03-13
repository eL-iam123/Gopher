const test = require('node:test');
const assert = require('node:assert/strict');
const { ModelEngine } = require('../src/modelEngine');

class FakeClient {
  constructor() {
    this.calls = [];
    this.requests = [];
  }

  async listModelDetails() {
    return [
      {
        name: 'tinyllama:1.1b',
        details: {
          family: 'llama',
          parameter_size: '1B'
        }
      },
      {
        name: 'qwen2.5-coder:7b',
        details: {
          family: 'qwen2',
          parameter_size: '7B'
        }
      },
      {
        name: 'llama3.1:8b',
        details: {
          family: 'llama',
          parameter_size: '8B'
        }
      }
    ];
  }

  async chat(request, callbacks = {}) {
    this.calls.push(request.model);
    this.requests.push({
      model: request.model,
      stream: request.stream,
      timeoutMs: request.timeoutMs,
      keepAlive: request.keepAlive,
      autoContinueResponses: request.autoContinueResponses,
      maxContinuations: request.maxContinuations,
      preferCompleteCode: request.preferCompleteCode,
      messages: request.messages,
      options: request.options || {}
    });

    if (request.messages[0]?.content?.includes('model-routing coordinator')) {
      return '{"category":"small_fix","complexity":"medium","needsCode":true,"needsReview":true,"needsFinalizer":false}';
    }

    if (request.model === 'qwen2.5-coder:7b') {
      const badDraft = 'I would refactor this by extracting the function.';
      if (callbacks.onToken) {
        callbacks.onToken(badDraft);
      }
      return badDraft;
    }

    if (request.model === 'llama3.1:8b') {
      const fixedDraft = ['```js', 'function fixed() {', '  return true;', '}', '```'].join('\n');
      if (callbacks.onToken) {
        callbacks.onToken(fixedDraft);
      }
      return fixedDraft;
    }

    return 'fallback';
  }
}

class QuantizedClient {
  async listModelDetails() {
    return [
      {
        name: 'qwen2.5-coder:7b-q8_0',
        details: {
          family: 'qwen2',
          parameter_size: '7B',
          quantization_level: 'Q8_0'
        }
      },
      {
        name: 'qwen2.5-coder:7b-q4_k_m',
        details: {
          family: 'qwen2',
          parameter_size: '7B',
          quantization_level: 'Q4_K_M'
        }
      },
      {
        name: 'qwen2.5-coder:14b-q4_k_m',
        details: {
          family: 'qwen2',
          parameter_size: '14B',
          quantization_level: 'Q4_K_M'
        }
      }
    ];
  }
}

test('classifyIntent recognizes security-oriented prompts', () => {
  const engine = new ModelEngine(new FakeClient());
  const analysis = engine.classifyIntent('Perform a security audit of the auth token flow and identify vulnerabilities.');

  assert.equal(analysis.category, 'security');
  assert.equal(analysis.needsReview, true);
});

test('classifyIntent treats greetings as low-complexity general prompts without code workflow stages', () => {
  const engine = new ModelEngine(new FakeClient());
  const analysis = engine.classifyIntent('hi');

  assert.equal(analysis.category, 'general');
  assert.equal(analysis.complexity, 'low');
  assert.equal(analysis.needsCode, false);
  assert.equal(analysis.needsReview, false);
  assert.equal(analysis.needsFinalizer, false);
});

test('classifyIntent treats shell-script requests as code generation instead of terminal commands', () => {
  const engine = new ModelEngine(new FakeClient());
  const analysis = engine.classifyIntent('Make me a sh script that scaffolds a Python pentesting tool.');

  assert.equal(analysis.outputType, 'code');
  assert.equal(analysis.needsCode, true);
});

test('buildPlan selects distinct models for generator and reviewer in blend mode', async () => {
  const engine = new ModelEngine(new FakeClient());
  await engine.refreshModels('http://127.0.0.1:11434');

  const plan = engine.buildPlan({
    analysis: {
      category: 'small_fix',
      complexity: 'medium',
      needsCode: true,
      needsReview: true,
      needsFinalizer: false,
      source: 'heuristic'
    },
    request: {
      defaultModel: 'qwen2.5-coder:7b'
    },
    routingMode: 'blend',
    generatorModel: 'qwen2.5-coder:7b'
  });

  assert.equal(plan.stages[0].role, 'generator');
  assert.equal(plan.stages[0].model, 'qwen2.5-coder:7b');
  assert.equal(plan.stages[1].role, 'reviewer');
  assert.equal(plan.stages[1].model, 'llama3.1:8b');
});

test('max-speed mode collapses blend plans to a single generator stage', async () => {
  const engine = new ModelEngine(new FakeClient());
  await engine.refreshModels('http://127.0.0.1:11434');

  const plan = engine.buildPlan({
    analysis: {
      category: 'small_fix',
      complexity: 'medium',
      needsCode: true,
      needsReview: true,
      needsFinalizer: true,
      source: 'heuristic'
    },
    request: {
      defaultModel: 'qwen2.5-coder:7b',
      performanceMode: 'maxSpeed'
    },
    routingMode: 'blend',
    generatorModel: 'qwen2.5-coder:7b'
  });

  assert.equal(plan.routingMode, 'dynamic');
  assert.equal(plan.stages.length, 1);
  assert.equal(plan.stages[0].model, 'qwen2.5-coder:7b');
});

test('execute escalates to a stronger generator when the first output misses a code block', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  const response = await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'Refactor this function and return the updated code.',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'Refactor this function and return the updated code.'
        }
      ],
      routingMode: 'dynamic',
      enableAutoEscalation: true,
      maxEscalations: 1,
      keepAlive: '30m',
      routerTimeoutMs: 20000,
      timeoutMs: 1000,
      maxRetries: 0
    },
    {}
  );

  assert.match(response, /```js/);
  assert.deepEqual(client.calls, ['tinyllama:1.1b', 'qwen2.5-coder:7b', 'llama3.1:8b']);
  assert.equal(client.requests[0].stream, false);
  assert.equal(client.requests[0].timeoutMs, 1000);
  assert.equal(client.requests[0].keepAlive, '30m');
  assert.equal(client.requests[1].stream, false);
  assert.equal(engine.getLastExecution().attempts.length, 2);
  assert.equal(engine.getLastExecution().attempts[0].validation.ok, false);
  assert.equal(engine.getLastExecution().attempts[1].validation.ok, true);
});

test('pickInlineModel prefers the selected model when configured to do so', async () => {
  const engine = new ModelEngine(new FakeClient());
  await engine.refreshModels('http://127.0.0.1:11434');

  const selected = engine.pickInlineModel({
    selectedModel: 'qwen2.5-coder:7b',
    preferSelected: true
  });
  const autoPicked = engine.pickInlineModel({
    selectedModel: 'llama3.1:8b',
    preferSelected: false
  });

  assert.equal(selected, 'qwen2.5-coder:7b');
  assert.equal(autoPicked, 'qwen2.5-coder:7b');
});

test('selected mode forwards ollama options and continuation settings', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'Explain this function.',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'Explain this function.'
        }
      ],
      routingMode: 'selected',
      keepAlive: '45m',
      timeoutMs: 1000,
      maxRetries: 1,
      autoContinueResponses: true,
      maxResponseContinuations: 2,
      ollamaOptions: {
        num_predict: 768,
        num_ctx: 3072
      }
    },
    {}
  );

  assert.equal(client.requests[0].keepAlive, '45m');
  assert.equal(client.requests[0].autoContinueResponses, true);
  assert.equal(client.requests[0].maxContinuations, 2);
  assert.equal(client.requests[0].preferCompleteCode, false);
  assert.deepEqual(client.requests[0].options, {
    num_predict: 768,
    num_ctx: 3072
  });
});

test('selected mode keeps code-generation requests in complete-code mode', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'Create a TypeScript helper and return the code.',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'Create a TypeScript helper and return the code.'
        }
      ],
      routingMode: 'selected',
      performanceMode: 'maxSpeed',
      autoContinueResponses: true,
      maxResponseContinuations: 1,
      timeoutMs: 1000,
      maxRetries: 0,
      ollamaOptions: {
        num_predict: 1024,
        num_ctx: 3072
      }
    },
    {}
  );

  assert.equal(client.requests[0].preferCompleteCode, true);
  assert.equal(client.requests[0].maxContinuations, 4);
  assert.equal(client.requests[0].options.num_predict, 768);
});

test('high-speed mode skips the router for very short prompts', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'fix',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'fix'
        }
      ],
      routingMode: 'dynamic',
      performanceMode: 'highSpeed',
      fastPathPromptChars: 20,
      enableAutoEscalation: false,
      timeoutMs: 1000,
      maxRetries: 0
    },
    {}
  );

  assert.deepEqual(client.calls, ['qwen2.5-coder:7b']);
});

test('high-speed mode skips the router for short technical questions', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'what is useEffect?',
      messages: [
        {
          role: 'user',
          content: 'what is useEffect?'
        },
        {
          role: 'system',
          content: 'You are a coding agent.'
        }
      ],
      routingMode: 'dynamic',
      performanceMode: 'highSpeed',
      fastPathPromptChars: 20,
      enableAutoEscalation: false,
      timeoutMs: 1000,
      maxRetries: 0
    },
    {}
  );

  assert.deepEqual(client.calls, ['qwen2.5-coder:7b']);
  assert.equal(client.requests[0].messages[0].role, 'system');
});

test('max-speed mode skips the router for ordinary coding prompts and keeps a higher code-generation token ceiling', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'Refactor this helper to remove duplicate null checks and return the updated code.',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'Refactor this helper to remove duplicate null checks and return the updated code.'
        }
      ],
      routingMode: 'blend',
      performanceMode: 'maxSpeed',
      fastPathPromptChars: 24,
      enableAutoEscalation: false,
      timeoutMs: 1000,
      maxRetries: 0,
      ollamaOptions: {
        num_predict: 512,
        num_ctx: 4096
      }
    },
    {}
  );

  assert.deepEqual(client.calls, ['qwen2.5-coder:7b']);
  assert.equal(client.requests[0].options.num_predict, 768);
  assert.equal(client.requests[0].options.num_ctx, 2048);
});

test('router uses its own timeout cap and non-streaming request mode', async () => {
  const client = new FakeClient();
  const engine = new ModelEngine(client);

  await engine.execute(
    {
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:7b',
      prompt: 'Explain the auth architecture and tradeoffs.',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'Explain the auth architecture and tradeoffs.'
        }
      ],
      routingMode: 'dynamic',
      routerTimeoutMs: 1234,
      secondaryStageTimeoutMs: 4567,
      keepAlive: '45m',
      enableAutoEscalation: false,
      timeoutMs: 60000,
      maxRetries: 0
    },
    {}
  );

  assert.equal(client.requests[0].model, 'tinyllama:1.1b');
  assert.equal(client.requests[0].stream, false);
  assert.equal(client.requests[0].timeoutMs, 1234);
  assert.equal(client.requests[0].keepAlive, '45m');
});

test('rankModels prefers smaller quantized generator variants', async () => {
  const engine = new ModelEngine(new QuantizedClient());
  await engine.refreshModels('http://127.0.0.1:11434');

  const ranked = engine.rankModels({
    category: 'small_fix',
    role: 'generator',
    defaultModel: '',
    performanceMode: 'highSpeed',
    preferSmallerModels: true,
    preferQuantizedModels: true
  });

  assert.equal(ranked[0].name, 'qwen2.5-coder:7b-q4_k_m');
});

test('validateResponse rejects shell scaffolds that mkdir file-like paths', () => {
  const engine = new ModelEngine(new FakeClient());
  const validation = engine.validateResponse([
    '```bash',
    'mkdir pentesting-tool',
    'mkdir src',
    'mkdir requirements.txt',
    '```'
  ].join('\n'), {
    category: 'small_fix',
    complexity: 'medium',
    outputType: 'command',
    needsCode: true
  });

  assert.equal(validation.ok, false);
  assert.match(validation.reason, /mkdir/i);
});

test('validateResponse rejects shell scripts with prose lines and missing parent directories', () => {
  const engine = new ModelEngine(new FakeClient());
  const validation = engine.validateResponse([
    '```sh',
    '#!/bin/bash',
    'Create the tests directory',
    'touch tests/reconnaissance/__init__.py',
    '```'
  ].join('\n'), {
    category: 'small_fix',
    complexity: 'medium',
    outputType: 'code',
    needsCode: true
  });

  assert.equal(validation.ok, false);
  assert.match(validation.reason, /(narrative prose|before creating)/i);
});
