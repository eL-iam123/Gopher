const fs = require('fs/promises');
const path = require('path');
const { truncateToTokenBudget } = require('./shared');

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'be',
  'bug',
  'build',
  'code',
  'create',
  'debug',
  'explain',
  'feature',
  'file',
  'files',
  'find',
  'fix',
  'for',
  'from',
  'generate',
  'how',
  'in',
  'into',
  'is',
  'it',
  'locate',
  'map',
  'me',
  'my',
  'of',
  'on',
  'or',
  'please',
  'research',
  'show',
  'tell',
  'that',
  'the',
  'this',
  'to',
  'understand',
  'where'
]);
const MAX_RECENT_PACKS = 12;

class ResearchManager {
  async createPack(options) {
    const workspaceRoot = String(options.workspaceRoot || '').trim();
    if (!workspaceRoot) {
      throw new Error('A workspace folder is required to create a research pack.');
    }

    const atlas = options.atlas;
    if (!atlas?.files?.length) {
      throw new Error('The workspace atlas is empty. Try again after indexing completes.');
    }

    const goal = normalizeGoal(options.goal);
    const goalTokens = tokenizeGoal(goal);
    const packId = buildPackId(goal);
    const selectedFiles = pickResearchFiles(atlas, goal, {
      activeFile: options.activeFile,
      maxFiles: options.maxFiles
    });
    if (!selectedFiles.length) {
      throw new Error('No relevant files were found for this research goal.');
    }

    const pack = {
      id: packId,
      goal,
      title: buildPackTitle(goal),
      createdAt: new Date().toISOString(),
      workspaceRoot,
      activeFile: String(options.activeFile || '').trim(),
      fileCount: selectedFiles.length,
      symbolCount: selectedFiles.reduce((sum, file) => sum + file.symbols.length, 0),
      files: selectedFiles.map((file) => summarizeAtlasFile(file, {
        activeFile: options.activeFile,
        goalTokens
      })),
      compactContext: '',
      preview: ''
    };

    pack.compactContext = buildResearchPromptContext(pack, options.contextTokens);
    pack.preview = summarizeResearchPack(pack);

    const researchDir = await ensureResearchDir(workspaceRoot);
    const markdownPath = path.join(researchDir, `${pack.id}.md`);
    const jsonPath = path.join(researchDir, `${pack.id}.json`);

    await Promise.all([
      fs.writeFile(markdownPath, buildResearchMarkdown(pack), 'utf8'),
      fs.writeFile(jsonPath, JSON.stringify(pack, null, 2), 'utf8')
    ]);

    return {
      ...buildPackSummary(pack),
      markdownPath,
      jsonPath
    };
  }

  async listPacks(workspaceRoot) {
    const researchDir = getResearchDir(workspaceRoot);
    let entries = [];

    try {
      entries = await fs.readdir(researchDir, {
        withFileTypes: true
      });
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return [];
      }

      throw error;
    }

    const packs = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }

      try {
        const raw = await fs.readFile(path.join(researchDir, entry.name), 'utf8');
        const pack = JSON.parse(raw);
        packs.push(buildPackSummary(pack));
      } catch {}
    }

    return packs
      .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')))
      .slice(0, MAX_RECENT_PACKS);
  }

  async loadPack(workspaceRoot, packId) {
    const normalizedPackId = String(packId || '').trim();
    if (!workspaceRoot || !normalizedPackId) {
      return null;
    }

    const jsonPath = path.join(getResearchDir(workspaceRoot), `${normalizedPackId}.json`);
    try {
      const raw = await fs.readFile(jsonPath, 'utf8');
      const pack = JSON.parse(raw);
      return {
        ...pack,
        markdownPath: path.join(getResearchDir(workspaceRoot), `${normalizedPackId}.md`),
        jsonPath
      };
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return null;
      }

      throw error;
    }
  }
}

function pickResearchFiles(atlas, goal, options = {}) {
  const tokens = tokenizeGoal(goal);
  const activeFile = normalizePath(options.activeFile);
  const maxFiles = Math.max(3, Math.min(16, Number(options.maxFiles) || 8));
  const files = Array.isArray(atlas?.files) ? atlas.files : [];
  const scored = files
    .map((file) => ({
      ...file,
      score: scoreAtlasFile(file, tokens, activeFile)
    }))
    .filter((file) => file.score > 0)
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
  const selected = [];
  const seen = new Set();

  for (const file of scored) {
    if (seen.has(file.path)) {
      continue;
    }

    seen.add(file.path);
    selected.push(file);
    if (selected.length >= Math.min(maxFiles, Math.max(4, Math.ceil(maxFiles * 0.7)))) {
      break;
    }
  }

  const atlasByPath = new Map(files.map((file) => [normalizePath(file.path), file]));
  for (const file of [...selected]) {
    if (selected.length >= maxFiles) {
      break;
    }

    for (const specifier of file.imports || []) {
      const dependency = resolveAtlasImport(file.path, specifier, atlasByPath);
      if (!dependency || seen.has(dependency.path)) {
        continue;
      }

      seen.add(dependency.path);
      selected.push({
        ...dependency,
        score: Math.max(1, file.score - 6)
      });
      if (selected.length >= maxFiles) {
        break;
      }
    }
  }

  if (!selected.length && files.length) {
    return files.slice(0, maxFiles).map((file) => ({ ...file, score: 1 }));
  }

  return selected
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, maxFiles);
}

function buildResearchPromptContext(pack, maxTokens = 420) {
  const sections = [
    `Pinned research pack: ${pack.title}`,
    `Goal: ${pack.goal}`,
    pack.activeFile ? `Active file when created: ${pack.activeFile}` : ''
  ].filter(Boolean);
  const fileLines = [];

  for (const file of pack.files || []) {
    const symbolLabels = (file.symbols || [])
      .slice(0, 4)
      .map((symbol) => `${symbol.kind} ${symbol.name}`)
      .join(', ');
    const exportLabels = (file.exports || []).slice(0, 4).join(', ');
    const importLabels = (file.imports || []).slice(0, 4).join(', ');

    fileLines.push(`- ${file.path}`);
    if (file.reason) {
      fileLines.push(`  Why: ${file.reason}`);
    }
    if (symbolLabels) {
      fileLines.push(`  Symbols: ${symbolLabels}`);
    }
    if (exportLabels) {
      fileLines.push(`  Exports: ${exportLabels}`);
    }
    if (importLabels) {
      fileLines.push(`  Imports: ${importLabels}`);
    }
  }

  sections.push('Key files:\n' + fileLines.join('\n'));

  return truncateToTokenBudget(sections.join('\n\n'), Math.max(120, Number(maxTokens) || 420), {
    preserveStart: true
  }).trim();
}

function buildResearchMarkdown(pack) {
  const sections = [
    `# ${pack.title}`,
    '',
    `Goal: ${pack.goal}`,
    `Created: ${pack.createdAt}`,
    pack.activeFile ? `Active file: ${pack.activeFile}` : '',
    `Coverage: ${pack.fileCount} files, ${pack.symbolCount} indexed symbols`,
    '',
    'Use this pack as a map of the relevant workspace area. It is intentionally summary-heavy so Gopher can inject it into prompts without sending whole files.',
    '',
    '## Key Files',
    ''
  ];

  for (const file of pack.files || []) {
    sections.push(`### ${file.path}`);
    if (file.reason) {
      sections.push(`Why it matters: ${file.reason}`);
    }
    if (file.exports?.length) {
      sections.push(`Exports: ${file.exports.join(', ')}`);
    }
    if (file.imports?.length) {
      sections.push(`Imports: ${file.imports.slice(0, 8).join(', ')}`);
    }
    if (file.symbols?.length) {
      sections.push('Symbols:');
      for (const symbol of file.symbols.slice(0, 8)) {
        sections.push(`- ${symbol.kind} ${symbol.name} (${symbol.startLine}-${symbol.endLine})${symbol.signature ? ` — ${symbol.signature}` : ''}`);
      }
    }
    sections.push('');
  }

  sections.push('## Compact Prompt Context');
  sections.push('');
  sections.push('```text');
  sections.push(pack.compactContext);
  sections.push('```');
  sections.push('');

  return sections.filter(Boolean).join('\n');
}

function summarizeAtlasFile(file, context = {}) {
  return {
    path: file.path,
    reason: buildReason(file, context),
    score: file.score,
    languageId: file.languageId,
    imports: Array.isArray(file.imports) ? file.imports.slice(0, 8) : [],
    exports: Array.isArray(file.exports) ? file.exports.slice(0, 8) : [],
    symbols: Array.isArray(file.symbols) ? file.symbols.slice(0, 8) : []
  };
}

function buildReason(file, context = {}) {
  const reasons = [];
  if (normalizePath(file.path) && normalizePath(file.path) === normalizePath(context.activeFile)) {
    reasons.push('was the active file');
  }

  const matchingTokens = (context.goalTokens || []).filter((token) => normalizePath(file.path).includes(token));
  if (matchingTokens.length) {
    reasons.push(`matches ${matchingTokens.slice(0, 3).join(', ')}`);
  }

  const symbolNames = (file.symbols || []).slice(0, 3).map((symbol) => symbol.name).filter(Boolean);
  if (symbolNames.length) {
    reasons.push(`contains ${symbolNames.join(', ')}`);
  }

  if (file.imports?.length) {
    reasons.push(`depends on ${file.imports.slice(0, 2).join(', ')}`);
  }

  return reasons.join('; ') || 'matched the research goal';
}

function summarizeResearchPack(pack) {
  return `${pack.fileCount} files • ${pack.symbolCount} symbols • ${pack.goal}`;
}

function buildPackSummary(pack) {
  return {
    id: String(pack.id || ''),
    title: String(pack.title || buildPackTitle(pack.goal)),
    goal: String(pack.goal || ''),
    preview: String(pack.preview || summarizeResearchPack(pack)),
    createdAt: String(pack.createdAt || ''),
    fileCount: Number(pack.fileCount) || 0,
    symbolCount: Number(pack.symbolCount) || 0
  };
}

function scoreAtlasFile(file, tokens, activeFile) {
  const normalizedPath = normalizePath(file.path);
  let score = 0;

  if (normalizedPath && activeFile && normalizedPath === activeFile) {
    score += 40;
  }

  if (activeFile && normalizedPath && normalizedPath.startsWith(path.posix.dirname(activeFile))) {
    score += 6;
  }

  for (const token of tokens) {
    if (normalizedPath.includes(token)) {
      score += 16;
    }

    if ((file.imports || []).some((specifier) => String(specifier).toLowerCase().includes(token))) {
      score += 8;
    }

    if ((file.exports || []).some((symbolName) => String(symbolName).toLowerCase().includes(token))) {
      score += 10;
    }

    if ((file.symbols || []).some((symbol) => String(symbol.name || '').toLowerCase().includes(token))) {
      score += 12;
    }

    if ((file.symbols || []).some((symbol) => String(symbol.signature || '').toLowerCase().includes(token))) {
      score += 6;
    }
  }

  if (!tokens.length) {
    score += normalizedPath ? 1 : 0;
  }

  return score;
}

function resolveAtlasImport(fromFilePath, specifier, atlasByPath) {
  const normalizedSpecifier = String(specifier || '').trim();
  if (!normalizedSpecifier.startsWith('.')) {
    return null;
  }

  const baseDir = path.posix.dirname(normalizePath(fromFilePath));
  const candidate = normalizePath(path.posix.join(baseDir, normalizedSpecifier));
  const direct = atlasByPath.get(candidate);
  if (direct) {
    return direct;
  }

  for (const extension of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.json']) {
    const withExtension = atlasByPath.get(candidate + extension);
    if (withExtension) {
      return withExtension;
    }
  }

  for (const suffix of ['/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs']) {
    const indexFile = atlasByPath.get(candidate + suffix);
    if (indexFile) {
      return indexFile;
    }
  }

  return null;
}

function tokenizeGoal(goal) {
  return [...new Set(
    String(goal || '')
      .toLowerCase()
      .match(/[a-z0-9_./-]{2,}/g)
      ?.map((token) => token.replace(/^[./-]+|[./-]+$/g, ''))
      .filter(Boolean)
      .filter((token) => !STOP_WORDS.has(token)) || []
  )];
}

function normalizeGoal(goal) {
  return String(goal || '').trim() || 'Workspace research';
}

function buildPackTitle(goal) {
  return `Research: ${normalizeGoal(goal)}`;
}

function buildPackId(goal) {
  const slug = slugifyResearchGoal(goal) || 'research-pack';
  return `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${slug}`;
}

function slugifyResearchGoal(goal) {
  return String(goal || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function getResearchDir(workspaceRoot) {
  return path.join(String(workspaceRoot || ''), '.gopher', 'research');
}

async function ensureResearchDir(workspaceRoot) {
  const researchDir = getResearchDir(workspaceRoot);
  await fs.mkdir(researchDir, {
    recursive: true
  });
  return researchDir;
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/');
}

module.exports = {
  ResearchManager,
  buildResearchPromptContext,
  pickResearchFiles,
  slugifyResearchGoal,
  summarizeResearchPack
};
