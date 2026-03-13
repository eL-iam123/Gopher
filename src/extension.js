const path = require('path');
const vscode = require('vscode');
const { CheckpointManager } = require('./checkpoint');
const { ContextIndex } = require('./contextIndex');
const {
  buildDraftConversationSummary,
  DEFAULT_THREAD_LIMIT,
  cloneMessages,
  createConversationThread,
  normalizeConversationThreads,
  summarizeConversationThreads,
  upsertConversationThread
} = require('./conversationHistory');
const { buildContextPreview, collectPromptContext, primePromptContextCaches } = require('./context');
const {
  buildPrompt,
  buildSystemPrompt,
  deriveAssistantFileName,
  escapeSnippetText,
  extractPreferredCodeBlock,
  extractPreferredSnippet,
  findShellScaffoldIssues,
  languageToExtension,
  normalizeStopSequences,
  sanitizeCommandText
} = require('./shared');
const { GopherInlineCompletionProvider } = require('./gopherInlineCompletion');
const { ModelEngine } = require('./modelEngine');
const { invalidatePersonalizationCache, isPersonalizationDocument, loadWorkspacePersonalization } = require('./personalization');
const { ResearchManager } = require('./researchManager');
const { TerminalFailureMonitor } = require('./terminalMonitor');
const { getSidebarHtml } = require('./webview');

const ASSISTANT_DELTA_BATCH_MS = 32;
const CONVERSATION_THREADS_STORAGE_KEY = 'gopher.conversationThreads';
const CONVERSATION_CURRENT_STORAGE_KEY = 'gopher.currentConversationId';
const RESEARCH_PACK_ASSIGNMENTS_STORAGE_KEY = 'gopher.researchPackAssignments';
const DRAFT_CONVERSATION_KEY = '__draft__';

function activate(context) {
  const outputChannel = vscode.window.createOutputChannel('Gopher powered by Ollama');
  const terminalMonitor = new TerminalFailureMonitor({
    outputChannel,
    onDebug: async (prompt) => {
      await provider.focus();
      await provider.submitPrompt(prompt);
    }
  });
  const provider = new GopherSidebarProvider(context, outputChannel, terminalMonitor);
  const inlineProvider = new GopherInlineCompletionProvider({
    getConfig: () => provider.getConfig(),
    outputChannel
  });

  context.subscriptions.push(
    provider,
    terminalMonitor,
    outputChannel,
    vscode.window.registerWebviewViewProvider(GopherSidebarProvider.viewType, provider, {
      webviewOptions: {
        retainContextWhenHidden: false
      }
    }),
    vscode.languages.registerInlineCompletionItemProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      inlineProvider
    ),
    vscode.commands.registerCommand('ollamaCodingAgent.openChat', () => provider.focus()),
    vscode.commands.registerCommand('ollamaCodingAgent.explainSelection', () =>
      provider.runSelectionPrompt('Explain the current selection. Focus on behavior, intent, and risks.')
    ),
    vscode.commands.registerCommand('ollamaCodingAgent.refactorSelection', async () => {
      const instruction = await vscode.window.showInputBox({
        prompt: 'How should the current selection be refactored?',
        placeHolder: 'Example: extract this into a reusable function and keep the same behavior'
      });

      if (!instruction?.trim()) {
        return;
      }

      await provider.runSelectionPrompt(
        `Refactor the current selection.\nInstruction: ${instruction.trim()}\nReturn the updated code first, then a short rationale.`
      );
    }),
    vscode.commands.registerCommand('ollamaCodingAgent.applyLastResponse', () => provider.applyLastResponseToEditor()),
    vscode.commands.registerCommand('ollamaCodingAgent.createFileFromLastResponse', () => provider.createFileFromLastResponse()),
    vscode.commands.registerCommand('ollamaCodingAgent.previewLastResponse', () => provider.previewLastResponseDiff()),
    vscode.commands.registerCommand('ollamaCodingAgent.acceptPreviewDiff', () => provider.acceptPreviewDiff()),
    vscode.commands.registerCommand('ollamaCodingAgent.rejectPreviewDiff', () => provider.rejectPreviewDiff()),
    vscode.commands.registerCommand('ollamaCodingAgent.newConversation', () => provider.startNewConversation()),
    vscode.commands.registerCommand('ollamaCodingAgent.debugTerminal', () => terminalMonitor.debugLatestFailure()),
    vscode.commands.registerCommand('ollamaCodingAgent.selectModel', () => provider.chooseModel()),
    vscode.commands.registerCommand('ollamaCodingAgent.refreshModels', () => provider.refreshModels({ showErrors: true, notify: true })),
    vscode.commands.registerCommand('ollamaCodingAgent.stopGeneration', () => provider.stopGeneration()),
    vscode.commands.registerCommand('ollamaCodingAgent.restoreLastCheckpoint', () => provider.restoreLastCheckpoint()),
    vscode.commands.registerCommand('ollamaCodingAgent.createResearchPack', () => provider.promptForResearchPack()),
    vscode.commands.registerCommand('ollamaCodingAgent.pinResearchPack', () => provider.chooseResearchPack()),
    vscode.commands.registerCommand('ollamaCodingAgent.clearResearchPack', () => provider.clearPinnedResearchPack()),
    vscode.commands.registerCommand('ollamaCodingAgent.openResearchPack', () => provider.openPinnedResearchPack()),
    vscode.commands.registerCommand('ollamaCodingAgent.triggerInlineCompletion', () =>
      vscode.commands.executeCommand('editor.action.inlineSuggest.trigger')
    ),
    vscode.window.onDidChangeActiveTextEditor(() => provider.pushContextPreview()),
    vscode.window.onDidChangeTextEditorSelection(() => provider.pushContextPreview()),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (isPersonalizationDocument(document)) {
        provider.invalidatePersonalization();
      }

      provider.handleDocumentSaved(document);
    }),
    vscode.workspace.onDidCreateFiles(() => provider.handleWorkspaceShapeChanged()),
    vscode.workspace.onDidDeleteFiles(() => provider.handleWorkspaceShapeChanged()),
    vscode.workspace.onDidRenameFiles(() => provider.handleWorkspaceShapeChanged()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.invalidatePersonalization()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.handleWorkspaceShapeChanged()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('ollamaCodingAgent')) {
        provider.refreshConfiguration();
        provider.pushContextPreview();
        inlineProvider.invalidate();
      }
    })
  );
}

function deactivate() {}

class GopherSidebarProvider {
  static viewType = 'ollamaCodingAgent.sidebar';

  constructor(context, outputChannel, terminalMonitor) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    this.outputChannel = outputChannel;
    this.terminalMonitor = terminalMonitor;
    this.engine = new ModelEngine();
    this.checkpointManager = new CheckpointManager(context.storageUri || context.globalStorageUri);
    this.contextIndex = new ContextIndex(outputChannel);
    this.researchManager = new ResearchManager();
    this.messages = [];
    this.historyThreads = [];
    this.currentThreadId = '';
    this.researchPackAssignments = {};
    this.researchPacks = [];
    this.availableModels = [];
    this.connection = {
      state: 'loading',
      message: 'Checking local Ollama...'
    };
    this.view = undefined;
    this.isStreaming = false;
    this.lastAssistantResponse = '';
    this.lastRouteSummary = 'No routed execution yet.';
    this.lastRouteDetail = 'Task routing details will appear here.';
    this.abortController = null;
    this.modelsRefreshPromise = null;
    this.modelsLastRefreshedAt = 0;
    this.warmModelPromise = null;
    this.warmAbortController = null;
    this.lastWarmKey = '';
    this.lastWarmAt = 0;
    this.pendingAssistantDelta = '';
    this.assistantDeltaFlushTimer = null;
    this.activeTask = null;
    this.taskSequence = 0;
    this.latestCheckpoint = null;
    this.lastSuggestionCheckpointKey = '';
    this.previewSession = null;
    this.acceptPreviewItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
    this.acceptPreviewItem.name = 'Gopher Accept Diff';
    this.acceptPreviewItem.text = '$(check) Accept Diff';
    this.acceptPreviewItem.tooltip = 'Apply the currently previewed Ollama diff';
    this.acceptPreviewItem.command = 'ollamaCodingAgent.acceptPreviewDiff';
    this.acceptPreviewItem.hide();
    this.rejectPreviewItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 49);
    this.rejectPreviewItem.name = 'Gopher Reject Diff';
    this.rejectPreviewItem.text = '$(close) Reject Diff';
    this.rejectPreviewItem.tooltip = 'Discard the currently previewed Ollama diff';
    this.rejectPreviewItem.command = 'ollamaCodingAgent.rejectPreviewDiff';
    this.rejectPreviewItem.hide();
    this.loadConversationHistory();
    this.loadResearchAssignments();
  }

  dispose() {
    this.cancelModelWarmup();
    this.clearAssistantDeltaBuffer();
    this.acceptPreviewItem.dispose();
    this.rejectPreviewItem.dispose();
  }

  invalidatePersonalization() {
    invalidatePersonalizationCache();
  }

  loadConversationHistory() {
    const storage = this.getConversationStorage();
    const storedThreads = storage.get(CONVERSATION_THREADS_STORAGE_KEY, []);
    const storedCurrentThreadId = String(storage.get(CONVERSATION_CURRENT_STORAGE_KEY, '') || '');

    this.historyThreads = normalizeConversationThreads(storedThreads, DEFAULT_THREAD_LIMIT);
    this.currentThreadId = this.historyThreads.some((thread) => thread.id === storedCurrentThreadId)
      ? storedCurrentThreadId
      : (this.historyThreads[0]?.id || '');

    const activeThread = this.getCurrentThread();
    this.messages = cloneMessages(activeThread?.messages || []);
    this.lastAssistantResponse = findLatestAssistantContent(this.messages);
  }

  loadResearchAssignments() {
    const storage = this.getConversationStorage();
    const storedAssignments = storage.get(RESEARCH_PACK_ASSIGNMENTS_STORAGE_KEY, {});
    this.researchPackAssignments = normalizeResearchAssignments(storedAssignments);
  }

  getConversationStorage() {
    return (vscode.workspace.workspaceFolders ?? []).length
      ? this.context.workspaceState
      : this.context.globalState;
  }

  async persistConversationHistory() {
    const storage = this.getConversationStorage();

    try {
      await Promise.all([
        storage.update(CONVERSATION_THREADS_STORAGE_KEY, this.historyThreads),
        storage.update(CONVERSATION_CURRENT_STORAGE_KEY, this.currentThreadId || '')
      ]);
    } catch (error) {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] history: ${formatError(error)}`);
    }
  }

  async persistResearchAssignments() {
    const storage = this.getConversationStorage();

    try {
      await storage.update(RESEARCH_PACK_ASSIGNMENTS_STORAGE_KEY, this.researchPackAssignments);
    } catch (error) {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] research: ${formatError(error)}`);
    }
  }

  getCurrentThread() {
    if (!this.currentThreadId) {
      return null;
    }

    return this.historyThreads.find((thread) => thread.id === this.currentThreadId) || null;
  }

  getCurrentConversationResearchKey() {
    return this.currentThreadId || DRAFT_CONVERSATION_KEY;
  }

  getActiveResearchPackId() {
    return this.researchPackAssignments[this.getCurrentConversationResearchKey()] || '';
  }

  getActiveResearchPackSummary() {
    const activePackId = this.getActiveResearchPackId();
    return this.researchPacks.find((pack) => pack.id === activePackId) || null;
  }

  getWorkspaceRootPath() {
    return vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
  }

  getConversationSummaries() {
    const summaries = summarizeConversationThreads(this.historyThreads).map((thread) => ({
      ...thread,
      active: thread.id === this.currentThreadId
    }));

    if (!this.currentThreadId) {
      summaries.unshift({
        ...buildDraftConversationSummary(this.messages, {
          id: DRAFT_CONVERSATION_KEY
        }),
        active: true
      });
    }

    return summaries;
  }

  getEffectiveModel(config = this.getConfig()) {
    if (config.model && this.availableModels.includes(config.model)) {
      return config.model;
    }

    return this.availableModels[0] || config.model || '';
  }

  isConfiguredModelAvailable(config = this.getConfig()) {
    return !config.model || !this.availableModels.length || this.availableModels.includes(config.model);
  }

  saveCurrentConversation() {
    const normalizedMessages = cloneMessages(this.messages);
    if (!normalizedMessages.length) {
      return;
    }

    const previousResearchKey = this.getCurrentConversationResearchKey();
    const activeThread = this.getCurrentThread();
    const timestamp = new Date().toISOString();
    const nextThread = createConversationThread(normalizedMessages, {
      id: activeThread?.id || this.currentThreadId || undefined,
      createdAt: activeThread?.createdAt || timestamp,
      updatedAt: timestamp
    });

    this.currentThreadId = nextThread.id;
    this.historyThreads = upsertConversationThread(this.historyThreads, nextThread, DEFAULT_THREAD_LIMIT);
    this.transferResearchPackAssignment(previousResearchKey, this.currentThreadId);
    void this.persistConversationHistory();
  }

  transferResearchPackAssignment(fromKey, toKey) {
    const normalizedFrom = String(fromKey || '').trim();
    const normalizedTo = String(toKey || '').trim();
    if (!normalizedFrom || !normalizedTo || normalizedFrom === normalizedTo) {
      return;
    }

    const assignedPackId = this.researchPackAssignments[normalizedFrom];
    if (!assignedPackId) {
      return;
    }

    this.researchPackAssignments[normalizedTo] = assignedPackId;
    delete this.researchPackAssignments[normalizedFrom];
    void this.persistResearchAssignments();
  }

  async setPinnedResearchPack(packId) {
    const normalizedPackId = String(packId || '').trim();
    const key = this.getCurrentConversationResearchKey();

    if (normalizedPackId) {
      this.researchPackAssignments[key] = normalizedPackId;
    } else {
      delete this.researchPackAssignments[key];
    }

    await this.persistResearchAssignments();
    this.postRuntimeState();
  }

  syncConversationState() {
    this.postMessage({
      type: 'syncState',
      messages: this.messages,
      hasAssistantResponse: Boolean(this.lastAssistantResponse),
      hasPendingPreview: Boolean(this.previewSession),
      historyThreads: this.getConversationSummaries(),
      currentThreadId: this.currentThreadId,
      researchPacks: this.researchPacks,
      activeResearchPackId: this.getActiveResearchPackId(),
      activeResearchPack: this.getActiveResearchPackSummary(),
      activeTask: this.getActiveTaskSnapshot()
    });
  }

  getActiveTaskSnapshot() {
    if (!this.activeTask) {
      return null;
    }

    return {
      id: this.activeTask.id,
      kind: this.activeTask.kind,
      label: this.activeTask.label,
      text: this.activeTask.text,
      state: this.activeTask.state,
      startedAt: this.activeTask.startedAt,
      estimatedMs: this.activeTask.estimatedMs
    };
  }

  beginTask({ kind, label, text, estimatedMs, state = 'loading' }) {
    const task = {
      id: `task-${++this.taskSequence}`,
      kind: String(kind || 'task'),
      label: String(label || text || 'Task'),
      text: String(text || label || 'Working...'),
      state: String(state || 'loading'),
      startedAt: Date.now(),
      estimatedMs: clampEstimatedMs(estimatedMs)
    };

    this.activeTask = task;
    this.postTaskState();
    return task.id;
  }

  updateTask(update = {}) {
    if (!this.activeTask) {
      return;
    }

    if (update.id && update.id !== this.activeTask.id) {
      return;
    }

    this.activeTask = {
      ...this.activeTask,
      ...(update.label ? { label: String(update.label) } : {}),
      ...(update.text ? { text: String(update.text) } : {}),
      ...(update.state ? { state: String(update.state) } : {}),
      ...(Number.isFinite(update.estimatedMs) ? { estimatedMs: clampEstimatedMs(update.estimatedMs) } : {})
    };
    this.postTaskState();
  }

  finishTask(id) {
    if (arguments.length > 0 && !id) {
      return;
    }

    if (id && this.activeTask?.id !== id) {
      return;
    }

    if (!this.activeTask) {
      return;
    }

    this.activeTask = null;
    this.postTaskState();
  }

  postTaskState() {
    this.postMessage({
      type: 'taskState',
      task: this.getActiveTaskSnapshot()
    });
  }

  async startNewConversation(options = {}) {
    if (this.isStreaming) {
      void vscode.window.showInformationMessage('Wait for the current Ollama response to finish before starting a new chat.');
      return;
    }

    this.clearPreviewSession();
    this.messages = [];
    this.currentThreadId = '';
    this.lastAssistantResponse = '';
    this.lastSuggestionCheckpointKey = '';
    delete this.researchPackAssignments[DRAFT_CONVERSATION_KEY];
    await this.persistResearchAssignments();
    await this.persistConversationHistory();
    this.syncConversationState();
    this.postMessage({
      type: 'composerReset',
      focus: true,
      closeDetails: true
    });
    if (options.statusText !== false) {
      this.postMessage({
        type: 'status',
        text: 'Started a new conversation.'
      });
    }
    this.postRuntimeState();
  }

  async switchConversation(threadId) {
    if (this.isStreaming) {
      void vscode.window.showInformationMessage('Wait for the current Ollama response to finish before switching conversations.');
      return;
    }

    const targetThread = this.historyThreads.find((thread) => thread.id === threadId);
    if (!targetThread) {
      return;
    }

    this.clearPreviewSession();
    this.currentThreadId = targetThread.id;
    this.messages = cloneMessages(targetThread.messages);
    this.lastAssistantResponse = findLatestAssistantContent(this.messages);
    this.lastSuggestionCheckpointKey = '';
    await this.persistConversationHistory();
    this.syncConversationState();
    this.postMessage({
      type: 'composerReset',
      focus: false,
      closeDetails: true
    });
    this.postMessage({
      type: 'status',
      text: `Loaded ${targetThread.title}.`
    });
    this.postRuntimeState();
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')]
    };
    webviewView.webview.onDidReceiveMessage((message) => {
      void this.handleViewMessage(message);
    });

    const scriptUris = {
      marked: webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'marked.min.js')),
      highlight: webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'highlight.min.js')),
      highlightCss: webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'github-dark.css')),
      mascot: webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'gopher.png'))
    };

    webviewView.webview.html = getSidebarHtml(webviewView.webview, scriptUris);

    void this.refreshLatestCheckpoint();
    void this.refreshResearchPacks();
    this.primeContextCaches();
    this.primeResearchIndex();
    void this.refreshModels()
      .then(() => this.maybeWarmPreferredModel('sidebar'))
      .catch(() => {});
  }

  async focus() {
    await vscode.commands.executeCommand('workbench.view.extension.ollamaCodingAgent');
    this.view?.show?.(true);
  }

  async runSelectionPrompt(prompt) {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      void vscode.window.showInformationMessage('Select some code first.');
      return;
    }

    await this.focus();
    await this.submitPrompt(prompt);
  }

  async chooseModel() {
    await this.refreshModels({ showErrors: true });

    if (!this.availableModels.length) {
      void vscode.window.showInformationMessage('No Ollama models are available yet. Pull one with "ollama pull <model>".');
      return;
    }

    const config = this.getConfig();
    const pickedModel = await vscode.window.showQuickPick(
      this.availableModels.map((model) => ({
        label: model,
        description: model === config.model ? 'Current selection' : ''
      })),
      {
        title: 'Select Ollama Model',
        placeHolder: 'Choose the model this extension should use'
      }
    );

    if (!pickedModel) {
      return;
    }

    await this.updateSelectedModel(pickedModel.label);
  }

  async promptForResearchPack(options = {}) {
    const workspaceRoot = this.getWorkspaceRootPath();
    if (!workspaceRoot) {
      void vscode.window.showInformationMessage('Open a workspace folder before creating a research pack.');
      return null;
    }

    const goal = await vscode.window.showInputBox({
      title: 'Create Research Pack',
      prompt: 'What should Gopher map and summarize?',
      placeHolder: 'Example: auth flow, payments retries, API handlers, onboarding UI'
    });

    if (!goal?.trim()) {
      return null;
    }

    return this.createResearchPack(goal.trim(), options);
  }

  async chooseResearchPack() {
    const workspaceRoot = this.getWorkspaceRootPath();
    if (!workspaceRoot) {
      void vscode.window.showInformationMessage('Open a workspace folder before pinning a research pack.');
      return;
    }

    await this.refreshResearchPacks();
    if (!this.researchPacks.length) {
      void vscode.window.showInformationMessage('No research packs exist yet. Create one first.');
      return;
    }

    const activePackId = this.getActiveResearchPackId();
    const pickedPack = await vscode.window.showQuickPick(
      this.researchPacks.map((pack) => ({
        label: pack.title,
        description: pack.id === activePackId ? 'Pinned to this chat' : pack.preview,
        detail: pack.goal,
        pack
      })),
      {
        title: 'Pin Research Pack',
        placeHolder: 'Choose a research pack to pin into this conversation'
      }
    );

    if (!pickedPack) {
      return;
    }

    await this.setPinnedResearchPack(pickedPack.pack.id);
    this.postMessage({
      type: 'status',
      text: `Pinned research pack: ${pickedPack.pack.title}`
    });
  }

  async createResearchPack(goal, options = {}) {
    const workspaceRoot = this.getWorkspaceRootPath();
    if (!workspaceRoot) {
      void vscode.window.showInformationMessage('Open a workspace folder before creating a research pack.');
      return null;
    }

    const trimmedGoal = String(goal || '').trim();
    if (!trimmedGoal) {
      return null;
    }

    const config = this.getConfig();
    const taskId = this.beginTask({
      kind: 'research',
      label: 'Creating research pack',
      text: 'Building workspace atlas for research...',
      estimatedMs: estimateTaskDurationMs('research', config, {
        goalLength: trimmedGoal.length
      })
    });

    try {
      this.postMessage({
        type: 'status',
        text: 'Building workspace atlas for research...'
      });

      const atlas = await this.contextIndex.getAtlas(config);
      this.updateTask({
        id: taskId,
        text: 'Selecting relevant files and symbols...'
      });
      const activeFile = getActiveEditorRelativePath();
      const pack = await this.researchManager.createPack({
        workspaceRoot,
        atlas,
        goal: trimmedGoal,
        activeFile,
        maxFiles: config.researchPackMaxFiles,
        contextTokens: config.researchPackContextTokens
      });

      this.updateTask({
        id: taskId,
        text: 'Saving research pack...'
      });
      await this.refreshResearchPacks();
      if (options.pin !== false) {
        await this.setPinnedResearchPack(pack.id);
      }

      if (options.open !== false && pack.markdownPath) {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(pack.markdownPath));
        await vscode.window.showTextDocument(document, {
          preview: false
        });
      }

      if (options.addConversationMessage) {
        this.messages.push({
          role: 'assistant',
          content: buildResearchPackChatMessage(pack)
        });
        this.lastAssistantResponse = '';
        this.saveCurrentConversation();
        this.syncConversationState();
      }

      this.postMessage({
        type: 'status',
        text: `Research pack ready: ${pack.title}`
      });
      this.finishTask(taskId);
      return pack;
    } catch (error) {
      const message = formatError(error);
      this.outputChannel.appendLine(`[${new Date().toISOString()}] research: ${message}`);
      void vscode.window.showErrorMessage(message);
      this.postMessage({
        type: 'error',
        message
      });
      this.finishTask(taskId);
      return null;
    }
  }

  async clearPinnedResearchPack() {
    const activePack = this.getActiveResearchPackSummary();
    if (!activePack) {
      void vscode.window.showInformationMessage('There is no pinned research pack for this conversation.');
      return;
    }

    await this.setPinnedResearchPack('');
    this.postMessage({
      type: 'status',
      text: `Unpinned research pack: ${activePack.title}`
    });
  }

  async openPinnedResearchPack() {
    const pack = await this.resolveActiveResearchPack();
    if (!pack?.markdownPath) {
      void vscode.window.showInformationMessage('There is no pinned research pack to open.');
      return;
    }

    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(pack.markdownPath));
    await vscode.window.showTextDocument(document, {
      preview: false
    });
  }

  stopGeneration() {
    if (!this.isStreaming) {
      void vscode.window.showInformationMessage('There is no active Ollama response to stop.');
      return;
    }

    this.abortController?.abort();
  }

  async previewLastResponseDiff() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage('Open an editor before previewing a response.');
      return;
    }

    if (!this.lastAssistantResponse.trim()) {
      void vscode.window.showInformationMessage('There is no assistant response to preview yet.');
      return;
    }

    const session = this.createPreviewSession(editor);
    if (!session) {
      return;
    }

    const taskId = this.beginTask({
      kind: 'preview',
      label: 'Preparing diff preview',
      text: 'Preparing diff preview...',
      estimatedMs: estimateTaskDurationMs('preview', this.getConfig())
    });
    this.previewSession = session;
    this.updatePreviewActions();

    try {
      const originalDocument = await vscode.workspace.openTextDocument({
        content: session.originalText || '// No selection. The suggestion will be inserted at the cursor.',
        language: session.language
      });
      const proposedDocument = await vscode.workspace.openTextDocument({
        content: session.replacement,
        language: session.language
      });

      this.updateTask({
        id: taskId,
        text: 'Opening diff preview...'
      });
      await vscode.commands.executeCommand(
        'vscode.diff',
        originalDocument.uri,
        proposedDocument.uri,
        `Gopher Suggestion Preview • ${session.label}`
      );

      this.postMessage({
        type: 'status',
        text: 'Diff preview ready. Accept or reject it from the status bar.'
      });
      this.postRuntimeState();
    } finally {
      this.finishTask(taskId);
    }
  }

  async applyLastResponseToEditor() {
    if (this.previewSession) {
      await this.acceptPreviewDiff();
      return;
    }

    await this.previewLastResponseDiff();
  }

  refreshConfiguration() {
    const config = this.getConfig();
    if (!config.enableModelWarmup) {
      this.cancelModelWarmup();
    }

    this.invalidatePersonalization();
    this.primeContextCaches();
    this.primeResearchIndex();
    this.postRuntimeState();
    void this.refreshModels()
      .then(() => this.maybeWarmPreferredModel('config'))
      .catch(() => {});
  }

  pushContextPreview() {
    this.primeContextCaches();
    this.postMessage({
      type: 'context',
      preview: buildContextPreview()
    });
  }

  handleDocumentSaved(document) {
    void this.contextIndex.refreshDocument(document, this.getConfig()).catch((error) => {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] research-index: ${formatError(error)}`);
    });
  }

  handleWorkspaceShapeChanged() {
    this.contextIndex.invalidate(this.getWorkspaceRootPath());
    this.primeResearchIndex();
    void this.refreshResearchPacks();
  }

  primeResearchIndex() {
    if (!this.getWorkspaceRootPath()) {
      return;
    }

    void this.contextIndex.prime(this.getConfig()).catch((error) => {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] research-index: ${formatError(error)}`);
    });
  }

  async refreshResearchPacks() {
    const workspaceRoot = this.getWorkspaceRootPath();
    if (!workspaceRoot) {
      this.researchPacks = [];
      this.postRuntimeState();
      return [];
    }

    try {
      this.researchPacks = await this.researchManager.listPacks(workspaceRoot);
    } catch (error) {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] research: ${formatError(error)}`);
      this.researchPacks = [];
    }

    const activePackId = this.getActiveResearchPackId();
    if (activePackId && !this.researchPacks.some((pack) => pack.id === activePackId)) {
      await this.setPinnedResearchPack('');
    } else {
      this.postRuntimeState();
    }

    return this.researchPacks;
  }

  async resolveActiveResearchPack() {
    const workspaceRoot = this.getWorkspaceRootPath();
    const activePackId = this.getActiveResearchPackId();
    if (!workspaceRoot || !activePackId) {
      return null;
    }

    try {
      return await this.researchManager.loadPack(workspaceRoot, activePackId);
    } catch (error) {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] research: ${formatError(error)}`);
      return null;
    }
  }

  async refreshModels(options = {}) {
    if (this.modelsRefreshPromise) {
      return this.modelsRefreshPromise;
    }

    const config = this.getConfig();
    const taskId = options.trackTask === false
      ? ''
      : (!this.activeTask
        ? this.beginTask({
          kind: 'models',
          label: 'Refreshing models',
          text: 'Refreshing model catalog...',
          estimatedMs: estimateTaskDurationMs('models', config)
        })
        : '');
    const cacheMs = Math.max(0, Number(options.cacheMs ?? config.modelCatalogCacheMs) || 0);
    const canReuseCatalog = !options.force
      && !options.showErrors
      && !options.notify
      && cacheMs > 0
      && this.modelsLastRefreshedAt > 0
      && Date.now() - this.modelsLastRefreshedAt < cacheMs
      && this.connection.state !== 'offline'
      && this.availableModels.length > 0;

    if (canReuseCatalog) {
      this.updateConnectionFromModels(this.availableModels, config);
      this.postRuntimeState();
      this.finishTask(taskId);
      return this.availableModels;
    }

    this.connection = {
      state: 'loading',
      message: 'Refreshing model catalog...'
    };
    this.postRuntimeState();

    this.modelsRefreshPromise = this.doRefreshModels(options)
      .catch((error) => {
        this.availableModels = [];
        this.connection = {
          state: 'offline',
          message: formatError(error)
        };
        if (options.showErrors) {
          void vscode.window.showErrorMessage(formatError(error));
        }
      })
      .finally(() => {
        this.modelsRefreshPromise = null;
        this.finishTask(taskId);
        this.postRuntimeState();
      });

    return this.modelsRefreshPromise;
  }

  async handleViewMessage(message) {
    switch (message.type) {
      case 'ready':
        this.postBootstrap();
        return;
      case 'chat':
        await this.submitPrompt(message.prompt);
        return;
      case 'stop':
        this.stopGeneration();
        return;
      case 'clear':
        await this.startNewConversation({
          statusText: true
        });
        return;
      case 'newConversation':
        await this.startNewConversation();
        return;
      case 'switchConversation':
        if (typeof message.threadId === 'string' && message.threadId.trim()) {
          await this.switchConversation(message.threadId.trim());
        }
        return;
      case 'applyLastResponse':
        await this.applyLastResponseToEditor();
        return;
      case 'createAssistantFile':
        if (typeof message.snippet === 'string' && message.snippet.trim()) {
          await this.createFileFromAssistantCode(message.snippet, message.language);
        }
        return;
      case 'insertAssistantSnippet':
        if (typeof message.snippet === 'string' && message.snippet.trim()) {
          await this.insertAssistantSnippet(message.snippet);
        }
        return;
      case 'runAssistantCommand':
        if (typeof message.command === 'string' && message.command.trim()) {
          await this.runAssistantCommand(message.command);
        }
        return;
      case 'restoreCheckpoint':
        await this.restoreLastCheckpoint();
        return;
      case 'previewLastResponse':
        await this.previewLastResponseDiff();
        return;
      case 'refreshModels':
        await this.refreshModels({ showErrors: true, notify: true });
        return;
      case 'createResearchPack':
        await this.promptForResearchPack();
        return;
      case 'pinResearchPack':
        if (typeof message.packId === 'string' && message.packId.trim()) {
          const packId = message.packId.trim();
          await this.setPinnedResearchPack(packId);
          const activePack = this.researchPacks.find((pack) => pack.id === packId);
          this.postMessage({
            type: 'status',
            text: `Pinned research pack: ${activePack?.title || packId}`
          });
        } else {
          await this.chooseResearchPack();
        }
        return;
      case 'clearResearchPack':
        await this.clearPinnedResearchPack();
        return;
      case 'openResearchPack':
        await this.openPinnedResearchPack();
        return;
      case 'selectModel':
        if (typeof message.model === 'string' && message.model.trim()) {
          await this.updateSelectedModel(message.model.trim());
        }
        return;
      case 'runCommand':
        if (typeof message.commandId === 'string' && message.commandId.trim()) {
          await this.runQuickCommand(message.commandId.trim());
        }
        return;
      case 'promptChanged':
        if (typeof message.prompt === 'string' && message.prompt.trim()) {
          void this.maybeWarmPreferredModel('typing');
        }
        return;
      default:
        return;
    }
  }

  async handleSlashCommand(prompt) {
    const researchMatch = prompt.match(/^\/research(?:\s+(.+))?$/i);
    if (researchMatch) {
      const goal = String(researchMatch[1] || '').trim();
      if (!goal) {
        void vscode.window.showInformationMessage('Use /research <goal> to create and pin a research pack.');
        return true;
      }

      this.messages.push({
        role: 'user',
        content: prompt
      });
      this.saveCurrentConversation();
      this.syncConversationState();
      await this.createResearchPack(goal, {
        addConversationMessage: true,
        open: false,
        pin: true
      });
      return true;
    }

    if (/^\/unpin-research$/i.test(prompt)) {
      await this.clearPinnedResearchPack();
      return true;
    }

    if (/^\/(?:new|clear)$/i.test(prompt)) {
      await this.startNewConversation();
      return true;
    }

    if (/^\/open-research$/i.test(prompt)) {
      await this.openPinnedResearchPack();
      return true;
    }

    return false;
  }

  async runQuickCommand(commandId) {
    const allowedCommands = new Set([
      'ollamaCodingAgent.explainSelection',
      'ollamaCodingAgent.refactorSelection',
      'ollamaCodingAgent.debugTerminal',
      'ollamaCodingAgent.triggerInlineCompletion',
      'ollamaCodingAgent.selectModel',
      'ollamaCodingAgent.refreshModels',
      'ollamaCodingAgent.createResearchPack',
      'ollamaCodingAgent.newConversation',
      'workbench.action.showCommands'
    ]);

    if (!allowedCommands.has(commandId)) {
      return;
    }

    await vscode.commands.executeCommand(commandId);
  }

  async submitPrompt(prompt) {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      return;
    }

    if (this.isStreaming) {
      void vscode.window.showInformationMessage('Wait for the current Ollama response to finish.');
      return;
    }

    this.clearPreviewSession();
    this.cancelModelWarmup();
    this.clearAssistantDeltaBuffer();

    if (await this.handleSlashCommand(trimmedPrompt)) {
      return;
    }

    const config = this.getConfig();
    const taskId = this.beginTask({
      kind: 'chat',
      label: 'Generating response',
      text: 'Collecting editor context...',
      state: 'streaming',
      estimatedMs: estimateTaskDurationMs('chat', config, {
        promptLength: trimmedPrompt.length
      })
    });
    this.messages.push({
      role: 'user',
      content: trimmedPrompt
    });
    this.saveCurrentConversation();

    this.postMessage({
      type: 'chatStarted',
      prompt: trimmedPrompt
    });
    this.postMessage({
      type: 'status',
      text: 'Collecting editor context...'
    });
    this.postMessage({
      type: 'assistantStart'
    });

    this.isStreaming = true;
    this.abortController = new AbortController();
    this.postRuntimeState();

    let assistantResponse = '';

    try {
      const recentTerminalFailure = this.getRecentTerminalFailure(config);
      const promptContextPromise = collectPromptContext(config, {
        terminalFailure: recentTerminalFailure
      });
      const modelReadyPromise = this.ensureModelReady(config, {
        trackTask: false
      });
      const personalizationPromise = loadWorkspacePersonalization();
      const researchPackPromise = this.resolveActiveResearchPack();
      const [modelSelection, promptContext, personalization, researchPack] = await Promise.all([
        modelReadyPromise,
        promptContextPromise,
        personalizationPromise,
        researchPackPromise
      ]);
      this.updateTask({
        id: taskId,
        text: 'Preparing model request...'
      });
      const mergedPromptContext = mergePromptContexts(promptContext, researchPack);
      const taskSignals = this.buildTaskSignals(trimmedPrompt, {
        terminalFailure: recentTerminalFailure,
        researchPack
      });
      this.postMessage({
        type: 'context',
        preview: mergedPromptContext.preview
      });

      const messagesForModel = [
        {
          role: 'system',
          content: buildSystemPrompt(config.systemPrompt, personalization?.content || '')
        },
        ...this.messages.slice(0, -1).slice(-config.historyTurns * 2),
        {
          role: 'user',
          content: buildPrompt(trimmedPrompt, mergedPromptContext.modelInput)
        }
      ];

      assistantResponse = await this.engine.execute(
        {
          baseUrl: config.baseUrl,
          defaultModel: modelSelection.model,
          prompt: trimmedPrompt,
          messages: messagesForModel,
          signal: this.abortController.signal,
          timeoutMs: config.timeoutMs,
          maxRetries: config.maxRetries,
          routingMode: config.routingMode,
          enableAutoEscalation: config.enableAutoEscalation,
          maxEscalations: config.maxEscalations,
          routerModel: config.routerModel,
          generatorModel: config.generatorModel,
          reviewerModel: config.reviewerModel,
          finalizerModel: config.finalizerModel,
          performanceMode: config.performanceMode,
          fastPathPromptChars: config.fastPathPromptChars,
          preferSmallerModels: config.preferSmallerModels,
          preferQuantizedModels: config.preferQuantizedModels,
          routerTimeoutMs: config.routerTimeoutMs,
          secondaryStageTimeoutMs: config.secondaryStageTimeoutMs,
          keepAlive: config.keepAlive,
          autoContinueResponses: config.autoContinueResponses,
          maxResponseContinuations: config.maxResponseContinuations,
          taskSignals,
          ollamaOptions: buildOllamaOptions(config)
        },
        {
          onStatus: (status) => {
            this.updateTask({
              id: taskId,
              text: status,
              state: 'streaming'
            });
            this.postMessage({
              type: 'status',
              text: status
            });
          },
          onRoute: (route) => {
            this.lastRouteSummary = route.summary;
            this.lastRouteDetail = route.detail || 'Task routing details will appear here.';
            this.postRuntimeState();
          },
          onToken: (chunk) => {
            assistantResponse += chunk;
            this.queueAssistantDelta(chunk);
          }
        }
      );

      this.messages.push({
        role: 'assistant',
        content: assistantResponse
      });
      this.lastAssistantResponse = assistantResponse;
      this.trimConversation();
      this.saveCurrentConversation();
      this.flushAssistantDeltaBuffer();

      this.syncConversationState();
      this.postMessage({
        type: 'status',
        text: modelSelection.fallback
          ? `Ready. Using fallback model: ${modelSelection.model}`
          : `Ready. Active model: ${modelSelection.model}`
      });
      this.finishTask(taskId);
      void this.maybeCreateSuggestionCheckpoint();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        this.postMessage({
          type: 'status',
          text: 'Response stopped.'
        });
        this.finishTask(taskId);
      } else {
        this.outputChannel.appendLine(`[${new Date().toISOString()}] ${formatError(error)}`);
        void vscode.window.showErrorMessage(formatError(error));
        this.postMessage({
          type: 'error',
          message: formatError(error)
        });
        this.finishTask(taskId);
      }

      if (assistantResponse) {
        this.messages.push({
          role: 'assistant',
          content: `${assistantResponse}\n\n[stopped]`
        });
        this.lastAssistantResponse = assistantResponse;
        this.trimConversation();
      }

      this.saveCurrentConversation();
      this.flushAssistantDeltaBuffer();
      this.syncConversationState();
    } finally {
      this.clearAssistantDeltaBuffer();
      this.isStreaming = false;
      this.abortController = null;
      this.finishTask(taskId);
      this.postRuntimeState();
    }
  }

  async doRefreshModels(options) {
    const config = this.getConfig();
    const profiles = await this.engine.refreshModels(config.baseUrl, {
      timeoutMs: Math.min(config.timeoutMs, 15000),
      maxRetries: Math.min(config.maxRetries, 1)
    });
    const models = profiles.map((profile) => profile.name);

    this.availableModels = models;
    this.modelsLastRefreshedAt = Date.now();
    this.updateConnectionFromModels(models, config);

    if (options.notify) {
      void vscode.window.showInformationMessage(this.connection.message);
    }
  }

  async ensureModelReady(config, options = {}) {
    await this.refreshModels({
      trackTask: options.trackTask !== false
    });

    if (this.connection.state === 'offline') {
      throw new Error(this.connection.message);
    }

    if (!this.availableModels.length) {
      throw new Error('No Ollama models are available. Pull a model first, for example: ollama pull qwen2.5-coder:7b');
    }

    const model = this.getEffectiveModel(config);
    return {
      model,
      fallback: Boolean(config.model && model && model !== config.model)
    };
  }

  async updateSelectedModel(model) {
    const target = (vscode.workspace.workspaceFolders ?? []).length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;

    await vscode.workspace.getConfiguration('ollamaCodingAgent').update('model', model, target);

    this.postMessage({
      type: 'status',
      text: `Selected model: ${model}`
    });
    this.cancelModelWarmup();
    this.postRuntimeState();
    await this.refreshModels({ force: true });
    void this.maybeWarmPreferredModel('selection');
  }

  updateConnectionFromModels(models, config) {
    if (!models.length) {
      this.connection = {
        state: 'warning',
        message: 'Ollama is reachable, but no models are installed yet.'
      };
      return;
    }

    if (!models.includes(config.model)) {
      this.connection = {
        state: 'warning',
        message: `Connected. ${models.length} models found. "${config.model}" is not installed.`
      };
      return;
    }

    this.connection = {
      state: 'ready',
      message: `Connected. ${models.length} local model${models.length === 1 ? '' : 's'} available.`
    };
  }

  getConfig() {
    const config = vscode.workspace.getConfiguration('ollamaCodingAgent');

    return applyPerformanceProfile({
      baseUrl: String(config.get('baseUrl', 'http://127.0.0.1:11434')),
      model: String(config.get('model', 'qwen2.5-coder:7b')),
      systemPrompt: String(
        config.get(
          'systemPrompt',
          'You are a local VS Code coding agent. Help with code changes, debugging, refactors, and architecture. Be concise, concrete, and explicit about assumptions.'
        )
      ),
      includeWorkspaceContext: Boolean(config.get('includeWorkspaceContext', true)),
      includeGitStatus: Boolean(config.get('includeGitStatus', false)),
      maxFileContextChars: Number(config.get('maxFileContextChars', 12000)),
      historyTurns: Number(config.get('historyTurns', 4)),
      timeoutMs: Number(config.get('timeoutMs', 300000)),
      maxRetries: Number(config.get('maxRetries', 1)),
      privateFileGlobs: config.get('privateFileGlobs', []),
      contextBudgetTokens: Number(config.get('contextBudgetTokens', 2000)),
      surroundingContextLines: Number(config.get('surroundingContextLines', 5)),
      compressActiveFileContext: Boolean(config.get('compressActiveFileContext', true)),
      maxFileOutlineSymbols: Number(config.get('maxFileOutlineSymbols', 10)),
      maxActiveSymbolBodyChars: Number(config.get('maxActiveSymbolBodyChars', 2600)),
      symbolSignatureLines: Number(config.get('symbolSignatureLines', 2)),
      maxSymbolSignatureChars: Number(config.get('maxSymbolSignatureChars', 180)),
      includeReferenceContext: Boolean(config.get('includeReferenceContext', true)),
      maxReferenceCallSites: Number(config.get('maxReferenceCallSites', 3)),
      referenceContextLines: Number(config.get('referenceContextLines', 2)),
      includeImportContext: Boolean(config.get('includeImportContext', true)),
      importContextLines: Number(config.get('importContextLines', 20)),
      includeTerminalFailureContext: Boolean(config.get('includeTerminalFailureContext', true)),
      terminalContextMaxLines: Number(config.get('terminalContextMaxLines', 50)),
      promptContextCacheMs: Number(config.get('promptContextCacheMs', 500)),
      modelCatalogCacheMs: Number(config.get('modelCatalogCacheMs', 60000)),
      workspaceIndexCacheMs: Number(config.get('workspaceIndexCacheMs', 60000)),
      gitContextCacheMs: Number(config.get('gitContextCacheMs', 5000)),
      routingMode: String(config.get('routingMode', 'dynamic')),
      performanceMode: String(config.get('performanceMode', 'maxSpeed')),
      fastPathPromptChars: Number(config.get('fastPathPromptChars', 20)),
      preferSmallerModels: Boolean(config.get('preferSmallerModels', true)),
      preferQuantizedModels: Boolean(config.get('preferQuantizedModels', true)),
      enableAutoEscalation: Boolean(config.get('enableAutoEscalation', true)),
      maxEscalations: Number(config.get('maxEscalations', 1)),
      routerModel: String(config.get('routerModel', '')).trim(),
      generatorModel: String(config.get('generatorModel', '')).trim(),
      reviewerModel: String(config.get('reviewerModel', '')).trim(),
      finalizerModel: String(config.get('finalizerModel', '')).trim(),
      requestNumPredict: Number(config.get('requestNumPredict', 768)),
      requestNumCtx: Number(config.get('requestNumCtx', 3072)),
      keepAlive: String(config.get('keepAlive', '45m')).trim() || '45m',
      autoContinueResponses: Boolean(config.get('autoContinueResponses', true)),
      maxResponseContinuations: Number(config.get('maxResponseContinuations', 2)),
      enableModelWarmup: Boolean(config.get('enableModelWarmup', true)),
      routerTimeoutMs: Number(config.get('routerTimeoutMs', 12000)),
      secondaryStageTimeoutMs: Number(config.get('secondaryStageTimeoutMs', 30000)),
      stopSequences: normalizeStopSequences(config.get('stopSequences', ['User request:', 'Editor context:'])),
      inlineCompletionsEnabled: Boolean(config.get('inlineCompletions.enabled', true)),
      inlineCompletionsModel: String(config.get('inlineCompletions.model', '')).trim(),
      inlineCompletionsUseSelectedModel: Boolean(config.get('inlineCompletions.useSelectedModel', true)),
      inlineCompletionsDebounceMs: Number(config.get('inlineCompletions.debounceMs', 140)),
      inlineCompletionsPrefixChars: Number(config.get('inlineCompletions.prefixChars', 1200)),
      inlineCompletionsSuffixChars: Number(config.get('inlineCompletions.suffixChars', 480)),
      inlineCompletionsMinPromptChars: Number(config.get('inlineCompletions.minPromptChars', 8)),
      inlineCompletionsMaxPredict: Number(config.get('inlineCompletions.maxPredict', 72)),
      inlineCompletionsNumCtx: Number(config.get('inlineCompletions.numCtx', 1024)),
      inlineCompletionsCacheTtlMs: Number(config.get('inlineCompletions.cacheTtlMs', 1500)),
      inlineCompletionsTimeoutMs: Number(config.get('inlineCompletions.timeoutMs', 5000)),
      includeSymbolContext: Boolean(config.get('includeSymbolContext', true)),
      maxSymbolDefinitions: Number(config.get('maxSymbolDefinitions', 3)),
      symbolContextLines: Number(config.get('symbolContextLines', 8)),
      researchIndexMaxFiles: Number(config.get('research.indexMaxFiles', 120)),
      researchIndexMaxSymbolsPerFile: Number(config.get('research.indexMaxSymbolsPerFile', 12)),
      researchPackMaxFiles: Number(config.get('research.packMaxFiles', 8)),
      researchPackContextTokens: Number(config.get('research.packContextTokens', 420))
    });
  }

  postBootstrap() {
    const config = this.getConfig();
    const effectiveModel = this.getEffectiveModel(config);
    this.postMessage({
      type: 'bootstrap',
      config: {
        model: config.model,
        baseUrl: config.baseUrl
      },
      context: buildContextPreview(),
      messages: this.messages,
      hasAssistantResponse: Boolean(this.lastAssistantResponse),
      latestCheckpoint: this.latestCheckpoint,
      researchPacks: this.researchPacks,
      activeResearchPackId: this.getActiveResearchPackId(),
      activeResearchPack: this.getActiveResearchPackSummary(),
      activeTask: this.getActiveTaskSnapshot(),
      models: this.availableModels,
      selectedModel: config.model,
      effectiveModel,
      modelFallbackActive: Boolean(config.model && effectiveModel && effectiveModel !== config.model),
      connection: this.connection,
      isStreaming: this.isStreaming,
      routeSummary: this.lastRouteSummary,
      routeDetail: this.lastRouteDetail,
      routingMode: config.routingMode,
      hasPendingPreview: Boolean(this.previewSession),
      historyThreads: this.getConversationSummaries(),
      currentThreadId: this.currentThreadId
    });
  }

  postRuntimeState() {
    const config = this.getConfig();
    const effectiveModel = this.getEffectiveModel(config);
    this.postMessage({
      type: 'runtimeState',
      config: {
        model: config.model,
        baseUrl: config.baseUrl
      },
      models: this.availableModels,
      selectedModel: config.model,
      effectiveModel,
      modelFallbackActive: Boolean(config.model && effectiveModel && effectiveModel !== config.model),
      connection: this.connection,
      latestCheckpoint: this.latestCheckpoint,
      researchPacks: this.researchPacks,
      activeResearchPackId: this.getActiveResearchPackId(),
      activeResearchPack: this.getActiveResearchPackSummary(),
      activeTask: this.getActiveTaskSnapshot(),
      hasAssistantResponse: Boolean(this.lastAssistantResponse),
      isStreaming: this.isStreaming,
      routeSummary: this.lastRouteSummary,
      routeDetail: this.lastRouteDetail,
      routingMode: config.routingMode,
      hasPendingPreview: Boolean(this.previewSession),
      historyThreads: this.getConversationSummaries(),
      currentThreadId: this.currentThreadId
    });
  }

  postMessage(message) {
    void this.view?.webview.postMessage(message);
  }

  trimConversation() {
    const maxMessages = 24;
    if (this.messages.length <= maxMessages) {
      return;
    }

    this.messages.splice(0, this.messages.length - maxMessages);
  }

  buildTaskSignals(prompt, options = {}) {
    const editor = vscode.window.activeTextEditor;
    const selectionLength = editor && !editor.selection.isEmpty
      ? editor.document.getText(editor.selection).length
      : 0;
    const diagnosticsCount = editor
      ? vscode.languages.getDiagnostics(editor.document.uri).length
      : 0;

    return {
      hasEditor: Boolean(editor),
      hasSelection: selectionLength > 0,
      selectionLength,
      languageId: editor?.document.languageId || '',
      diagnosticsCount,
      hasTerminalFailure: Boolean(options.terminalFailure?.output),
      hasResearchPack: Boolean(options.researchPack),
      workspaceScopedPrompt: /\b(workspace|repo|repository|project|codebase|across files|multiple files|system)\b/i.test(prompt)
    };
  }

  createPreviewSession(editor) {
    const replacement = extractPreferredSnippet(this.lastAssistantResponse).trim();
    if (!replacement) {
      void vscode.window.showInformationMessage('There is no code snippet to preview.');
      return null;
    }

    const relativePath = vscode.workspace.asRelativePath(editor.document.uri, false) || editor.document.fileName || 'untitled';
    return {
      targetUri: editor.document.uri.toString(),
      targetVersion: editor.document.version,
      label: relativePath,
      language: editor.document.languageId || 'plaintext',
      selection: serializeRange(editor.selection),
      originalText: editor.selection.isEmpty ? '' : editor.document.getText(editor.selection),
      replacement
    };
  }

  async acceptPreviewDiff() {
    if (!this.previewSession) {
      await this.previewLastResponseDiff();
      return;
    }

    const taskId = this.beginTask({
      kind: 'apply',
      label: 'Applying suggestion',
      text: 'Applying suggestion to the editor...',
      estimatedMs: estimateTaskDurationMs('apply', this.getConfig())
    });
    try {
      const session = this.previewSession;
      const targetUri = vscode.Uri.parse(session.targetUri);
      const document = await vscode.workspace.openTextDocument(targetUri);

      if (document.version !== session.targetVersion) {
        const action = await vscode.window.showWarningMessage(
          'The file changed after the diff preview was created. Rebuild the preview before applying it.',
          'Rebuild Preview'
        );

        this.clearPreviewSession();

        if (action === 'Rebuild Preview') {
          await vscode.window.showTextDocument(document, { preview: false });
          await this.previewLastResponseDiff();
        }
        return;
      }

      const editor = await vscode.window.showTextDocument(document, { preview: false });
      this.updateTask({
        id: taskId,
        text: 'Saving checkpoint and writing change...'
      });
      await this.createCheckpointForEditor(editor, 'pre-apply');
      const range = deserializeRange(session.selection);
      const applied = await editor.edit((editBuilder) => {
        if (range.isEmpty) {
          editBuilder.insert(range.start, session.replacement);
          return;
        }

        editBuilder.replace(range, session.replacement);
      });

      this.clearPreviewSession();

      if (applied) {
        this.lastSuggestionCheckpointKey = '';
        this.postMessage({
          type: 'status',
          text: `Applied suggestion to ${session.label}. Checkpoint saved.`
        });
        return;
      }

      void vscode.window.showWarningMessage('Could not apply the previewed change.');
    } finally {
      this.finishTask(taskId);
    }
  }

  async rejectPreviewDiff() {
    if (!this.previewSession) {
      return;
    }

    const label = this.previewSession.label;
    this.clearPreviewSession();
    this.postMessage({
      type: 'status',
      text: `Discarded preview for ${label}.`
    });
  }

  clearPreviewSession() {
    this.previewSession = null;
    this.updatePreviewActions();
    this.postRuntimeState();
  }

  updatePreviewActions() {
    if (this.previewSession) {
      this.acceptPreviewItem.show();
      this.rejectPreviewItem.show();
    } else {
      this.acceptPreviewItem.hide();
      this.rejectPreviewItem.hide();
    }
  }

  primeContextCaches() {
    primePromptContextCaches(this.getConfig());
  }

  getRecentTerminalFailure(config) {
    if (!config.includeTerminalFailureContext) {
      return null;
    }

    return this.terminalMonitor?.getLatestFailure?.() || null;
  }

  async refreshLatestCheckpoint() {
    try {
      this.latestCheckpoint = await this.checkpointManager.getLatestCheckpoint();
    } catch (error) {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] checkpoint: ${formatError(error)}`);
      this.latestCheckpoint = null;
    }

    this.postRuntimeState();
  }

  async maybeCreateSuggestionCheckpoint() {
    const editor = vscode.window.activeTextEditor;
    const snippet = extractPreferredCodeBlock(this.lastAssistantResponse)?.content?.trim() || '';
    if (!editor || !snippet) {
      return;
    }

    const checkpointKey = buildCheckpointKey(editor.document.uri.toString(), editor.document.version, snippet);
    if (checkpointKey === this.lastSuggestionCheckpointKey) {
      return;
    }

    const created = await this.createCheckpointForEditor(editor, 'suggestion');
    if (created) {
      this.lastSuggestionCheckpointKey = checkpointKey;
    }
  }

  async createCheckpointForEditor(editor, reason) {
    if (!editor) {
      return null;
    }

    try {
      const checkpoint = await this.checkpointManager.createSnapshot({
        document: editor.document,
        messages: this.messages,
        reason,
        label: vscode.workspace.asRelativePath(editor.document.uri, false) || editor.document.fileName || 'untitled',
        selection: serializeRange(editor.selection)
      });
      this.latestCheckpoint = checkpoint;
      this.postRuntimeState();
      return checkpoint;
    } catch (error) {
      this.outputChannel.appendLine(`[${new Date().toISOString()}] checkpoint: ${formatError(error)}`);
      return null;
    }
  }

  async restoreLastCheckpoint() {
    if (this.isStreaming) {
      void vscode.window.showInformationMessage('Wait for the current Ollama response to finish before restoring a checkpoint.');
      return;
    }

    const latestCheckpoint = this.latestCheckpoint || await this.checkpointManager.getLatestCheckpoint();
    if (!latestCheckpoint) {
      void vscode.window.showInformationMessage('There is no saved checkpoint to restore yet.');
      return;
    }

    const modePick = await vscode.window.showQuickPick(
      [
        { label: 'Restore Code + Chat', mode: 'both' },
        { label: 'Restore Code Only', mode: 'code' },
        { label: 'Restore Chat Only', mode: 'chat' }
      ],
      {
        title: 'Restore last checkpoint',
        placeHolder: `${latestCheckpoint.label} • ${formatCheckpointTimestamp(latestCheckpoint.timestamp)}`
      }
    );

    if (!modePick) {
      return;
    }

    this.clearPreviewSession();
    const taskId = this.beginTask({
      kind: 'restore',
      label: 'Restoring checkpoint',
      text: `Restoring ${modePick.label.toLowerCase()}...`,
      estimatedMs: estimateTaskDurationMs('restore', this.getConfig())
    });
    try {
      const restored = await this.checkpointManager.restoreLatest(modePick.mode);
      if (!restored) {
        void vscode.window.showWarningMessage('The saved checkpoint could not be restored.');
        return;
      }

      if (restored.content !== null) {
        this.updateTask({
          id: taskId,
          text: 'Restoring editor content...'
        });
        const targetUri = vscode.Uri.parse(restored.targetUri);
        const document = await vscode.workspace.openTextDocument(targetUri);
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        await editor.edit((editBuilder) => {
          editBuilder.replace(fullDocumentRange(editor.document), restored.content);
        });
        if (restored.selection) {
          editor.selection = deserializeRange(restored.selection);
          editor.revealRange(editor.selection);
        }
      }

      if (restored.messages) {
        this.updateTask({
          id: taskId,
          text: 'Restoring conversation state...'
        });
        this.messages = restored.messages;
        this.lastAssistantResponse = findLatestAssistantContent(this.messages);
        this.lastSuggestionCheckpointKey = '';
        this.clearPreviewSession();
        this.saveCurrentConversation();
        this.syncConversationState();
      }

      this.latestCheckpoint = latestCheckpoint;
      this.postMessage({
        type: 'status',
        text: `Restored ${modePick.label.toLowerCase()} from checkpoint.`
      });
      this.postRuntimeState();
    } finally {
      this.finishTask(taskId);
    }
  }

  async maybeWarmPreferredModel(reason) {
    const config = this.getConfig();
    if (!config.enableModelWarmup || this.isStreaming) {
      return;
    }

    const model = this.pickWarmModel(config);
    if (!model) {
      return;
    }

    const warmKey = `${config.baseUrl}::${model}::${config.keepAlive}`;
    const now = Date.now();
    if (this.warmModelPromise && this.lastWarmKey === warmKey) {
      return this.warmModelPromise;
    }

    if (this.lastWarmKey === warmKey && now - this.lastWarmAt < 60000) {
      return;
    }

    this.cancelModelWarmup();
    this.lastWarmKey = warmKey;
    this.warmAbortController = new AbortController();

    this.warmModelPromise = this.engine.client.warmModel({
      baseUrl: config.baseUrl,
      model,
      keepAlive: config.keepAlive,
      timeoutMs: Math.min(config.routerTimeoutMs, 10000),
      signal: this.warmAbortController.signal
    })
      .then(() => {
        this.lastWarmAt = Date.now();
      })
      .catch((error) => {
        if (error instanceof Error && error.name === 'AbortError') {
          return;
        }

        this.outputChannel.appendLine(`[${new Date().toISOString()}] warmup: ${formatError(error)}`);
      })
      .finally(() => {
        this.warmModelPromise = null;
        this.warmAbortController = null;
      });

    return this.warmModelPromise;
  }

  async insertAssistantSnippet(snippet) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage('Open an editor before inserting a snippet.');
      return;
    }

    const normalizedSnippet = (extractPreferredCodeBlock(snippet)?.content || extractPreferredSnippet(snippet)).trim();
    if (!normalizedSnippet) {
      void vscode.window.showInformationMessage('There is no snippet content to insert.');
      return;
    }

    const inserted = await editor.insertSnippet(
      new vscode.SnippetString(escapeSnippetText(normalizedSnippet)),
      editor.selection
    );

    if (inserted) {
      this.postMessage({
        type: 'status',
        text: 'Snippet inserted at the current selection.'
      });
    }
  }

  async createFileFromLastResponse() {
    const codeBlock = extractPreferredCodeBlock(this.lastAssistantResponse);
    if (!codeBlock?.content?.trim()) {
      void vscode.window.showInformationMessage('The latest assistant response does not contain a code block to save as a file.');
      return;
    }

    await this.createFileFromAssistantCode(codeBlock.content, codeBlock.language);
  }

  async createFileFromAssistantCode(snippet, language = '') {
    const codeBlock = extractPreferredCodeBlock(snippet);
    const content = (codeBlock?.content || String(snippet || '')).trim();
    const languageHint = String(codeBlock?.language || language || '').trim().toLowerCase();
    if (!content) {
      void vscode.window.showInformationMessage('There is no file content to create.');
      return;
    }

    const targetUri = await this.pickAssistantFileTargetUri(content, languageHint);
    if (!targetUri) {
      return;
    }

    const exists = await uriExists(targetUri);
    if (exists) {
      const overwrite = await vscode.window.showWarningMessage(
        `Overwrite ${vscode.workspace.asRelativePath(targetUri, false) || targetUri.fsPath || targetUri.path}?`,
        { modal: true },
        'Overwrite'
      );

      if (overwrite !== 'Overwrite') {
        return;
      }
    }

    await vscode.workspace.fs.createDirectory(getParentUri(targetUri));
    await vscode.workspace.fs.writeFile(targetUri, new TextEncoder().encode(content));

    const document = await vscode.workspace.openTextDocument(targetUri);
    await vscode.window.showTextDocument(document, { preview: false });
    this.postMessage({
      type: 'status',
      text: `Created ${vscode.workspace.asRelativePath(targetUri, false) || targetUri.fsPath || targetUri.path}.`
    });
  }

  async pickAssistantFileTargetUri(snippet, languageHint) {
    const activeEditor = vscode.window.activeTextEditor;
    const activeWorkspaceFolder = activeEditor ? vscode.workspace.getWorkspaceFolder(activeEditor.document.uri) : null;
    const workspaceFolder = activeWorkspaceFolder || vscode.workspace.workspaceFolders?.[0] || null;

    if (!workspaceFolder) {
      return vscode.window.showSaveDialog({
        saveLabel: 'Create File',
        defaultUri: vscode.Uri.file(path.join(process.env.HOME || process.cwd(), deriveAssistantFileName(snippet, languageHint))),
        filters: buildLanguageSaveFilters(languageHint)
      });
    }

    const suggestedPath = await buildSuggestedAssistantFilePath(workspaceFolder, activeEditor, snippet, languageHint);
    const targetPath = await vscode.window.showInputBox({
      title: 'Create file from assistant code',
      prompt: 'Enter a workspace-relative path for the new file.',
      value: suggestedPath,
      valueSelection: [0, suggestedPath.length]
    });

    if (!targetPath?.trim()) {
      return null;
    }

    return resolveWorkspaceRelativeUri(workspaceFolder.uri, targetPath.trim());
  }

  async runAssistantCommand(command) {
    const normalizedCommand = sanitizeCommandText(command);
    if (!normalizedCommand) {
      void vscode.window.showInformationMessage('There is no runnable command in that block.');
      return;
    }

    const scaffoldIssues = findShellScaffoldIssues(normalizedCommand);
    if (scaffoldIssues.length) {
      const firstIssue = scaffoldIssues[0];
      const action = await vscode.window.showWarningMessage(
        'This assistant-generated shell block looks malformed.',
        {
          modal: true,
          detail: `It tries to create file-like paths with mkdir: ${firstIssue.targets.join(', ')}\n\n${firstIssue.line}`
        },
        'Run Anyway'
      );

      if (action !== 'Run Anyway') {
        return;
      }
    }

    const previewLines = normalizedCommand.split('\n');
    const preview = previewLines.slice(0, 6).join('\n');
    const action = await vscode.window.showWarningMessage(
      'Run this assistant-generated command in the integrated terminal?',
      {
        modal: true,
        detail: previewLines.length > 6 ? `${preview}\n…` : preview
      },
      'Run'
    );

    if (action !== 'Run') {
      return;
    }

    const terminal = vscode.window.activeTerminal || vscode.window.createTerminal('Gopher');
    terminal.show(true);
    terminal.sendText(normalizedCommand, true);
    this.postMessage({
      type: 'status',
      text: 'Command sent to the integrated terminal.'
    });
  }

  cancelModelWarmup() {
    this.warmAbortController?.abort();
    this.warmAbortController = null;
    this.warmModelPromise = null;
  }

  pickWarmModel(config) {
    return this.getEffectiveModel(config);
  }

  queueAssistantDelta(chunk) {
    if (!chunk) {
      return;
    }

    this.pendingAssistantDelta += chunk;
    if (this.assistantDeltaFlushTimer) {
      return;
    }

    this.assistantDeltaFlushTimer = setTimeout(() => {
      this.assistantDeltaFlushTimer = null;
      this.flushAssistantDeltaBuffer();
    }, ASSISTANT_DELTA_BATCH_MS);
  }

  flushAssistantDeltaBuffer() {
    if (!this.pendingAssistantDelta) {
      this.clearAssistantDeltaBuffer();
      return;
    }

    this.postMessage({
      type: 'assistantDelta',
      text: this.pendingAssistantDelta
    });
    this.pendingAssistantDelta = '';
    this.clearAssistantDeltaBuffer(false);
  }

  clearAssistantDeltaBuffer(clearPending = true) {
    if (this.assistantDeltaFlushTimer) {
      clearTimeout(this.assistantDeltaFlushTimer);
      this.assistantDeltaFlushTimer = null;
    }

    if (clearPending) {
      this.pendingAssistantDelta = '';
    }
  }
}

function formatError(error) {
  if (error instanceof Error) {
    return error.message;
  }

  return 'Unknown Ollama error.';
}

function serializeRange(range) {
  return {
    start: {
      line: range.start.line,
      character: range.start.character
    },
    end: {
      line: range.end.line,
      character: range.end.character
    }
  };
}

function deserializeRange(range) {
  return new vscode.Range(
    new vscode.Position(range.start.line, range.start.character),
    new vscode.Position(range.end.line, range.end.character)
  );
}

function fullDocumentRange(document) {
  const lastLine = Math.max(0, document.lineCount - 1);
  const lastCharacter = document.lineAt(lastLine).text.length;
  return new vscode.Range(new vscode.Position(0, 0), new vscode.Position(lastLine, lastCharacter));
}

function findLatestAssistantContent(messages) {
  for (let index = (messages || []).length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant' && typeof message.content === 'string' && message.content.trim()) {
      return message.content;
    }
  }

  return '';
}

function formatCheckpointTimestamp(timestamp) {
  const date = timestamp ? new Date(timestamp) : null;
  if (!date || Number.isNaN(date.getTime())) {
    return 'unknown time';
  }

  return date.toLocaleString();
}

function buildCheckpointKey(targetUri, documentVersion, content) {
  return [targetUri, documentVersion, hashText(content)].join('::');
}

function hashText(value) {
  const normalized = String(value || '');
  let hash = 2166136261;

  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(36);
}

async function uriExists(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

function getParentUri(uri) {
  if (uri.scheme === 'file') {
    return vscode.Uri.file(path.dirname(uri.fsPath));
  }

  return uri.with({ path: path.posix.dirname(uri.path) });
}

function resolveWorkspaceRelativeUri(workspaceUri, targetPath) {
  const normalized = String(targetPath || '').trim().replace(/\\/g, '/');
  if (!normalized) {
    return null;
  }

  if (path.isAbsolute(normalized)) {
    return vscode.Uri.file(normalized);
  }

  const segments = normalized.replace(/^\.\/+/, '').split('/').filter(Boolean);
  return vscode.Uri.joinPath(workspaceUri, ...segments);
}

async function buildSuggestedAssistantFilePath(workspaceFolder, activeEditor, snippet, languageHint) {
  const defaultFileName = deriveAssistantFileName(snippet, languageHint);
  if (!activeEditor) {
    return findAvailableWorkspaceRelativePath(workspaceFolder.uri, defaultFileName);
  }

  const relativeDirectory = path.dirname(vscode.workspace.asRelativePath(activeEditor.document.uri, false));
  if (!relativeDirectory || relativeDirectory === '.') {
    return findAvailableWorkspaceRelativePath(workspaceFolder.uri, defaultFileName);
  }

  return findAvailableWorkspaceRelativePath(
    workspaceFolder.uri,
    path.posix.join(relativeDirectory.replace(/\\/g, '/'), defaultFileName)
  );
}

async function findAvailableWorkspaceRelativePath(workspaceUri, relativePath) {
  const normalizedPath = String(relativePath || '').trim().replace(/\\/g, '/');
  if (!normalizedPath) {
    return '';
  }

  const initialUri = resolveWorkspaceRelativeUri(workspaceUri, normalizedPath);
  if (!initialUri || !(await uriExists(initialUri))) {
    return normalizedPath;
  }

  const directory = path.posix.dirname(normalizedPath);
  const fileName = path.posix.basename(normalizedPath);
  const extension = path.posix.extname(fileName);
  const bareName = extension ? fileName.slice(0, -extension.length) : fileName;

  for (let counter = 2; counter < 1000; counter += 1) {
    const nextFileName = `${bareName}-${counter}${extension}`;
    const nextPath = directory && directory !== '.'
      ? path.posix.join(directory, nextFileName)
      : nextFileName;
    const candidateUri = resolveWorkspaceRelativeUri(workspaceUri, nextPath);
    if (candidateUri && !(await uriExists(candidateUri))) {
      return nextPath;
    }
  }

  return normalizedPath;
}

function buildLanguageSaveFilters(languageHint) {
  const extension = languageToExtension(languageHint);
  if (!extension) {
    return {
      Files: ['*']
    };
  }

  if (extension === 'Dockerfile') {
    return {
      Dockerfile: ['Dockerfile']
    };
  }

  return {
    [languageHint || 'Source file']: [extension]
  };
}

function getActiveEditorRelativePath() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return '';
  }

  return vscode.workspace.asRelativePath(editor.document.uri, false) || editor.document.fileName || '';
}

function mergePromptContexts(promptContext, researchPack) {
  const sections = [];
  const previewParts = [];

  if (researchPack?.compactContext) {
    sections.push(researchPack.compactContext);
    previewParts.push(`pack: ${researchPack.title}`);
  }

  if (promptContext?.modelInput) {
    sections.push(promptContext.modelInput);
  }

  if (promptContext?.preview) {
    previewParts.push(promptContext.preview);
  }

  if (researchPack?.preview) {
    previewParts.push(researchPack.preview);
  }

  return {
    modelInput: sections.filter(Boolean).join('\n\n'),
    preview: [...new Set(previewParts.filter(Boolean))].join(' | ')
  };
}

function buildResearchPackChatMessage(pack) {
  const fileList = Array.isArray(pack?.files)
    ? pack.files.slice(0, 5).map((file) => `- ${file.path}`).join('\n')
    : '';

  return [
    `Created and pinned research pack **${pack.title}**.`,
    '',
    `Goal: ${pack.goal}`,
    pack.preview ? `Summary: ${pack.preview}` : '',
    fileList ? ['Key files:', fileList].join('\n') : '',
    '',
    'This pack will now be injected as compact hidden context for this conversation.'
  ]
    .filter(Boolean)
    .join('\n');
}

function normalizeResearchAssignments(value) {
  if (!value || typeof value !== 'object') {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value)
      .map(([key, packId]) => [String(key || '').trim(), String(packId || '').trim()])
      .filter(([key, packId]) => key && packId)
  );
}

function buildOllamaOptions(config) {
  const options = {
    num_predict: Math.max(32, config.requestNumPredict),
    num_ctx: Math.max(512, config.requestNumCtx)
  };

  if (config.stopSequences.length) {
    options.stop = config.stopSequences;
  }

  return options;
}

function applyPerformanceProfile(config) {
  const performanceMode = normalizePerformanceMode(config.performanceMode);
  const stopSequences = normalizeStopSequences([
    ...(Array.isArray(config.stopSequences) ? config.stopSequences : []),
    'Assistant:',
    'System:'
  ]);

  const normalized = {
    ...config,
    performanceMode,
    stopSequences
  };

  if (performanceMode === 'maxSpeed') {
    return {
      ...normalized,
      routingMode: normalized.routingMode === 'blend' ? 'dynamic' : normalized.routingMode,
      includeWorkspaceContext: false,
      includeGitStatus: false,
      includeReferenceContext: false,
      includeImportContext: false,
      contextBudgetTokens: Math.min(normalized.contextBudgetTokens, 900),
      surroundingContextLines: Math.min(normalized.surroundingContextLines, 3),
      maxFileOutlineSymbols: Math.min(normalized.maxFileOutlineSymbols, 6),
      maxActiveSymbolBodyChars: Math.min(normalized.maxActiveSymbolBodyChars, 1400),
      maxReferenceCallSites: Math.min(normalized.maxReferenceCallSites, 1),
      referenceContextLines: Math.min(normalized.referenceContextLines, 1),
      importContextLines: Math.min(normalized.importContextLines, 10),
      promptContextCacheMs: Math.max(normalized.promptContextCacheMs, 1000),
      modelCatalogCacheMs: Math.max(normalized.modelCatalogCacheMs, 120000),
      workspaceIndexCacheMs: Math.max(normalized.workspaceIndexCacheMs, 120000),
      gitContextCacheMs: Math.max(normalized.gitContextCacheMs, 15000),
      historyTurns: Math.min(normalized.historyTurns, 2),
      fastPathPromptChars: Math.max(normalized.fastPathPromptChars, 48),
      enableAutoEscalation: false,
      maxEscalations: 0,
      requestNumPredict: Math.min(normalized.requestNumPredict, 512),
      requestNumCtx: Math.min(normalized.requestNumCtx, 2048),
      routerTimeoutMs: Math.min(normalized.routerTimeoutMs, 8000),
      secondaryStageTimeoutMs: Math.min(normalized.secondaryStageTimeoutMs, 15000),
      inlineCompletionsDebounceMs: Math.min(normalized.inlineCompletionsDebounceMs, 120),
      inlineCompletionsPrefixChars: Math.min(normalized.inlineCompletionsPrefixChars, 900),
      inlineCompletionsSuffixChars: Math.min(normalized.inlineCompletionsSuffixChars, 320),
      inlineCompletionsMaxPredict: Math.min(normalized.inlineCompletionsMaxPredict, 64),
      inlineCompletionsNumCtx: Math.min(normalized.inlineCompletionsNumCtx, 1024),
      inlineCompletionsTimeoutMs: Math.min(normalized.inlineCompletionsTimeoutMs, 4000),
      maxSymbolDefinitions: Math.min(normalized.maxSymbolDefinitions, 1),
      symbolContextLines: Math.min(normalized.symbolContextLines, 4),
      researchIndexMaxFiles: Math.min(normalized.researchIndexMaxFiles, 80),
      researchIndexMaxSymbolsPerFile: Math.min(normalized.researchIndexMaxSymbolsPerFile, 8),
      researchPackMaxFiles: Math.min(normalized.researchPackMaxFiles, 6),
      researchPackContextTokens: Math.min(normalized.researchPackContextTokens, 280)
    };
  }

  if (performanceMode === 'highSpeed') {
    return {
      ...normalized,
      contextBudgetTokens: Math.min(normalized.contextBudgetTokens, 1400),
      promptContextCacheMs: Math.max(normalized.promptContextCacheMs, 750),
      modelCatalogCacheMs: Math.max(normalized.modelCatalogCacheMs, 60000),
      workspaceIndexCacheMs: Math.max(normalized.workspaceIndexCacheMs, 90000),
      historyTurns: Math.min(normalized.historyTurns, 3),
      requestNumPredict: Math.min(normalized.requestNumPredict, 768),
      requestNumCtx: Math.min(normalized.requestNumCtx, 3072),
      inlineCompletionsDebounceMs: Math.min(normalized.inlineCompletionsDebounceMs, 140),
      inlineCompletionsPrefixChars: Math.min(normalized.inlineCompletionsPrefixChars, 1200),
      inlineCompletionsSuffixChars: Math.min(normalized.inlineCompletionsSuffixChars, 480),
      inlineCompletionsMaxPredict: Math.min(normalized.inlineCompletionsMaxPredict, 72),
      inlineCompletionsNumCtx: Math.min(normalized.inlineCompletionsNumCtx, 1024),
      researchIndexMaxFiles: Math.min(normalized.researchIndexMaxFiles, 120),
      researchIndexMaxSymbolsPerFile: Math.min(normalized.researchIndexMaxSymbolsPerFile, 10),
      researchPackMaxFiles: Math.min(normalized.researchPackMaxFiles, 8),
      researchPackContextTokens: Math.min(normalized.researchPackContextTokens, 360)
    };
  }

  return normalized;
}

function normalizePerformanceMode(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'highspeed') {
    return 'highSpeed';
  }

  if (normalized === 'maxspeed') {
    return 'maxSpeed';
  }

  return normalized === 'balanced' ? 'balanced' : 'highSpeed';
}

function estimateTaskDurationMs(kind, config = {}, options = {}) {
  const normalizedKind = String(kind || '').trim().toLowerCase();

  switch (normalizedKind) {
    case 'models':
      return 8000;
    case 'research':
      return 10000
        + Math.min(12000, (Number(config.researchIndexMaxFiles) || 0) * 40)
        + Math.min(4000, Math.max(0, Number(options.goalLength) || 0) * 10);
    case 'preview':
      return 3500;
    case 'apply':
      return 5000;
    case 'restore':
      return 5000;
    case 'chat':
    default: {
      const performanceMode = normalizePerformanceMode(config.performanceMode);
      let estimate = performanceMode === 'maxSpeed'
        ? 30000
        : (performanceMode === 'highSpeed' ? 45000 : 65000);

      if (config.routingMode === 'blend') {
        estimate += 15000;
      } else if (config.routingMode === 'dynamic') {
        estimate += 8000;
      }

      if (config.includeWorkspaceContext) {
        estimate += 3000;
      }

      if (config.includeGitStatus) {
        estimate += 5000;
      }

      const promptLength = Math.max(0, Number(options.promptLength) || 0);
      if (promptLength > 240) {
        estimate += 8000;
      }
      if (promptLength > 600) {
        estimate += 12000;
      }

      return estimate;
    }
  }
}

function clampEstimatedMs(value) {
  const normalized = Number(value);
  if (!Number.isFinite(normalized) || normalized <= 0) {
    return 15000;
  }

  return Math.max(1000, Math.min(normalized, 15 * 60 * 1000));
}

module.exports = {
  activate,
  deactivate
};
