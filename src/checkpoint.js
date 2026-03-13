const fs = require('fs/promises');
const path = require('path');

class CheckpointManager {
  constructor(storageUri, options = {}) {
    this.storageUri = storageUri || null;
    this.maxSnapshots = Math.max(1, Number(options.maxSnapshots) || 20);
    this.filePath = this.storageUri ? path.join(this.storageUri.fsPath, 'checkpoints.json') : '';
    this.loaded = false;
    this.checkpoints = [];
  }

  async createSnapshot({ document, messages, reason = 'manual', label = '', selection = null }) {
    if (!document) {
      return null;
    }

    await this.ensureLoaded();

    const snapshot = {
      id: createCheckpointId(),
      timestamp: new Date().toISOString(),
      reason,
      label: label || document.fileName || 'untitled',
      targetUri: document.uri.toString(),
      documentVersion: document.version,
      content: document.getText(),
      selection,
      messages: cloneMessages(messages)
    };

    this.checkpoints.unshift(snapshot);
    if (this.checkpoints.length > this.maxSnapshots) {
      this.checkpoints.length = this.maxSnapshots;
    }

    await this.persist();
    return toCheckpointMeta(snapshot);
  }

  async getLatestCheckpoint() {
    await this.ensureLoaded();
    return this.checkpoints.length ? toCheckpointMeta(this.checkpoints[0]) : null;
  }

  async restoreLatest(mode = 'both') {
    await this.ensureLoaded();
    if (!this.checkpoints.length) {
      return null;
    }

    return this.restore(this.checkpoints[0].id, mode);
  }

  async restore(id, mode = 'both') {
    await this.ensureLoaded();
    const snapshot = this.checkpoints.find((entry) => entry.id === id);
    if (!snapshot) {
      return null;
    }

    return {
      snapshot: toCheckpointMeta(snapshot),
      mode,
      targetUri: snapshot.targetUri,
      content: mode === 'chat' ? null : snapshot.content,
      messages: mode === 'code' ? null : cloneMessages(snapshot.messages),
      selection: snapshot.selection || null
    };
  }

  async ensureLoaded() {
    if (this.loaded) {
      return;
    }

    this.loaded = true;
    if (!this.filePath) {
      this.checkpoints = [];
      return;
    }

    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.checkpoints = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        throw error;
      }

      this.checkpoints = [];
    }
  }

  async persist() {
    if (!this.filePath) {
      return;
    }

    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(this.checkpoints, null, 2), 'utf8');
  }
}

function createCheckpointId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function cloneMessages(messages) {
  return JSON.parse(JSON.stringify(Array.isArray(messages) ? messages : []));
}

function toCheckpointMeta(snapshot) {
  return {
    id: snapshot.id,
    timestamp: snapshot.timestamp,
    reason: snapshot.reason,
    label: snapshot.label,
    targetUri: snapshot.targetUri
  };
}

module.exports = {
  CheckpointManager
};
