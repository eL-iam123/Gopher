const vscode = require('vscode');
const { exec } = require('child_process');
const { promisify } = require('util');
const { estimateTokenCount, matchesAnyGlob, truncateToTokenBudget } = require('./shared');

const execAsync = promisify(exec);
const WORKSPACE_FILE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rs,java,cs,cpp,c,h,html,css,scss,md,json,yml,yaml,toml,xml,sh}';
const WORKSPACE_EXCLUDE_GLOB = '**/{node_modules,.git,dist,out,build,coverage,.next,.turbo,target}/**';
const SYMBOL_PATTERN = /[$A-Z_a-z][$\w]*/g;
const CHARS_PER_TOKEN = 4;
const ACTIVE_EDITOR_PRIME_DEBOUNCE_MS = 140;
const SYMBOL_KIND_LABELS = new Map([
  [vscode.SymbolKind.File, 'file'],
  [vscode.SymbolKind.Module, 'module'],
  [vscode.SymbolKind.Namespace, 'namespace'],
  [vscode.SymbolKind.Package, 'package'],
  [vscode.SymbolKind.Class, 'class'],
  [vscode.SymbolKind.Method, 'method'],
  [vscode.SymbolKind.Property, 'property'],
  [vscode.SymbolKind.Field, 'field'],
  [vscode.SymbolKind.Constructor, 'constructor'],
  [vscode.SymbolKind.Enum, 'enum'],
  [vscode.SymbolKind.Interface, 'interface'],
  [vscode.SymbolKind.Function, 'function'],
  [vscode.SymbolKind.Variable, 'variable'],
  [vscode.SymbolKind.Constant, 'constant'],
  [vscode.SymbolKind.Struct, 'struct']
]);
const OUTLINE_SYMBOL_KINDS = new Set([
  vscode.SymbolKind.Module,
  vscode.SymbolKind.Namespace,
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Enum,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Struct
]);
const SYMBOL_SKIP_WORDS = new Set([
  'and',
  'async',
  'await',
  'class',
  'const',
  'else',
  'export',
  'false',
  'function',
  'if',
  'import',
  'let',
  'new',
  'null',
  'return',
  'static',
  'this',
  'true',
  'undefined',
  'var'
]);
const CONTEXT_CACHE = {
  initialized: false,
  workspaceIndex: {
    key: '',
    value: [],
    expiresAt: 0,
    dirty: true,
    pending: null
  },
  git: {
    rootPath: '',
    value: {
      status: '',
      diff: ''
    },
    expiresAt: 0,
    dirty: true,
    pending: null
  },
  promptContext: {
    key: '',
    value: null,
    expiresAt: 0,
    dirty: true,
    pending: null
  },
  activeEditor: {
    key: '',
    value: null,
    dirty: true,
    pending: null,
    pendingKey: '',
    timer: null,
    config: null
  }
};

function buildContextPreview() {
  const parts = [];
  const editor = vscode.window.activeTextEditor;

  if (editor) {
    const relativePath = vscode.workspace.asRelativePath(editor.document.uri, false) || editor.document.fileName;
    parts.push(relativePath);
    parts.push(editor.selection.isEmpty ? editor.document.languageId : `${editor.document.getText(editor.selection).length} chars selected`);
  } else {
    parts.push('No active editor');
  }

  const folders = vscode.workspace.workspaceFolders?.map((folder) => folder.name) ?? [];
  if (folders.length) {
    parts.push(folders.join(', '));
  }

  return parts.join(' | ');
}

async function collectPromptContext(config, options = {}) {
  ensureContextCachesInitialized();
  primePromptContextCaches(config);

  const sections = [];
  const previewParts = [];
  const budget = createBudget(config.contextBudgetTokens);
  const editor = vscode.window.activeTextEditor;
  const privateFileGlobs = normalizePrivateGlobs(config.privateFileGlobs);
  const editorSnapshot = await getCachedActiveEditorSnapshot(config);
  const terminalFailure = normalizeTerminalFailureContext(options.terminalFailure, config);
  const visibleEditors = vscode.window.visibleTextEditors
    .filter((visibleEditor) => visibleEditor !== editor)
    .map((visibleEditor) => vscode.workspace.asRelativePath(visibleEditor.document.uri, false))
    .filter(Boolean)
    .slice(0, 8);
  const promptCacheKey = buildPromptContextCacheKey({
    config,
    editor,
    editorSnapshot,
    privateFileGlobs,
    terminalFailure,
    visibleEditors
  });
  const cachedPromptContext = await getCachedPromptContext(promptCacheKey, config.promptContextCacheMs);
  if (cachedPromptContext) {
    return cachedPromptContext;
  }

  // Start independent context fetches in parallel
  const gitContextPromise = config.includeGitStatus
    ? getCachedGitContext(config.gitContextCacheMs)
    : Promise.resolve({ status: '', diff: '' });

  const workspaceIndexPromise = (config.includeWorkspaceContext && vscode.workspace.workspaceFolders?.length)
    ? getCachedWorkspaceIndex(privateFileGlobs, config.workspaceIndexCacheMs)
    : Promise.resolve([]);

  let symbolContextPromise = Promise.resolve({ section: '', preview: '', tokens: 0 });

  if (editor && editorSnapshot && !editorSnapshot.isPrivateFile) {
    symbolContextPromise = collectSymbolDefinitions({
      document: editor.document,
      selection: editor.selection,
      config,
      privateFileGlobs,
      remainingTokens: budget.remainingTokens // Note: this is an estimate as budget changes
    });
  }

  if (editor && editorSnapshot) {
    pushSection(sections, budget, [
      `Active file: ${editorSnapshot.relativePath}`,
      `Language: ${editorSnapshot.languageId}`,
      `Cursor: line ${editorSnapshot.cursorLine}, column ${editorSnapshot.cursorChar}`
    ].join('\n'), {
      required: true
    });
    if (editorSnapshot.breadcrumbPath) {
      pushSection(sections, budget, `Context path: ${editorSnapshot.breadcrumbPath}`, {
        maxTokens: Math.min(80, budget.remainingTokens)
      });
      previewParts.push(editorSnapshot.breadcrumbPath);
    }

    if (editorSnapshot.isPrivateFile) {
      pushSection(sections, budget, 'Active file content omitted because it matches a private-file rule.');
      previewParts.push(`${editorSnapshot.relativePath} (private content omitted)`);
    } else if (editorSnapshot.selectedText) {
      pushSection(sections, budget, `Selected code:\n${editorSnapshot.selectedText}`, {
        preserveStart: true,
        maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.45), 160), budget.remainingTokens)
      });
      pushSection(
        sections,
        budget,
        `Surrounding context (lines ${editorSnapshot.surroundingStartLine}-${editorSnapshot.surroundingEndLine}):\n${editorSnapshot.surroundingContext}`,
        {
          preserveStart: true,
          maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.2), 80), budget.remainingTokens)
        }
      );
      if (editorSnapshot.fileSkeletonText) {
        pushSection(sections, budget, `File skeleton:\n${editorSnapshot.fileSkeletonText}`, {
          maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.12), 60), budget.remainingTokens)
        });
      }
      previewParts.push(`${editorSnapshot.relativePath} (selection + context included)`);
    } else {
      pushSection(sections, budget, `${editorSnapshot.fileContextLabel}:\n${editorSnapshot.fileContextText}`, {
        preserveStart: true,
        maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.45), 160), budget.remainingTokens)
      });
      previewParts.push(`${editorSnapshot.relativePath} (file included)`);
    }

    if (editorSnapshot.diagnosticsText) {
      pushSection(sections, budget, `Diagnostics:\n${editorSnapshot.diagnosticsText}`, {
        maxTokens: Math.min(120, budget.remainingTokens)
      });
    }

    if (terminalFailure.section) {
      const inserted = pushSection(sections, budget, terminalFailure.section, {
        preserveStart: false,
        maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.12), 60), budget.remainingTokens)
      });
      if (inserted) {
        previewParts.push(terminalFailure.preview);
      }
    }

    if (editorSnapshot.importContextText) {
      const inserted = pushSection(sections, budget, editorSnapshot.importContextText, {
        preserveStart: true,
        maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.12), 60), budget.remainingTokens)
      });
      if (inserted) {
        previewParts.push('import context');
      }
    }

    if (editorSnapshot.referenceCallSitesText) {
      const inserted = pushSection(sections, budget, editorSnapshot.referenceCallSitesText, {
        preserveStart: true,
        maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.14), 70), budget.remainingTokens)
      });
      if (inserted) {
        previewParts.push(editorSnapshot.referencePreview || 'reference call-sites');
      }
    }

    const [symbolContext, gitContext, fileList] = await Promise.all([
      symbolContextPromise,
      gitContextPromise,
      workspaceIndexPromise
    ]);

    if (symbolContext.section) {
      const inserted = pushSection(sections, budget, symbolContext.section, {
        preserveStart: true,
        maxTokens: Math.min(symbolContext.tokens, budget.remainingTokens)
      });
      if (inserted) {
        previewParts.push(symbolContext.preview);
      }
    }
    appendDeferredContextSections({
      config,
      budget,
      sections,
      previewParts,
      gitContext,
      fileList,
      visibleEditors
    });
  } else {
    pushSection(sections, budget, 'There is no active editor.', {
      required: true
    });
    previewParts.push('No active editor');

    const [gitContext, fileList] = await Promise.all([
      gitContextPromise,
      workspaceIndexPromise
    ]);

    appendDeferredContextSections({
      config,
      budget,
      sections,
      previewParts,
      gitContext,
      fileList,
      visibleEditors
    });
  }

  const result = {
    modelInput: sections.join('\n\n'),
    preview: previewParts.join(' | ')
  };

  storeCachedPromptContext(promptCacheKey, result, config.promptContextCacheMs);
  return result;
}

function createBudget(maxTokens) {
  return {
    remainingTokens: Math.max(0, Number(maxTokens) || 0)
  };
}

function appendDeferredContextSections({ config, budget, sections, previewParts, gitContext, fileList, visibleEditors }) {
  if (gitContext.status) {
    pushSection(sections, budget, `Git status:\n${gitContext.status}`, {
      maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.14), 60), budget.remainingTokens)
    });
  }

  if (gitContext.diff) {
    pushSection(sections, budget, `Git staged changes (diff):\n${gitContext.diff}`, {
      preserveStart: true,
      maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.12), 60), budget.remainingTokens)
    });
  }

  if (visibleEditors.length) {
    pushSection(sections, budget, `Other visible editors:\n${visibleEditors.join('\n')}`, {
      maxTokens: Math.min(90, budget.remainingTokens)
    });
  }

  if (fileList.length) {
    const inserted = pushSection(sections, budget, `Workspace file index:\n${fileList.join('\n')}`, {
      maxTokens: Math.min(Math.max(Math.floor(config.contextBudgetTokens * 0.1), 50), budget.remainingTokens)
    });
    if (inserted) {
      previewParts.push(`${fileList.length} files indexed`);
    }
  } else if (vscode.workspace.workspaceFolders?.length) {
    previewParts.push(vscode.workspace.workspaceFolders.map((folder) => folder.name).join(', '));
  }
}

function pushSection(sections, budget, value, options = {}) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return '';
  }

  if (budget.remainingTokens <= 0 && !options.required) {
    return '';
  }

  const availableTokens = budget.remainingTokens > 0
    ? budget.remainingTokens
    : (options.required ? 24 : 0);
  const requestedTokens = options.maxTokens ?? availableTokens;
  const allowedTokens = Math.max(1, Math.min(availableTokens, requestedTokens));
  const fitted = truncateToTokenBudget(normalized, allowedTokens, {
    charsPerToken: CHARS_PER_TOKEN,
    preserveStart: options.preserveStart !== false
  }).trim();

  if (!fitted) {
    return '';
  }

  sections.push(fitted);
  budget.remainingTokens = Math.max(0, budget.remainingTokens - estimateTokenCount(fitted, CHARS_PER_TOKEN));
  return fitted;
}

function truncate(value, maxLength) {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength)}\n\n[truncated]`;
}

function formatDiagnostic(diagnostic) {
  const line = diagnostic.range.start.line + 1;
  const column = diagnostic.range.start.character + 1;
  return `- ${severityLabel(diagnostic.severity)} at ${line}:${column}: ${diagnostic.message}`;
}

function severityLabel(severity) {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'unknown';
  }
}

async function getGitStatus(rootPath) {
  if (!rootPath) {
    return '';
  }

  try {
    const { stdout } = await execAsync('git status --short', {
      cwd: rootPath,
      timeout: 2000
    });
    return stdout.trim();
  } catch {
    return '';
  }
}

async function getGitDiff(rootPath) {
  if (!rootPath) {
    return '';
  }

  try {
    const { stdout } = await execAsync('git diff --cached --no-color', {
      cwd: rootPath,
      timeout: 3000
    });
    return truncate(stdout.trim(), 4000);
  } catch {
    return '';
  }
}

function normalizePrivateGlobs(privateFileGlobs) {
  if (!Array.isArray(privateFileGlobs)) {
    return [];
  }

  return privateFileGlobs.map((glob) => String(glob).trim()).filter(Boolean);
}

async function collectSymbolDefinitions({ document, selection, config, privateFileGlobs, remainingTokens }) {
  if (!config.includeSymbolContext || config.maxSymbolDefinitions <= 0 || remainingTokens <= 0) {
    return {
      section: '',
      preview: '',
      tokens: 0
    };
  }

  const candidates = buildSymbolCandidates(document, selection, Math.max(config.maxSymbolDefinitions * 2, 1));
  if (!candidates.length) {
    return {
      section: '',
      preview: '',
      tokens: 0
    };
  }

  const locations = [];
  const seenLocations = new Set();
  const unresolvedWords = [];

  for (const candidate of candidates) {
    const definitions = await resolveDefinitions(document.uri, candidate.position);

    if (!definitions.length) {
      unresolvedWords.push(candidate.word);
      continue;
    }

    for (const definition of definitions) {
      const normalized = normalizeLocation(definition, candidate.word);
      if (!normalized) {
        continue;
      }

      const key = `${normalized.uri.toString()}#${normalized.range.start.line}:${normalized.range.start.character}`;
      if (seenLocations.has(key)) {
        continue;
      }

      seenLocations.add(key);
      locations.push(normalized);

      if (locations.length >= config.maxSymbolDefinitions) {
        break;
      }
    }

    if (locations.length >= config.maxSymbolDefinitions) {
      break;
    }
  }

  if (locations.length < config.maxSymbolDefinitions && unresolvedWords.length) {
    for (const word of [...new Set(unresolvedWords)]) {
      const workspaceSymbols = await resolveWorkspaceSymbols(word);

      for (const symbol of workspaceSymbols) {
        const normalized = normalizeLocation(symbol.location, word);
        if (!normalized) {
          continue;
        }

        const key = `${normalized.uri.toString()}#${normalized.range.start.line}:${normalized.range.start.character}`;
        if (seenLocations.has(key)) {
          continue;
        }

        seenLocations.add(key);
        locations.push(normalized);

        if (locations.length >= config.maxSymbolDefinitions) {
          break;
        }
      }

      if (locations.length >= config.maxSymbolDefinitions) {
        break;
      }
    }
  }

  if (!locations.length) {
    return {
      section: '',
      preview: '',
      tokens: 0
    };
  }

  const definitionSnippets = [];
  let remainingChars = Math.min(
    Math.max(remainingTokens, 1) * CHARS_PER_TOKEN,
    Math.min(config.maxFileContextChars, 3200)
  );

  for (const location of locations) {
    if (remainingChars <= 0) {
      break;
    }

    if (!['file', 'untitled'].includes(location.uri.scheme)) {
      continue;
    }

    const relativePath = vscode.workspace.asRelativePath(location.uri, false) || location.uri.fsPath || location.uri.path;
    if (matchesAnyGlob(relativePath, privateFileGlobs)) {
      continue;
    }

    let targetDocument;
    try {
      targetDocument = await vscode.workspace.openTextDocument(location.uri);
    } catch {
      continue;
    }

    const startLine = Math.max(0, location.range.start.line - config.symbolContextLines);
    const endLine = Math.min(targetDocument.lineCount - 1, location.range.end.line + config.symbolContextLines);
    const excerptRange = new vscode.Range(startLine, 0, endLine, targetDocument.lineAt(endLine).text.length);
    const excerpt = targetDocument.getText(excerptRange).trim();
    if (!excerpt) {
      continue;
    }

    const snippet = truncate(excerpt, Math.min(remainingChars, 2200));
    definitionSnippets.push(
      [
        `Symbol: ${location.label}`,
        `File: ${relativePath}:${location.range.start.line + 1}`,
        snippet
      ].join('\n')
    );
    remainingChars -= snippet.length;
  }

  if (!definitionSnippets.length) {
    return {
      section: '',
      preview: '',
      tokens: 0
    };
  }

  const section = `Resolved symbol definitions:\n${definitionSnippets.join('\n\n')}`;
  return {
    section,
    preview: `${definitionSnippets.length} symbol definition${definitionSnippets.length === 1 ? '' : 's'}`,
    tokens: estimateTokenCount(section, CHARS_PER_TOKEN)
  };
}

function buildSymbolCandidates(document, selection, maxCandidates) {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (word, position) => {
    if (!word || SYMBOL_SKIP_WORDS.has(word) || seen.has(word)) {
      return;
    }

    seen.add(word);
    candidates.push({
      word,
      position
    });
  };

  if (selection.isEmpty) {
    const wordRange = document.getWordRangeAtPosition(selection.active);
    if (wordRange) {
      addCandidate(document.getText(wordRange), wordRange.start);
    }

    return candidates.slice(0, maxCandidates);
  }

  const selectedText = document.getText(selection).slice(0, 2000);
  const selectionStartOffset = document.offsetAt(selection.start);

  for (const match of selectedText.matchAll(SYMBOL_PATTERN)) {
    const word = match[0];
    if (word.length < 2) {
      continue;
    }

    addCandidate(word, document.positionAt(selectionStartOffset + (match.index ?? 0)));
    if (candidates.length >= maxCandidates) {
      break;
    }
  }

  return candidates;
}

async function resolveDefinitions(uri, position) {
  try {
    return await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, position) || [];
  } catch {
    return [];
  }
}

async function resolveWorkspaceSymbols(query) {
  try {
    return await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', query) || [];
  } catch {
    return [];
  }
}

async function resolveDocumentSymbols(uri) {
  try {
    return await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri) || [];
  } catch {
    return [];
  }
}

async function resolveReferences(uri, position) {
  try {
    return await vscode.commands.executeCommand('vscode.executeReferenceProvider', uri, position) || [];
  } catch {
    return [];
  }
}

function normalizeLocation(location, label) {
  if (!location) {
    return null;
  }

  const uri = location.targetUri || location.uri;
  const range = location.targetSelectionRange || location.targetRange || location.range;

  if (!uri || !range) {
    return null;
  }

  return {
    uri,
    range,
    label
  };
}

function ensureContextCachesInitialized() {
  if (CONTEXT_CACHE.initialized) {
    return;
  }

  CONTEXT_CACHE.initialized = true;

  vscode.workspace.onDidCreateFiles(() => invalidateContextCaches({ workspaceIndex: true, git: true, activeEditor: true }));
  vscode.workspace.onDidDeleteFiles(() => invalidateContextCaches({ workspaceIndex: true, git: true, activeEditor: true }));
  vscode.workspace.onDidRenameFiles(() => {
    invalidateContextCaches({ workspaceIndex: true, git: true, activeEditor: true });
    scheduleActiveEditorSnapshotPrime();
  });
  vscode.workspace.onDidSaveTextDocument(() => {
    invalidateContextCaches({ git: true, activeEditor: true });
    scheduleActiveEditorSnapshotPrime();
  });
  vscode.workspace.onDidChangeTextDocument((event) => {
    const activeEditor = vscode.window.activeTextEditor;
    if (!activeEditor || activeEditor.document.uri.toString() !== event.document.uri.toString()) {
      return;
    }

    invalidateContextCaches({ activeEditor: true });
    scheduleActiveEditorSnapshotPrime();
  });
  vscode.window.onDidChangeActiveTextEditor(() => {
    invalidateContextCaches({ activeEditor: true });
    scheduleActiveEditorSnapshotPrime();
  });
  vscode.window.onDidChangeTextEditorSelection((event) => {
    if (event.textEditor !== vscode.window.activeTextEditor) {
      return;
    }

    invalidateContextCaches({ activeEditor: true });
    scheduleActiveEditorSnapshotPrime();
  });
  vscode.workspace.onDidChangeWorkspaceFolders(() => {
    invalidateContextCaches({ workspaceIndex: true, git: true, activeEditor: true });
    scheduleActiveEditorSnapshotPrime();
  });
}

function invalidateContextCaches({ workspaceIndex = false, git = false, activeEditor = false } = {}) {
  if (workspaceIndex) {
    CONTEXT_CACHE.workspaceIndex.dirty = true;
    CONTEXT_CACHE.workspaceIndex.expiresAt = 0;
  }

  if (git) {
    CONTEXT_CACHE.git.dirty = true;
    CONTEXT_CACHE.git.expiresAt = 0;
  }

  if (activeEditor) {
    CONTEXT_CACHE.activeEditor.dirty = true;
  }

  CONTEXT_CACHE.promptContext.dirty = true;
  CONTEXT_CACHE.promptContext.expiresAt = 0;
}

function scheduleActiveEditorSnapshotPrime() {
  const cache = CONTEXT_CACHE.activeEditor;
  if (!cache.config) {
    return;
  }

  clearTimeout(cache.timer);
  cache.timer = setTimeout(() => {
    cache.timer = null;
    void primeActiveEditorSnapshot(cache.config);
  }, ACTIVE_EDITOR_PRIME_DEBOUNCE_MS);
}

async function getCachedWorkspaceIndex(privateFileGlobs, cacheMs) {
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  if (!workspaceFolders.length) {
    return [];
  }

  const cacheKey = [
    workspaceFolders.map((folder) => folder.uri.toString()).join('|'),
    privateFileGlobs.join('|')
  ].join('::');
  const now = Date.now();
  const cache = CONTEXT_CACHE.workspaceIndex;

  if (!cache.dirty && cache.key === cacheKey && cache.expiresAt > now) {
    return cache.value;
  }

  if (cache.pending) {
    return cache.pending;
  }

  cache.pending = vscode.workspace
    .findFiles(WORKSPACE_FILE_GLOB, WORKSPACE_EXCLUDE_GLOB, 80)
    .then((files) => files
      .map((file) => vscode.workspace.asRelativePath(file, false))
      .filter(Boolean)
      .filter((relativePath) => !matchesAnyGlob(relativePath, privateFileGlobs))
      .slice(0, 40))
    .then((files) => {
      cache.key = cacheKey;
      cache.value = files;
      cache.expiresAt = now + Math.max(1000, cacheMs || 60000);
      cache.dirty = false;
      return files;
    })
    .finally(() => {
      cache.pending = null;
    });

  return cache.pending;
}

async function getCachedGitContext(cacheMs) {
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  if (!workspaceFolders.length) {
    return {
      status: '',
      diff: ''
    };
  }

  const rootPath = workspaceFolders[0].uri.fsPath;
  const now = Date.now();
  const cache = CONTEXT_CACHE.git;

  if (!cache.dirty && cache.rootPath === rootPath && cache.expiresAt > now) {
    return cache.value;
  }

  if (cache.pending) {
    return cache.pending;
  }

  cache.pending = Promise.all([
    getGitStatus(rootPath),
    getGitDiff(rootPath)
  ])
    .then(([status, diff]) => {
      cache.rootPath = rootPath;
      cache.value = {
        status,
        diff
      };
      cache.expiresAt = now + Math.max(1000, cacheMs || 5000);
      cache.dirty = false;
      return cache.value;
    })
    .finally(() => {
      cache.pending = null;
    });

  return cache.pending;
}

async function getCachedPromptContext(cacheKey, cacheMs) {
  const cache = CONTEXT_CACHE.promptContext;
  const now = Date.now();

  if (!cache.dirty && cache.key === cacheKey && cache.expiresAt > now) {
    return cache.value;
  }

  if (cache.pending && cache.key === cacheKey) {
    return cache.pending;
  }

  return null;
}

function storeCachedPromptContext(cacheKey, value, cacheMs) {
  const cache = CONTEXT_CACHE.promptContext;
  cache.key = cacheKey;
  cache.value = value;
  cache.expiresAt = Date.now() + Math.max(100, Number(cacheMs) || 0);
  cache.dirty = false;
  cache.pending = null;
}

function primePromptContextCaches(config) {
  ensureContextCachesInitialized();

  const normalizedConfig = normalizeContextCacheConfig(config);
  CONTEXT_CACHE.activeEditor.config = normalizedConfig;

  void primeActiveEditorSnapshot(normalizedConfig).catch(() => {});

  if (normalizedConfig.includeWorkspaceContext) {
    void getCachedWorkspaceIndex(normalizedConfig.privateFileGlobs, normalizedConfig.workspaceIndexCacheMs).catch(() => {});
  }

  if (normalizedConfig.includeGitStatus) {
    void getCachedGitContext(normalizedConfig.gitContextCacheMs).catch(() => {});
  }
}

async function getCachedActiveEditorSnapshot(config) {
  const normalizedConfig = normalizeContextCacheConfig(config);
  const cache = CONTEXT_CACHE.activeEditor;
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    cache.key = '';
    cache.value = null;
    cache.dirty = false;
    cache.config = normalizedConfig;
    return null;
  }

  const cacheKey = buildActiveEditorCacheKey(editor, normalizedConfig);
  cache.config = normalizedConfig;

  if (!cache.dirty && cache.key === cacheKey && cache.value) {
    return cache.value;
  }

  if (cache.pending && cache.pendingKey === cacheKey) {
    return cache.pending;
  }

  return primeActiveEditorSnapshot(normalizedConfig);
}

async function primeActiveEditorSnapshot(config) {
  const normalizedConfig = normalizeContextCacheConfig(config);
  const cache = CONTEXT_CACHE.activeEditor;
  const editor = vscode.window.activeTextEditor;

  if (!editor) {
    cache.key = '';
    cache.value = null;
    cache.dirty = false;
    cache.config = normalizedConfig;
    return null;
  }

  const cacheKey = buildActiveEditorCacheKey(editor, normalizedConfig);
  cache.config = normalizedConfig;

  if (!cache.dirty && cache.key === cacheKey && cache.value) {
    return cache.value;
  }

  if (cache.pending && cache.pendingKey === cacheKey) {
    return cache.pending;
  }

  cache.pendingKey = cacheKey;
  cache.pending = Promise.resolve(buildActiveEditorSnapshot(editor, normalizedConfig))
    .then((snapshot) => {
      cache.key = cacheKey;
      cache.value = snapshot;
      cache.dirty = false;
      return snapshot;
    })
    .finally(() => {
      cache.pending = null;
      cache.pendingKey = '';
    });

  return cache.pending;
}

async function buildActiveEditorSnapshot(editor, config) {
  const document = editor.document;
  const selection = editor.selection;
  const relativePath = vscode.workspace.asRelativePath(document.uri, false) || document.fileName;
  const isPrivateFile = matchesAnyGlob(relativePath, config.privateFileGlobs);
  const cacheKey = buildActiveEditorCacheKey(editor, config);
  const cursorLine = selection.active.line + 1;
  const cursorChar = selection.active.character + 1;
  const selectedText = selection.isEmpty ? '' : document.getText(selection).trim();
  const snapshot = {
    cacheKey,
    relativePath,
    languageId: document.languageId,
    cursorLine,
    cursorChar,
    selectedText,
    isPrivateFile,
    surroundingContext: '',
    surroundingStartLine: 0,
    surroundingEndLine: 0,
    fileContextLabel: 'File excerpt',
    fileContextText: '',
    fileSkeletonText: '',
    breadcrumbPath: '',
    referenceCallSitesText: '',
    referencePreview: '',
    importContextText: '',
    diagnosticsText: ''
  };

  if (isPrivateFile) {
    return snapshot;
  }

  const compressedContext = await buildCompressedActiveFileContext(document, selection.active, config);
  if (compressedContext) {
    snapshot.fileSkeletonText = compressedContext.outlineText || '';
    snapshot.breadcrumbPath = compressedContext.breadcrumbPath || '';
  }

  const anchor = pickContextAnchor(document, selection, compressedContext);

  if (selectedText) {
    const startLine = Math.max(0, selection.start.line - config.surroundingContextLines);
    const endLine = Math.min(document.lineCount - 1, selection.end.line + config.surroundingContextLines);
    const range = new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length);
    snapshot.surroundingContext = document.getText(range);
    snapshot.surroundingStartLine = startLine + 1;
    snapshot.surroundingEndLine = endLine + 1;
  } else {
    if (compressedContext) {
      snapshot.fileContextLabel = compressedContext.label;
      snapshot.fileContextText = compressedContext.text;
    } else {
      snapshot.fileContextText = getDocumentExcerpt(document, config.maxFileContextChars);
    }
  }

  if (anchor) {
    if (config.includeReferenceContext) {
      const referenceContext = await collectReferenceCallSites({
        document,
        anchor,
        config,
        privateFileGlobs: config.privateFileGlobs,
        currentSymbolRange: compressedContext?.currentSymbolRange || null
      });
      snapshot.referenceCallSitesText = referenceContext.text;
      snapshot.referencePreview = referenceContext.preview;
    }

    if (config.includeImportContext) {
      snapshot.importContextText = await collectImportContext({
        document,
        anchor,
        config,
        privateFileGlobs: config.privateFileGlobs
      });
    }
  }

  const diagnostics = vscode.languages.getDiagnostics(document.uri).slice(0, 10);
  if (diagnostics.length) {
    snapshot.diagnosticsText = diagnostics.map(formatDiagnostic).join('\n');
  }

  return snapshot;
}

function buildActiveEditorCacheKey(editor, config) {
  const selection = editor.selection;
  return [
    editor.document.uri.toString(),
    editor.document.version,
    `${selection.start.line}:${selection.start.character}-${selection.end.line}:${selection.end.character}`,
    config.maxFileContextChars,
    config.surroundingContextLines,
    config.compressActiveFileContext,
    config.maxFileOutlineSymbols,
    config.maxActiveSymbolBodyChars,
    config.symbolSignatureLines,
    config.maxSymbolSignatureChars,
    config.includeReferenceContext,
    config.maxReferenceCallSites,
    config.referenceContextLines,
    config.includeImportContext,
    config.importContextLines,
    config.privateFileGlobs.join('|')
  ].join('::');
}

function normalizeContextCacheConfig(config = {}) {
  return {
    includeWorkspaceContext: Boolean(config.includeWorkspaceContext),
    includeGitStatus: Boolean(config.includeGitStatus),
    maxFileContextChars: Math.min(4000, Math.max(1000, Number(config.maxFileContextChars) || 2000)),
    surroundingContextLines: Math.min(5, Math.max(0, Number(config.surroundingContextLines) || 0)),
    compressActiveFileContext: config.compressActiveFileContext !== false,
    maxFileOutlineSymbols: Math.min(15, Math.max(0, Number(config.maxFileOutlineSymbols) || 10)),
    maxActiveSymbolBodyChars: Math.min(2000, Math.max(200, Number(config.maxActiveSymbolBodyChars) || 1500)),
    symbolSignatureLines: Math.max(1, Number(config.symbolSignatureLines) || 2),
    maxSymbolSignatureChars: Math.max(40, Number(config.maxSymbolSignatureChars) || 180),
    includeReferenceContext: config.includeReferenceContext !== false,
    maxReferenceCallSites: Math.min(3, Math.max(0, Number(config.maxReferenceCallSites) || 2)),
    referenceContextLines: Math.min(5, Math.max(1, Number(config.referenceContextLines) || 2)),
    includeImportContext: config.includeImportContext !== false,
    importContextLines: Math.min(20, Math.max(4, Number(config.importContextLines) || 10)),
    workspaceIndexCacheMs: Math.max(1000, Number(config.workspaceIndexCacheMs) || 60000),
    gitContextCacheMs: Math.max(1000, Number(config.gitContextCacheMs) || 5000),
    privateFileGlobs: normalizePrivateGlobs(config.privateFileGlobs)
  };
}

async function buildCompressedActiveFileContext(document, position, config) {
  if (!config.compressActiveFileContext) {
    return null;
  }

  const rawSymbols = await resolveDocumentSymbols(document.uri);
  if (!rawSymbols.length) {
    return null;
  }

  const flattenedSymbols = flattenDocumentSymbols(rawSymbols);
  if (!flattenedSymbols.length) {
    return null;
  }

  const outlineSymbols = flattenedSymbols
    .filter((entry) => OUTLINE_SYMBOL_KINDS.has(entry.symbol.kind))
    .filter((entry) => entry.depth <= 1)
    .slice(0, config.maxFileOutlineSymbols);

  const outlineLines = outlineSymbols
    .map((entry) => formatOutlineEntry(document, entry, config))
    .filter(Boolean);

  const containingEntry = findContainingSymbolEntry(flattenedSymbols, position);
  const sections = [];

  if (outlineLines.length) {
    sections.push(`File outline:\n${outlineLines.join('\n')}`);
  }

  if (containingEntry) {
    const symbolBody = extractSymbolBody(document, containingEntry.symbol, config.maxActiveSymbolBodyChars);
    if (symbolBody) {
      sections.push([
        `Current symbol: ${containingEntry.symbol.name} (${symbolKindLabel(containingEntry.symbol.kind)})`,
        symbolBody
      ].join('\n'));
    }
  }

  if (!sections.length) {
    return null;
  }

  const breadcrumbPath = containingEntry
    ? buildBreadcrumbPath(flattenedSymbols, containingEntry, document.uri)
    : '';

  return {
    label: containingEntry ? 'Compressed file context' : 'File outline',
    text: sections.join('\n\n'),
    outlineText: outlineLines.join('\n'),
    breadcrumbPath,
    currentSymbolRange: containingEntry?.symbol?.range || null,
    anchorPosition: containingEntry?.symbol?.selectionRange?.start || containingEntry?.symbol?.range?.start || null,
    anchorLabel: containingEntry?.symbol?.name || ''
  };
}

function flattenDocumentSymbols(symbols, depth = 0, output = []) {
  for (const symbol of symbols || []) {
    if (!symbol?.range || !symbol?.name) {
      continue;
    }

    output.push({ symbol, depth });
    if (Array.isArray(symbol.children) && symbol.children.length) {
      flattenDocumentSymbols(symbol.children, depth + 1, output);
    }
  }

  return output;
}

function findContainingSymbolEntry(entries, position) {
  return entries
    .filter((entry) => entry.symbol.range.contains(position))
    .sort((left, right) => rangeSize(left.symbol.range) - rangeSize(right.symbol.range))[0] || null;
}

function pickContextAnchor(document, selection, compressedContext) {
  const candidate = buildSymbolCandidates(document, selection, 1)[0];
  if (candidate) {
    return {
      position: candidate.position,
      label: candidate.word
    };
  }

  if (compressedContext?.anchorPosition) {
    return {
      position: compressedContext.anchorPosition,
      label: compressedContext.anchorLabel || document.getText(document.getWordRangeAtPosition(compressedContext.anchorPosition) || new vscode.Range(compressedContext.anchorPosition, compressedContext.anchorPosition))
    };
  }

  return null;
}

async function collectReferenceCallSites({ document, anchor, config, privateFileGlobs, currentSymbolRange }) {
  if (!anchor?.position || config.maxReferenceCallSites <= 0) {
    return {
      text: '',
      preview: ''
    };
  }

  const references = await resolveReferences(document.uri, anchor.position);
  if (!references.length) {
    return {
      text: '',
      preview: ''
    };
  }

  const snippets = [];
  const seen = new Set();
  const activeUri = document.uri.toString();

  for (const reference of references) {
    const normalized = normalizeLocation(reference, anchor.label);
    if (!normalized || !['file', 'untitled'].includes(normalized.uri.scheme)) {
      continue;
    }

    const key = `${normalized.uri.toString()}#${normalized.range.start.line}:${normalized.range.start.character}`;
    if (seen.has(key)) {
      continue;
    }

    if (normalized.uri.toString() === activeUri && currentSymbolRange?.contains(normalized.range.start)) {
      continue;
    }

    const relativePath = vscode.workspace.asRelativePath(normalized.uri, false) || normalized.uri.fsPath || normalized.uri.path;
    if (matchesAnyGlob(relativePath, privateFileGlobs)) {
      continue;
    }

    let targetDocument;
    try {
      targetDocument = await vscode.workspace.openTextDocument(normalized.uri);
    } catch {
      continue;
    }

    const startLine = Math.max(0, normalized.range.start.line - config.referenceContextLines);
    const endLine = Math.min(targetDocument.lineCount - 1, normalized.range.end.line + config.referenceContextLines);
    const excerptRange = new vscode.Range(startLine, 0, endLine, targetDocument.lineAt(endLine).text.length);
    const excerpt = targetDocument.getText(excerptRange).trim();
    if (!excerpt) {
      continue;
    }

    seen.add(key);
    snippets.push([
      `Call-site: ${relativePath}:${normalized.range.start.line + 1}`,
      truncate(excerpt, 600)
    ].join('\n'));

    if (snippets.length >= config.maxReferenceCallSites) {
      break;
    }
  }

  if (!snippets.length) {
    return {
      text: '',
      preview: ''
    };
  }

  return {
    text: `Incoming references for ${anchor.label || 'symbol'}:\n${snippets.join('\n\n')}`,
    preview: `${snippets.length} call-site${snippets.length === 1 ? '' : 's'}`
  };
}

async function collectImportContext({ document, anchor, config, privateFileGlobs }) {
  if (!anchor?.position) {
    return '';
  }

  const definitions = await resolveDefinitions(document.uri, anchor.position);
  if (!definitions.length) {
    return '';
  }

  for (const definition of definitions) {
    const normalized = normalizeLocation(definition, anchor.label);
    if (!normalized || !['file', 'untitled'].includes(normalized.uri.scheme)) {
      continue;
    }

    if (normalized.uri.toString() === document.uri.toString()) {
      continue;
    }

    const relativePath = vscode.workspace.asRelativePath(normalized.uri, false) || normalized.uri.fsPath || normalized.uri.path;
    if (matchesAnyGlob(relativePath, privateFileGlobs)) {
      continue;
    }

    let targetDocument;
    try {
      targetDocument = await vscode.workspace.openTextDocument(normalized.uri);
    } catch {
      continue;
    }

    const endLine = Math.min(targetDocument.lineCount - 1, Math.max(0, config.importContextLines - 1));
    const excerptRange = new vscode.Range(0, 0, endLine, targetDocument.lineAt(endLine).text.length);
    const excerpt = targetDocument.getText(excerptRange).trim();
    if (!excerpt) {
      continue;
    }

    return [
      `Imported module context for ${anchor.label || 'symbol'}:`,
      `File: ${relativePath}`,
      truncate(excerpt, 1600)
    ].join('\n');
  }

  return '';
}

function buildBreadcrumbPath(flattenedSymbols, containingEntry, uri) {
  const relativePath = vscode.workspace.asRelativePath(uri, false) || uri.fsPath || uri.path;
  if (!containingEntry) {
    return relativePath;
  }

  const chain = [];
  let currentRange = containingEntry.symbol.range;
  let currentDepth = containingEntry.depth;
  chain.unshift(`${symbolKindLabel(containingEntry.symbol.kind)} ${containingEntry.symbol.name}`);

  while (currentDepth > 0) {
    const parent = flattenedSymbols
      .filter((entry) => entry.depth === currentDepth - 1)
      .find((entry) => entry.symbol.range.contains(currentRange.start) && entry.symbol.range.contains(currentRange.end));

    if (!parent) {
      break;
    }

    chain.unshift(`${symbolKindLabel(parent.symbol.kind)} ${parent.symbol.name}`);
    currentRange = parent.symbol.range;
    currentDepth = parent.depth;
  }

  return [relativePath, ...chain].join(' > ');
}

function formatOutlineEntry(document, entry, config) {
  const signature = extractSymbolSignature(document, entry.symbol, config);
  if (!signature) {
    return '';
  }

  const indent = '  '.repeat(Math.min(entry.depth, 2));
  return `${indent}- ${signature} [${symbolKindLabel(entry.symbol.kind)}:${entry.symbol.range.start.line + 1}]`;
}

function extractSymbolSignature(document, symbol, config) {
  const endLine = Math.min(
    document.lineCount - 1,
    symbol.selectionRange?.end.line ?? symbol.range.start.line + (config.symbolSignatureLines - 1),
    symbol.range.start.line + (config.symbolSignatureLines - 1)
  );
  const endCharacter = endLine === symbol.range.start.line
    ? document.lineAt(endLine).text.length
    : document.lineAt(endLine).text.length;
  const range = new vscode.Range(symbol.range.start.line, 0, endLine, endCharacter);
  const raw = document.getText(range);
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return symbol.name;
  }

  if (normalized.length <= config.maxSymbolSignatureChars) {
    return normalized;
  }

  return `${normalized.slice(0, config.maxSymbolSignatureChars - 3).trim()}...`;
}

function extractSymbolBody(document, symbol, maxChars) {
  const body = document.getText(symbol.range).trim();
  if (!body) {
    return '';
  }

  return truncate(body, maxChars);
}

function symbolKindLabel(kind) {
  return SYMBOL_KIND_LABELS.get(kind) || 'symbol';
}

function rangeSize(range) {
  const lineSpan = Math.max(0, range.end.line - range.start.line);
  return (lineSpan * 1000) + Math.max(0, range.end.character - range.start.character);
}

function normalizeTerminalFailureContext(terminalFailure, config) {
  if (!config.includeTerminalFailureContext || !terminalFailure?.output) {
    return {
      section: '',
      preview: ''
    };
  }

  const lines = String(terminalFailure.output)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean);
  const tail = lines.slice(-Math.max(1, config.terminalContextMaxLines));
  if (!tail.length) {
    return {
      section: '',
      preview: ''
    };
  }

  return {
    section: [
      'Recent terminal failure:',
      terminalFailure.command ? `Command: ${terminalFailure.command}` : '',
      terminalFailure.cwd ? `Working directory: ${terminalFailure.cwd}` : '',
      typeof terminalFailure.exitCode === 'number' ? `Exit code: ${terminalFailure.exitCode}` : '',
      '',
      tail.join('\n')
    ].filter(Boolean).join('\n'),
    preview: 'terminal failure'
  };
}

function buildPromptContextCacheKey({ config, editor, editorSnapshot, privateFileGlobs, terminalFailure, visibleEditors }) {
  return [
    editorSnapshot?.cacheKey || (editor ? buildActiveEditorCacheKey(editor, normalizeContextCacheConfig(config)) : 'no-editor'),
    Number(config.contextBudgetTokens) || 0,
    Boolean(config.includeWorkspaceContext),
    Boolean(config.includeGitStatus),
    Boolean(config.includeTerminalFailureContext),
    hashValue(terminalFailure.section),
    visibleEditors.join('|'),
    privateFileGlobs.join('|')
  ].join('::');
}

function hashValue(value) {
  const normalized = String(value || '');
  let hash = 2166136261;

  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(36);
}

function getDocumentExcerpt(document, maxChars) {
  const lastLine = Math.max(0, document.lineCount - 1);
  const endPosition = new vscode.Position(lastLine, document.lineAt(lastLine).text.length);
  const documentLength = document.offsetAt(endPosition);
  const safeLength = Math.max(1, Number(maxChars) || 0);
  const excerptEnd = document.positionAt(Math.min(documentLength, safeLength));
  const excerpt = document.getText(new vscode.Range(new vscode.Position(0, 0), excerptEnd));

  if (documentLength <= safeLength) {
    return excerpt;
  }

  return `${excerpt}\n\n[truncated]`;
}

module.exports = {
  buildContextPreview,
  collectPromptContext,
  primePromptContextCaches
};
