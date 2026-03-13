const path = require('path');
const vscode = require('vscode');
const { matchesAnyGlob } = require('./shared');

const WORKSPACE_FILE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rs,java,cs,cpp,c,h,html,css,scss,md,json,yml,yaml,toml,xml,sh}';
const WORKSPACE_EXCLUDE_GLOB = '**/{node_modules,.git,dist,out,build,coverage,.next,.turbo,target,.gopher}/**';
const DEFAULT_INDEX_LIMIT = 120;
const DEFAULT_CONCURRENCY = 6;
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
const INDEXABLE_SYMBOL_KINDS = new Set([
  vscode.SymbolKind.Module,
  vscode.SymbolKind.Namespace,
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Enum,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Variable,
  vscode.SymbolKind.Constant
]);

class ContextIndex {
  constructor(outputChannel) {
    this.outputChannel = outputChannel;
    this.atlases = new Map();
    this.pending = new Map();
  }

  invalidate(workspaceRoot) {
    if (workspaceRoot) {
      this.atlases.delete(workspaceRoot);
      this.pending.delete(workspaceRoot);
      return;
    }

    this.atlases.clear();
    this.pending.clear();
  }

  async prime(config, options = {}) {
    const workspaceFolder = getPrimaryWorkspaceFolder();
    if (!workspaceFolder) {
      return null;
    }

    const workspaceRoot = workspaceFolder.uri.fsPath;
    const cached = this.atlases.get(workspaceRoot);
    if (cached && !options.force) {
      return cached;
    }

    if (this.pending.has(workspaceRoot)) {
      return this.pending.get(workspaceRoot);
    }

    const task = this.buildAtlas(workspaceFolder, config)
      .then((atlas) => {
        this.atlases.set(workspaceRoot, atlas);
        return atlas;
      })
      .finally(() => {
        this.pending.delete(workspaceRoot);
      });

    this.pending.set(workspaceRoot, task);
    return task;
  }

  async refreshDocument(document, config) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!workspaceFolder || document.uri.scheme !== 'file') {
      return;
    }

    const workspaceRoot = workspaceFolder.uri.fsPath;
    const atlas = this.atlases.get(workspaceRoot);
    if (!atlas) {
      return;
    }

    const relativePath = vscode.workspace.asRelativePath(document.uri, false);
    if (!shouldIndexRelativePath(relativePath, normalizePrivateGlobs(config.privateFileGlobs))) {
      return;
    }

    const nextEntry = await buildAtlasEntry(document, workspaceFolder, config).catch((error) => {
      this.outputChannel?.appendLine?.(`[${new Date().toISOString()}] research-index: ${formatError(error)}`);
      return null;
    });
    if (!nextEntry) {
      return;
    }

    const nextFiles = atlas.files.filter((entry) => entry.path !== nextEntry.path);
    nextFiles.push(nextEntry);
    nextFiles.sort((left, right) => left.path.localeCompare(right.path));
    this.atlases.set(workspaceRoot, {
      ...atlas,
      generatedAt: new Date().toISOString(),
      files: nextFiles
    });
  }

  async getAtlas(config) {
    return this.prime(config);
  }

  async buildAtlas(workspaceFolder, config) {
    const workspaceRoot = workspaceFolder.uri.fsPath;
    const privateFileGlobs = normalizePrivateGlobs(config.privateFileGlobs);
    const indexLimit = Math.max(20, Math.min(400, Number(config.researchIndexMaxFiles) || DEFAULT_INDEX_LIMIT));
    const symbolLimit = Math.max(4, Math.min(20, Number(config.researchIndexMaxSymbolsPerFile) || 12));
    const signatureLines = Math.max(1, Math.min(4, Number(config.symbolSignatureLines) || 2));
    const signatureChars = Math.max(60, Math.min(240, Number(config.maxSymbolSignatureChars) || 180));
    const uris = await vscode.workspace.findFiles(WORKSPACE_FILE_GLOB, WORKSPACE_EXCLUDE_GLOB, indexLimit);
    const documents = uris
      .filter((uri) => uri.scheme === 'file')
      .filter((uri) => {
        const relativePath = vscode.workspace.asRelativePath(uri, false);
        return shouldIndexRelativePath(relativePath, privateFileGlobs);
      });

    const entries = await mapWithConcurrency(documents, DEFAULT_CONCURRENCY, async (uri) => {
      const document = await vscode.workspace.openTextDocument(uri);
      return buildAtlasEntry(document, workspaceFolder, {
        ...config,
        researchIndexMaxSymbolsPerFile: symbolLimit,
        symbolSignatureLines: signatureLines,
        maxSymbolSignatureChars: signatureChars,
        privateFileGlobs
      });
    });

    return {
      workspaceRoot,
      generatedAt: new Date().toISOString(),
      files: entries.filter(Boolean).sort((left, right) => left.path.localeCompare(right.path))
    };
  }
}

async function buildAtlasEntry(document, workspaceFolder, config) {
  const relativePath = vscode.workspace.asRelativePath(document.uri, false) || document.fileName;
  if (!relativePath) {
    return null;
  }

  const symbols = await resolveDocumentSymbols(document.uri);
  const flattenedSymbols = flattenDocumentSymbols(symbols)
    .filter((entry) => INDEXABLE_SYMBOL_KINDS.has(entry.symbol.kind))
    .slice(0, Math.max(4, Number(config.researchIndexMaxSymbolsPerFile) || 12));
  const topSymbols = flattenedSymbols
    .map((entry) => buildSymbolEntry(document, entry, config))
    .filter(Boolean);
  const text = document.getText();

  return {
    path: relativePath,
    languageId: document.languageId || 'plaintext',
    lineCount: document.lineCount,
    imports: extractImports(text),
    exports: extractExports(text),
    symbols: topSymbols,
    directory: path.posix.dirname(relativePath.replace(/\\/g, '/')),
    workspaceRoot: workspaceFolder.uri.fsPath
  };
}

function buildSymbolEntry(document, entry, config) {
  const symbol = entry.symbol;
  if (!symbol?.range || !symbol.name) {
    return null;
  }

  return {
    name: symbol.name,
    kind: symbolKindLabel(symbol.kind),
    signature: extractSymbolSignature(document, symbol.range, config),
    startLine: symbol.range.start.line + 1,
    endLine: symbol.range.end.line + 1,
    depth: entry.depth
  };
}

function extractImports(text) {
  const imports = new Set();
  const normalized = String(text || '');
  const importPatterns = [
    /^\s*import\s+(?:type\s+)?(?:.+?\s+from\s+)?['"]([^'"]+)['"]/gm,
    /^\s*export\s+.+?\s+from\s+['"]([^'"]+)['"]/gm,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/gm
  ];

  for (const pattern of importPatterns) {
    for (const match of normalized.matchAll(pattern)) {
      const specifier = String(match[1] || '').trim();
      if (specifier) {
        imports.add(specifier);
      }
    }
  }

  return [...imports].sort((left, right) => left.localeCompare(right));
}

function extractExports(text) {
  const exports = new Set();
  const normalized = String(text || '');
  const namedExportPattern = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:class|function|const|let|var|interface|type|enum)\s+([A-Za-z0-9_$]+)/gm;

  for (const match of normalized.matchAll(namedExportPattern)) {
    const symbolName = String(match[1] || '').trim();
    if (symbolName) {
      exports.add(symbolName);
    }
  }

  if (/\bmodule\.exports\b/.test(normalized)) {
    exports.add('module.exports');
  }

  return [...exports].sort((left, right) => left.localeCompare(right));
}

function extractSymbolSignature(document, range, config) {
  const signatureLines = Math.max(1, Number(config.symbolSignatureLines) || 2);
  const maxChars = Math.max(60, Number(config.maxSymbolSignatureChars) || 180);
  const endLine = Math.min(document.lineCount - 1, range.start.line + signatureLines - 1);
  const excerptRange = new vscode.Range(range.start.line, 0, endLine, document.lineAt(endLine).text.length);
  return document.getText(excerptRange)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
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

async function resolveDocumentSymbols(uri) {
  try {
    return await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri) || [];
  } catch {
    return [];
  }
}

async function mapWithConcurrency(items, concurrency, iterator) {
  const pending = new Set();
  const results = [];

  for (const item of items) {
    const task = Promise.resolve()
      .then(() => iterator(item))
      .then((value) => {
        results.push(value);
      });

    pending.add(task);
    task.finally(() => pending.delete(task));

    if (pending.size >= concurrency) {
      await Promise.race(pending);
    }
  }

  await Promise.all(pending);
  return results;
}

function normalizePrivateGlobs(privateFileGlobs) {
  if (!Array.isArray(privateFileGlobs)) {
    return [];
  }

  return privateFileGlobs.map((glob) => String(glob).trim()).filter(Boolean);
}

function shouldIndexRelativePath(relativePath, privateFileGlobs) {
  const normalized = String(relativePath || '').trim();
  if (!normalized) {
    return false;
  }

  if (normalized.startsWith('.gopher/')) {
    return false;
  }

  return !matchesAnyGlob(normalized, privateFileGlobs);
}

function getPrimaryWorkspaceFolder() {
  return vscode.workspace.workspaceFolders?.[0] || null;
}

function symbolKindLabel(kind) {
  return SYMBOL_KIND_LABELS.get(kind) || 'symbol';
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error || 'Unknown error');
}

module.exports = {
  ContextIndex
};
