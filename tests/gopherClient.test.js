const test = require('node:test');
const assert = require('node:assert/strict');
const { GopherChatClient } = require('../src/gopherClient');

class StubClient extends GopherChatClient {
  constructor(payloads) {
    super();
    this.payloads = [...payloads];
    this.requests = [];
  }

  async fetchResponse(options) {
    const body = options.body ? JSON.parse(options.body) : null;
    this.requests.push({
      path: options.path,
      body
    });

    const payload = this.payloads.shift();
    if (!payload) {
      throw new Error('No stub payload remaining.');
    }

    return {
      ok: true,
      json: async () => payload
    };
  }
}

test('chat automatically continues when Ollama stops because of the token limit', async () => {
  const client = new StubClient([
    {
      message: {
        content: 'Part one'
      },
      done: true,
      done_reason: 'length',
      eval_count: 256
    },
    {
      message: {
        content: ' and part two'
      },
      done: true,
      done_reason: 'stop',
      eval_count: 42
    }
  ]);

  const chunks = [];
  const result = await client.chat(
    {
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:7b',
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent.'
        },
        {
          role: 'user',
          content: 'Explain this code.'
        }
      ],
      stream: false,
      options: {
        num_predict: 256
      },
      autoContinueResponses: true,
      maxContinuations: 1
    },
    {
      onToken: (chunk) => chunks.push(chunk)
    }
  );

  assert.equal(result, 'Part one and part two');
  assert.deepEqual(chunks, ['Part one', ' and part two']);
  assert.equal(client.requests.length, 2);
  assert.equal(client.requests[1].body.messages.at(-1).role, 'user');
  assert.match(client.requests[1].body.messages.at(-1).content, /Continue exactly from where you stopped/i);
});

test('chat does not continue when automatic continuation is disabled', async () => {
  const client = new StubClient([
    {
      message: {
        content: 'Only once'
      },
      done: true,
      done_reason: 'length',
      eval_count: 256
    }
  ]);

  const result = await client.chat(
    {
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:7b',
      messages: [
        {
          role: 'user',
          content: 'Explain this code.'
        }
      ],
      stream: false,
      options: {
        num_predict: 256
      },
      autoContinueResponses: false,
      maxContinuations: 2
    },
    {}
  );

  assert.equal(result, 'Only once');
  assert.equal(client.requests.length, 1);
});

test('chat continues incomplete code even without a length stop reason when complete code is preferred', async () => {
  const client = new StubClient([
    {
      message: {
        content: '```ts\nexport function run() {\n  return 1;\n'
      },
      done: true,
      done_reason: 'stop',
      eval_count: 120
    },
    {
      message: {
        content: '}\n```'
      },
      done: true,
      done_reason: 'stop',
      eval_count: 20
    }
  ]);

  const result = await client.chat(
    {
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:7b',
      messages: [
        {
          role: 'user',
          content: 'Create the function.'
        }
      ],
      stream: false,
      options: {
        num_predict: 256
      },
      autoContinueResponses: true,
      maxContinuations: 1,
      preferCompleteCode: true,
      codeLanguageHint: 'ts'
    },
    {}
  );

  assert.equal(result, '```ts\nexport function run() {\n  return 1;\n}\n```');
  assert.equal(client.requests.length, 2);
});

test('chat continuation strips a reopened fenced shell block from the follow-up response', async () => {
  const client = new StubClient([
    {
      message: {
        content: '```sh\n#!/bin/bash\nmkdir -p src\n'
      },
      done: true,
      done_reason: 'stop',
      eval_count: 120
    },
    {
      message: {
        content: '```sh\nmkdir -p tests\n```'
      },
      done: true,
      done_reason: 'stop',
      eval_count: 20
    }
  ]);

  const result = await client.chat(
    {
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:7b',
      messages: [
        {
          role: 'user',
          content: 'Create a sh script scaffold.'
        }
      ],
      stream: false,
      autoContinueResponses: true,
      maxContinuations: 1,
      preferCompleteCode: true,
      codeLanguageHint: 'sh'
    },
    {}
  );

  assert.equal(result, '```sh\n#!/bin/bash\nmkdir -p src\nmkdir -p tests\n```');
});
