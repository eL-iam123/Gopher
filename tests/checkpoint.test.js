const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { CheckpointManager } = require('../src/checkpoint');

test('checkpoint manager persists and restores the latest snapshot', async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), 'ollama-checkpoint-'));
  const manager = new CheckpointManager({ fsPath: storagePath });
  const document = {
    uri: {
      toString() {
        return 'file:///workspace/src/app.js';
      }
    },
    version: 7,
    fileName: '/workspace/src/app.js',
    getText() {
      return 'const value = 1;\n';
    }
  };
  const messages = [
    { role: 'user', content: 'Refactor this.' },
    { role: 'assistant', content: '```js\nconst value = 2;\n```' }
  ];

  const created = await manager.createSnapshot({
    document,
    messages,
    reason: 'pre-apply',
    label: 'src/app.js'
  });

  assert.equal(created.label, 'src/app.js');
  assert.equal(created.reason, 'pre-apply');

  const latest = await manager.getLatestCheckpoint();
  assert.equal(latest.id, created.id);

  const restored = await manager.restoreLatest('both');
  assert.equal(restored.targetUri, 'file:///workspace/src/app.js');
  assert.equal(restored.content, 'const value = 1;\n');
  assert.deepEqual(restored.messages, messages);

  await fs.rm(storagePath, { recursive: true, force: true });
});

test('checkpoint manager supports selective restore modes', async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), 'ollama-checkpoint-'));
  const manager = new CheckpointManager({ fsPath: storagePath });
  const document = {
    uri: {
      toString() {
        return 'file:///workspace/src/auth.js';
      }
    },
    version: 3,
    fileName: '/workspace/src/auth.js',
    getText() {
      return 'export function login() { return true; }\n';
    }
  };
  const messages = [
    { role: 'user', content: 'Tighten auth validation.' },
    { role: 'assistant', content: 'Add an early guard clause.' }
  ];

  await manager.createSnapshot({
    document,
    messages,
    reason: 'suggestion',
    label: 'src/auth.js',
    selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } }
  });

  const codeOnly = await manager.restoreLatest('code');
  assert.equal(codeOnly.content, 'export function login() { return true; }\n');
  assert.equal(codeOnly.messages, null);

  const chatOnly = await manager.restoreLatest('chat');
  assert.equal(chatOnly.content, null);
  assert.deepEqual(chatOnly.messages, messages);
  assert.deepEqual(chatOnly.selection, { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } });

  await fs.rm(storagePath, { recursive: true, force: true });
});
