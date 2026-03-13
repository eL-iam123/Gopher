const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDraftConversationSummary,
  cloneMessages,
  createConversationThread,
  deriveConversationPreview,
  deriveConversationTitle,
  normalizeConversationThreads,
  summarizeConversationThreads,
  upsertConversationThread
} = require('../src/conversationHistory');

test('deriveConversationTitle uses the first user message and truncates it', () => {
  const title = deriveConversationTitle([
    { role: 'assistant', content: 'Hello.' },
    { role: 'user', content: 'Refactor the authentication middleware so it handles expired session tokens correctly and return the updated code.' }
  ]);

  assert.equal(title, 'Refactor the authentication middleware so it handles...');
});

test('createConversationThread clones messages and preserves timestamps', () => {
  const messages = [{ role: 'user', content: 'Explain this module.' }];
  const thread = createConversationThread(messages, {
    id: 'thread-1',
    createdAt: '2026-03-13T10:00:00.000Z',
    updatedAt: '2026-03-13T10:05:00.000Z'
  });

  assert.equal(thread.id, 'thread-1');
  assert.equal(thread.createdAt, '2026-03-13T10:00:00.000Z');
  assert.equal(thread.updatedAt, '2026-03-13T10:05:00.000Z');
  assert.deepEqual(thread.messages, messages);
  assert.notEqual(thread.messages, messages);
});

test('normalizeConversationThreads filters empty threads and sorts latest first', () => {
  const threads = normalizeConversationThreads([
    {
      id: 'old',
      updatedAt: '2026-03-13T09:00:00.000Z',
      messages: [{ role: 'user', content: 'Old thread' }]
    },
    {
      id: 'empty',
      updatedAt: '2026-03-13T11:00:00.000Z',
      messages: []
    },
    {
      id: 'new',
      updatedAt: '2026-03-13T12:00:00.000Z',
      messages: [{ role: 'user', content: 'New thread' }]
    }
  ]);

  assert.deepEqual(threads.map((thread) => thread.id), ['new', 'old']);
});

test('upsertConversationThread replaces an existing thread and keeps the list bounded', () => {
  const initial = [
    createConversationThread([{ role: 'user', content: 'First chat' }], {
      id: 'first',
      updatedAt: '2026-03-13T10:00:00.000Z'
    }),
    createConversationThread([{ role: 'user', content: 'Second chat' }], {
      id: 'second',
      updatedAt: '2026-03-13T09:00:00.000Z'
    })
  ];

  const updated = upsertConversationThread(initial, {
    id: 'second',
    updatedAt: '2026-03-13T11:00:00.000Z',
    messages: [{ role: 'user', content: 'Second chat, updated' }]
  }, 2);

  assert.deepEqual(updated.map((thread) => thread.id), ['second', 'first']);
  assert.equal(updated[0].messages[0].content, 'Second chat, updated');
});

test('summarizeConversationThreads exposes preview text from the latest message', () => {
  const summary = summarizeConversationThreads([
    {
      id: 'summary',
      updatedAt: '2026-03-13T10:00:00.000Z',
      messages: [
        { role: 'user', content: 'Write tests.' },
        { role: 'assistant', content: 'Added a test plan and a sample spec.' }
      ]
    }
  ]);

  assert.equal(summary[0].title, 'Write tests.');
  assert.equal(summary[0].preview, 'Assistant: Added a test plan and a sample spec.');
  assert.equal(summary[0].messageCount, 2);
});

test('deriveConversationPreview falls back cleanly for empty input', () => {
  assert.equal(deriveConversationPreview([]), 'No messages yet.');
});

test('buildDraftConversationSummary produces an active-ready placeholder for new chats', () => {
  const summary = buildDraftConversationSummary([], {
    id: '__draft__',
    updatedAt: '2026-03-13T10:00:00.000Z'
  });

  assert.equal(summary.id, '__draft__');
  assert.equal(summary.title, 'New chat');
  assert.equal(summary.preview, 'Fresh chat. Nothing sent yet.');
  assert.equal(summary.isDraft, true);
});

test('cloneMessages removes invalid entries and returns copies', () => {
  const original = [
    { role: 'user', content: 'Keep this.' },
    { role: 'assistant', content: 'Also keep this.' },
    null,
    { role: 'assistant', content: '   ' }
  ];
  const cloned = cloneMessages(original);

  assert.deepEqual(cloned, [
    { role: 'user', content: 'Keep this.' },
    { role: 'assistant', content: 'Also keep this.' }
  ]);
  assert.notEqual(cloned[0], original[0]);
});
