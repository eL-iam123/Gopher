const path = require('path');
const vscode = require('vscode');
const { truncateToTokenBudget } = require('./shared');

const PERSONALIZATION_FILENAMES = ['gopher.md', 'GOPHER.md', '.gopher.md'];
const PERSONALIZATION_CACHE_TTL_MS = 2000;
const PERSONALIZATION_TOKEN_BUDGET = 320;

const CACHE = {
  key: '',
  loadedAt: 0,
  value: null
};

async function loadWorkspacePersonalization() {
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  if (!workspaceFolders.length) {
    return null;
  }

  const cacheKey = workspaceFolders.map((folder) => folder.uri.toString()).join('|');
  if (CACHE.key === cacheKey && Date.now() - CACHE.loadedAt < PERSONALIZATION_CACHE_TTL_MS) {
    return CACHE.value;
  }

  const entries = [];

  for (const folder of workspaceFolders) {
    for (const filename of PERSONALIZATION_FILENAMES) {
      const fileUri = vscode.Uri.joinPath(folder.uri, filename);

      try {
        const bytes = await vscode.workspace.fs.readFile(fileUri);
        const content = Buffer.from(bytes).toString('utf8').trim();
        if (!content) {
          break;
        }

        entries.push({
          workspaceName: folder.name,
          source: workspaceFolders.length > 1 ? `${folder.name}/${filename}` : filename,
          content: truncateToTokenBudget(content, PERSONALIZATION_TOKEN_BUDGET, {
            preserveStart: true
          }).trim()
        });
        break;
      } catch (error) {
        if (isMissingPersonalizationFileError(error)) {
          continue;
        }

        break;
      }
    }
  }

  CACHE.key = cacheKey;
  CACHE.loadedAt = Date.now();
  CACHE.value = buildPersonalizationResult(entries, workspaceFolders.length > 1);
  return CACHE.value;
}

function invalidatePersonalizationCache() {
  CACHE.key = '';
  CACHE.loadedAt = 0;
  CACHE.value = null;
}

function isPersonalizationDocument(document) {
  if (!document?.uri) {
    return false;
  }

  const name = path.basename(document.uri.fsPath || document.uri.path || '').toLowerCase();
  return PERSONALIZATION_FILENAMES.map((entry) => entry.toLowerCase()).includes(name);
}

function buildPersonalizationResult(entries, includeWorkspaceLabels) {
  if (!entries.length) {
    return null;
  }

  const content = entries
    .map((entry) => includeWorkspaceLabels
      ? `Workspace: ${entry.workspaceName}\n${entry.content}`
      : entry.content)
    .join('\n\n');

  return {
    content,
    sources: entries.map((entry) => entry.source)
  };
}

function isMissingPersonalizationFileError(error) {
  const code = String(error?.code || error?.name || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  return code.includes('filenotfound')
    || code.includes('entrynotfound')
    || message.includes('file not found')
    || message.includes('entry not found');
}

module.exports = {
  invalidatePersonalizationCache,
  isPersonalizationDocument,
  loadWorkspacePersonalization
};
