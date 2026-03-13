const DEFAULT_THREAD_LIMIT = 20;

function cloneMessages(messages) {
  return normalizeMessages(messages).map((message) => ({
    role: message.role,
    content: message.content
  }));
}

function normalizeConversationThreads(rawThreads, limit = DEFAULT_THREAD_LIMIT) {
  if (!Array.isArray(rawThreads)) {
    return [];
  }

  return rawThreads
    .map((thread) => sanitizeConversationThread(thread))
    .filter(Boolean)
    .sort(compareThreadsByUpdatedAt)
    .slice(0, limit);
}

function createConversationThread(messages, options = {}) {
  const normalizedMessages = cloneMessages(messages);
  const createdAt = normalizeTimestamp(options.createdAt) || new Date().toISOString();
  const updatedAt = normalizeTimestamp(options.updatedAt) || createdAt;

  return {
    id: String(options.id || buildConversationId()),
    title: deriveConversationTitle(normalizedMessages),
    createdAt,
    updatedAt,
    messages: normalizedMessages
  };
}

function upsertConversationThread(threads, thread, limit = DEFAULT_THREAD_LIMIT) {
  const normalizedThread = sanitizeConversationThread(thread);
  if (!normalizedThread) {
    return normalizeConversationThreads(threads, limit);
  }

  const nextThreads = Array.isArray(threads)
    ? threads.filter((candidate) => candidate?.id !== normalizedThread.id)
    : [];

  nextThreads.push(normalizedThread);
  return normalizeConversationThreads(nextThreads, limit);
}

function summarizeConversationThreads(threads) {
  return normalizeConversationThreads(threads, Number.MAX_SAFE_INTEGER).map((thread) => ({
    id: thread.id,
    title: thread.title,
    updatedAt: thread.updatedAt,
    messageCount: thread.messages.length,
    preview: deriveConversationPreview(thread.messages),
    isDraft: false
  }));
}

function buildDraftConversationSummary(messages, options = {}) {
  const normalizedMessages = cloneMessages(messages);
  const updatedAt = normalizeTimestamp(options.updatedAt) || new Date().toISOString();

  return {
    id: String(options.id || 'draft'),
    title: deriveConversationTitle(normalizedMessages),
    updatedAt,
    messageCount: normalizedMessages.length,
    preview: normalizedMessages.length
      ? deriveConversationPreview(normalizedMessages)
      : 'Fresh chat. Nothing sent yet.',
    isDraft: true
  };
}

function deriveConversationTitle(messages) {
  const firstUserMessage = normalizeMessages(messages).find((message) => message.role === 'user' && message.content.trim());
  if (!firstUserMessage) {
    return 'New chat';
  }

  const normalized = collapseWhitespace(firstUserMessage.content);
  return truncateText(normalized, 56);
}

function deriveConversationPreview(messages) {
  const reversed = [...normalizeMessages(messages)].reverse();
  const latestMessage = reversed.find((message) => message.role !== 'system' && message.content.trim());
  if (!latestMessage) {
    return 'No messages yet.';
  }

  const rolePrefix = latestMessage.role === 'assistant' ? 'Assistant' : 'You';
  return `${rolePrefix}: ${truncateText(collapseWhitespace(latestMessage.content), 84)}`;
}

function sanitizeConversationThread(thread) {
  if (!thread || typeof thread !== 'object') {
    return null;
  }

  const messages = cloneMessages(thread.messages);
  if (!messages.length) {
    return null;
  }

  const createdAt = normalizeTimestamp(thread.createdAt) || normalizeTimestamp(thread.updatedAt) || new Date().toISOString();
  const updatedAt = normalizeTimestamp(thread.updatedAt) || createdAt;

  return {
    id: String(thread.id || buildConversationId()),
    title: truncateText(collapseWhitespace(String(thread.title || deriveConversationTitle(messages))), 56),
    createdAt,
    updatedAt,
    messages
  };
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) {
    return [];
  }

  return messages
    .filter((message) => message && typeof message.role === 'string' && typeof message.content === 'string')
    .map((message) => ({
      role: message.role,
      content: message.content
    }))
    .filter((message) => message.content.trim());
}

function compareThreadsByUpdatedAt(left, right) {
  return timestampValue(right.updatedAt) - timestampValue(left.updatedAt);
}

function buildConversationId() {
  return `conversation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeTimestamp(value) {
  if (!value) {
    return '';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return date.toISOString();
}

function timestampValue(value) {
  const normalized = normalizeTimestamp(value);
  if (!normalized) {
    return 0;
  }

  return new Date(normalized).getTime();
}

function collapseWhitespace(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function truncateText(value, maxLength) {
  const normalized = String(value || '').trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

module.exports = {
  buildDraftConversationSummary,
  DEFAULT_THREAD_LIMIT,
  cloneMessages,
  createConversationThread,
  deriveConversationPreview,
  deriveConversationTitle,
  normalizeConversationThreads,
  summarizeConversationThreads,
  upsertConversationThread
};
