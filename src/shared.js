const path = require('path');

const STABLE_RESPONSE_INSTRUCTION = [
  'Respond with concrete code when changes are needed.',
  'Prefer fenced code blocks for code snippets.',
  'If the user asks for a file or script, return the file contents directly instead of a list of terminal commands.',
  'If the user asks for a project scaffold, prefer file-by-file code blocks with explicit file paths such as "File: src/app.py" before each fenced block.',
  'Only return terminal commands when the user explicitly asks for commands to run in a shell.',
  'Use mkdir only for directories, never for files such as requirements.txt, README.md, Dockerfile, or source files.'
].join(' ');
const RUNNABLE_COMMAND_LANGUAGES = new Set([
  'bash',
  'cmd',
  'console',
  'dos',
  'powershell',
  'ps1',
  'pwsh',
  'shell',
  'shellscript',
  'sh',
  'zsh'
]);

function buildSystemPrompt(systemPrompt, personalizationContent = '') {
  const sections = [String(systemPrompt || '').trim()];
  const personalization = String(personalizationContent || '').trim();

  if (personalization) {
    sections.push(`Workspace personalization (follow unless the user explicitly overrides it):\n${personalization}`);
  }

  sections.push(STABLE_RESPONSE_INSTRUCTION);
  return sections.join('\n\n');
}

function buildPrompt(prompt, context) {
  const normalizedContext = String(context || '').trim();
  const normalizedPrompt = String(prompt || '').trim();
  const sections = [];

  if (normalizedContext) {
    sections.push(
      'Editor context:',
      normalizedContext,
      ''
    );
  }

  sections.push(
    'User request:',
    normalizedPrompt
  );

  return sections.join('\n');
}

function ensureSystemMessageFirst(messages) {
  if (!Array.isArray(messages) || messages.length <= 1) {
    return Array.isArray(messages) ? [...messages] : [];
  }

  const systemMessages = [];
  const otherMessages = [];

  for (const message of messages) {
    if (message?.role === 'system') {
      systemMessages.push(message);
    } else {
      otherMessages.push(message);
    }
  }

  return [...systemMessages, ...otherMessages];
}

function buildInlinePrompt({ prefix, suffix }) {
  return [
    '<fim_prefix>',
    prefix || '',
    '<fim_suffix>',
    suffix || '',
    '<fim_middle>'
  ].join('');
}

function extractPreferredSnippet(value) {
  const preferredCodeBlock = extractPreferredCodeBlock(value);
  if (!preferredCodeBlock) {
    return value;
  }

  return preferredCodeBlock.content;
}

function extractCodeBlocks(value) {
  return [...String(value || '').matchAll(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g)]
    .map((match) => ({
      language: String(match[1] || '').trim().toLowerCase(),
      content: String(match[2] || '').trim()
    }))
    .filter((block) => block.content);
}

function extractPreferredCodeBlock(value) {
  const codeBlocks = extractCodeBlocks(value);
  if (!codeBlocks.length) {
    return null;
  }

  return codeBlocks
    .slice()
    .sort((left, right) => right.content.length - left.content.length)[0];
}

function inferCodeBlockLanguage(value) {
  const normalized = String(value || '');
  const matches = [...normalized.matchAll(/```([a-zA-Z0-9_-]*)/g)];
  if (!matches.length) {
    return '';
  }

  return String(matches[matches.length - 1][1] || '').trim().toLowerCase();
}

function stripCodeFences(value) {
  const normalized = String(value || '').trim();
  const fencedMatch = normalized.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)```$/);
  return fencedMatch ? fencedMatch[1].trim() : normalized;
}

function cleanInlineCompletionText(value) {
  let normalized = String(value || '').replace(/\r/g, '');

  normalized = normalized.replace(/<think>[\s\S]*?<\/think>/gi, '');
  normalized = normalized.replace(/<think>[\s\S]*$/i, '');
  normalized = normalized.replace(/<fim_prefix>|<fim_suffix>|<fim_middle>|<\|fim_prefix\|>|<\|fim_suffix\|>|<\|fim_middle\|>/gi, '');

  const fencedBlocks = [...normalized.matchAll(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g)];
  if (fencedBlocks.length) {
    normalized = fencedBlocks[0][1];
  }

  normalized = normalized.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '');
  normalized = normalized.replace(/```$/, '');

  return normalized.replace(/\s+$/, '');
}

function looksLikeIncompleteCodeResponse(value, languageHint = '') {
  const normalized = String(value || '').replace(/\r/g, '').trimEnd();
  if (!normalized) {
    return false;
  }

  const normalizedLanguage = String(languageHint || inferCodeBlockLanguage(normalized) || '').trim().toLowerCase();
  const fenceCount = (normalized.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) {
    return true;
  }

  const snippet = extractPreferredSnippet(normalized).trimEnd();
  if (!snippet) {
    return false;
  }

  const bracketBalance = computeBracketBalance(snippet);
  if (bracketBalance.braces > 0 || bracketBalance.parens > 0 || bracketBalance.brackets > 0) {
    return true;
  }

  const lastLine = snippet.split('\n').map((line) => line.trimEnd()).filter(Boolean).at(-1) || '';
  const tail = lastLine.trim();
  if (!tail) {
    return false;
  }

  if (/[([{]$/.test(tail) || /(?:=>|=|:|,|\.|\+|-|\*|\/|%|&&|\|\|)\s*$/.test(tail)) {
    return true;
  }

  if (/\b(?:return|const|let|var|export|import|from|extends|implements|throws|throw|await|yield|case|new)\s*$/i.test(tail)) {
    return true;
  }

  if (['python', 'py', 'yaml', 'yml'].includes(normalizedLanguage) && /:$/.test(tail)) {
    return true;
  }

  return false;
}

function trimCompletionPrefixOverlap(completion, prefix) {
  return trimEdgeOverlap({
    source: prefix,
    candidate: completion,
    sourceFromEnd: true,
    candidateFromStart: true
  });
}

function trimCompletionSuffixOverlap(completion, suffix) {
  return trimEdgeOverlap({
    source: suffix,
    candidate: completion,
    sourceFromEnd: false,
    candidateFromStart: false
  });
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

function estimateTokenCount(value, charsPerToken = 4) {
  const normalized = String(value || '');
  if (!normalized) {
    return 0;
  }

  return Math.ceil(normalized.length / Math.max(charsPerToken, 1));
}

function truncateToTokenBudget(value, maxTokens, options = {}) {
  const normalized = String(value || '');
  if (!normalized || maxTokens <= 0) {
    return '';
  }

  const preserveStart = options.preserveStart !== false;
  const maxChars = Math.max(0, maxTokens) * Math.max(options.charsPerToken || 4, 1);
  if (!maxChars || normalized.length <= maxChars) {
    return normalized;
  }

  if (maxChars <= 32) {
    return preserveStart
      ? normalized.slice(0, maxChars)
      : normalized.slice(-maxChars);
  }

  return preserveStart
    ? `${normalized.slice(0, maxChars - 15)}\n\n[truncated]`
    : `[truncated]\n\n${normalized.slice(-(maxChars - 15))}`;
}

function normalizeStopSequences(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }

  if (typeof value === 'string' && value.trim()) {
    return [value.trim()];
  }

  return [];
}

function isRunnableCommandLanguage(language) {
  const normalized = String(language || '').trim().toLowerCase();
  return RUNNABLE_COMMAND_LANGUAGES.has(normalized);
}

function sanitizeCommandText(value) {
  const normalized = stripCodeFences(value).replace(/\r/g, '');
  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[$#]\s+|PS>\s+|>\s+)/, ''))
    .filter((line, index, source) => line.trim() || source.some((entry) => entry.trim()));

  return lines.join('\n').trim();
}

function findShellScaffoldIssues(value) {
  const normalized = sanitizeCommandText(value);
  if (!normalized) {
    return [];
  }

  const issues = [];
  const lines = normalized.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const mkdirMatch = line.match(/^mkdir\b(?:\s+-[A-Za-z-]+\b\s*)+(.*)$/i) || line.match(/^mkdir\b\s+(.*)$/i);
    if (!mkdirMatch?.[1]) {
      continue;
    }

    const targets = mkdirMatch[1]
      .split(/\s+/)
      .map((entry) => normalizeShellTarget(entry))
      .filter(Boolean);

    const fileLikeTargets = targets.filter(looksLikeFilePath);
    if (!fileLikeTargets.length) {
      continue;
    }

    issues.push({
      type: 'mkdir-file-target',
      line,
      targets: fileLikeTargets
    });
  }

  return issues;
}

function findShellScriptIssues(value) {
  const normalized = sanitizeCommandText(value);
  if (!normalized) {
    return [];
  }

  const issues = [];
  if (/```/.test(normalized)) {
    issues.push({
      type: 'markdown-fence',
      line: '```'
    });
  }

  const knownDirectories = new Set(['.']);
  const knownFiles = new Set();
  let currentDirectory = '.';
  const lines = normalized.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line === 'EOF' || line === 'EOT') {
      continue;
    }

    if (looksLikeNarrativeShellLine(line)) {
      issues.push({
        type: 'narrative-line',
        line
      });
      continue;
    }

    const mkdirMatch = line.match(/^mkdir\b(?:\s+-[A-Za-z-]+\b\s*)*(.+)$/i);
    if (mkdirMatch?.[1]) {
      const targets = mkdirMatch[1]
        .split(/\s+/)
        .map((entry) => normalizeShellTarget(entry))
        .filter(Boolean);

      for (const target of targets) {
        if (!target || target.includes('$')) {
          continue;
        }

        for (const directory of expandShellDirectoryAncestors(resolveShellPath(currentDirectory, target))) {
          knownDirectories.add(directory);
        }
      }
    }

    const cdMatch = line.match(/^cd\b\s+(.+)$/i);
    if (cdMatch?.[1]) {
      const target = normalizeShellTarget(cdMatch[1]);
      if (target && !target.includes('$')) {
        currentDirectory = resolveShellPath(currentDirectory, target);
        knownDirectories.add(currentDirectory);
      } else {
        currentDirectory = '.';
      }
    }

    const touchMatch = line.match(/^touch\b\s+(.+)$/i);
    if (touchMatch?.[1]) {
      const targets = touchMatch[1]
        .split(/\s+/)
        .map((entry) => normalizeShellTarget(entry))
        .filter(Boolean);

      for (const target of targets) {
        recordShellFileTarget(issues, knownDirectories, knownFiles, currentDirectory, target, line);
      }
    }

    const redirectedTarget = extractRedirectedShellFileTarget(line);
    if (redirectedTarget) {
      recordShellFileTarget(issues, knownDirectories, knownFiles, currentDirectory, redirectedTarget, line);
    }

    const chmodMatch = line.match(/^chmod\b(?:\s+-[A-Za-z0-9+=,]+\b\s*)+(.+)$/i) || line.match(/^chmod\b\s+(.+)$/i);
    if (chmodMatch?.[1]) {
      const targets = chmodMatch[1]
        .split(/\s+/)
        .map((entry) => normalizeShellTarget(entry))
        .filter(Boolean);

      for (const target of targets) {
        const normalizedTarget = normalizeShellTarget(target);
        if (!normalizedTarget || normalizedTarget.includes('$')) {
          continue;
        }

        const absoluteTarget = resolveShellPath(currentDirectory, normalizedTarget);
        if (!knownFiles.has(absoluteTarget)) {
          issues.push({
            type: 'chmod-missing-file',
            line,
            target: normalizedTarget
          });
        }
      }
    }
  }

  return issues;
}

function languageToExtension(languageHint) {
  const normalized = String(languageHint || '').trim().toLowerCase();
  const extensions = {
    bash: 'sh',
    c: 'c',
    cpp: 'cpp',
    csharp: 'cs',
    css: 'css',
    dockerfile: 'Dockerfile',
    go: 'go',
    html: 'html',
    java: 'java',
    javascript: 'js',
    json: 'json',
    jsx: 'jsx',
    markdown: 'md',
    md: 'md',
    php: 'php',
    powershell: 'ps1',
    python: 'py',
    ruby: 'rb',
    rust: 'rs',
    shell: 'sh',
    sh: 'sh',
    sql: 'sql',
    text: 'txt',
    toml: 'toml',
    ts: 'ts',
    tsx: 'tsx',
    typescript: 'ts',
    yaml: 'yml',
    yml: 'yml'
  };

  return extensions[normalized] || '';
}

function deriveAssistantFileName(content, languageHint = '') {
  const extension = languageToExtension(languageHint) || 'txt';
  if (extension === 'Dockerfile') {
    return extension;
  }

  const inferredBaseName = inferAssistantFileBaseName(content, languageHint);
  return `${inferredBaseName || 'generated'}.${extension}`;
}

function escapeSnippetText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\$/g, '\\$')
    .replace(/\}/g, '\\}');
}

function stripAnsi(value) {
  return String(value || '').replace(
    // Covers CSI, OSC, and a few common single-byte ANSI escape variants.
    /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g,
    ''
  );
}

function trimTerminalOutput(value, maxLength = 12000) {
  const normalized = stripAnsi(value).replace(/\r/g, '').trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `[terminal output truncated]\n${normalized.slice(-maxLength)}`;
}

function detectTerminalFailure({ command, output, exitCode }) {
  const normalizedCommand = String(command || '').trim();
  const normalizedOutput = trimTerminalOutput(output, 12000);
  const looksLikeFailure = /(^|\b)(error|exception|traceback|failed|failure|panic:|npm err!|syntaxerror|referenceerror|typeerror|assertionerror)/im
    .test(normalizedOutput);
  const nonZeroExit = typeof exitCode === 'number' && exitCode !== 0;
  const isFailure = Boolean(normalizedOutput || normalizedCommand) && (looksLikeFailure || nonZeroExit);

  return {
    isFailure,
    command: normalizedCommand,
    output: normalizedOutput,
    exitCode: typeof exitCode === 'number' ? exitCode : undefined
  };
}

function buildTerminalDebugPrompt({ command, cwd, exitCode, output }) {
  return [
    'Debug this terminal failure.',
    command ? `Command: ${command}` : '',
    cwd ? `Working directory: ${cwd}` : '',
    typeof exitCode === 'number' ? `Exit code: ${exitCode}` : '',
    '',
    'Terminal output:',
    '```text',
    output || 'No terminal output captured.',
    '```',
    '',
    'Explain the root cause, identify the most relevant files or symbols, and propose the smallest concrete fix first.'
  ]
    .filter(Boolean)
    .join('\n');
}

function sanitizeModelList(payload) {
  const models = Array.isArray(payload?.models) ? payload.models : [];
  const names = models
    .map((model) => (typeof model === 'string' ? model : model?.name))
    .filter(Boolean);

  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

function matchesAnyGlob(targetPath, globs) {
  const normalizedPath = normalizePath(targetPath);
  return (globs || []).some((glob) => globToRegExp(glob).test(normalizedPath));
}

function globToRegExp(glob) {
  const normalizedGlob = normalizePath(glob);
  let pattern = '^';

  for (let index = 0; index < normalizedGlob.length; index += 1) {
    const character = normalizedGlob[index];

    if (character === '*') {
      if (normalizedGlob[index + 1] === '*') {
        if (normalizedGlob[index + 2] === '/') {
          pattern += '(?:.*\\/)?';
          index += 2;
        } else {
          pattern += '.*';
          index += 1;
        }
      } else {
        pattern += '[^/]*';
      }
      continue;
    }

    if (character === '?') {
      pattern += '.';
      continue;
    }

    pattern += escapeRegExp(character);
  }

  pattern += '$';
  return new RegExp(pattern, 'i');
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/');
}

function normalizeShellTarget(value) {
  return String(value || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/[;,.]+$/g, '')
    .trim();
}

function looksLikeFilePath(value) {
  const normalized = normalizePath(value);
  if (!normalized || normalized === '.' || normalized === '..') {
    return false;
  }

  if (/[$*?{}()[\]]/.test(normalized)) {
    return false;
  }

  const baseName = normalized.split('/').filter(Boolean).at(-1) || normalized;
  if (!baseName) {
    return false;
  }

  if (/^(?:readme(?:\.[A-Za-z0-9]+)?|license|dockerfile|makefile|requirements\.txt|package(?:-lock)?\.json|pyproject\.toml|setup\.(?:py|cfg)|cargo\.toml)$/i.test(baseName)) {
    return true;
  }

  return /\.[A-Za-z0-9]{1,8}$/i.test(baseName);
}

function looksLikeNarrativeShellLine(value) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return false;
  }

  if (/^(create|define|change|add|write|generate|make|install|set up|setup|move|return)\b/i.test(normalized)) {
    return true;
  }

  if (/^(this is|now |next |then )/i.test(normalized)) {
    return true;
  }

  if (/^[A-Z][A-Za-z0-9-]*(?:\s+[A-Za-z0-9./_-]+){2,}$/.test(normalized) && !looksLikeShellCommand(normalized)) {
    return true;
  }

  return false;
}

function looksLikeShellCommand(value) {
  return /^([A-Za-z_][A-Za-z0-9_]*=|if\b|then\b|else\b|fi\b|for\b|do\b|done\b|while\b|case\b|esac\b|\[\[?|\{\s*$|\}\s*$|mkdir\b|touch\b|echo\b|printf\b|cat\b|chmod\b|chown\b|cp\b|mv\b|rm\b|ln\b|find\b|grep\b|sed\b|awk\b|python\b|pip\b|npm\b|yarn\b|pnpm\b|git\b|docker\b|kubectl\b|helm\b|curl\b|wget\b|tar\b|zip\b|unzip\b|make\b|go\b|cargo\b|node\b|npx\b|sh\b|bash\b|zsh\b|pwsh\b|powershell\b|cd\b|pwd\b|ls\b|set\b|export\b|local\b|source\b|\.{1,2}\/)/i.test(value);
}

function resolveShellPath(currentDirectory, target) {
  const normalizedTarget = normalizePath(normalizeShellTarget(target));
  if (!normalizedTarget || normalizedTarget === '.') {
    return normalizePath(currentDirectory || '.');
  }

  if (normalizedTarget.startsWith('/')) {
    return path.posix.normalize(normalizedTarget);
  }

  return path.posix.normalize(path.posix.join(normalizePath(currentDirectory || '.'), normalizedTarget));
}

function extractRedirectedShellFileTarget(line) {
  const match = line.match(/(?:^|[^\d])>>?\s*([^\s]+)\s*(?:<<.*)?$/);
  return match?.[1] ? normalizeShellTarget(match[1]) : '';
}

function recordShellFileTarget(issues, knownDirectories, knownFiles, currentDirectory, target, line) {
  const normalizedTarget = normalizeShellTarget(target);
  if (!normalizedTarget || normalizedTarget.includes('$')) {
    return;
  }

  const absoluteTarget = resolveShellPath(currentDirectory, normalizedTarget);
  const parentDirectory = path.posix.dirname(absoluteTarget);
  if (parentDirectory && parentDirectory !== '.' && !knownDirectories.has(parentDirectory)) {
    issues.push({
      type: 'missing-parent-dir',
      line,
      target: normalizedTarget,
      parent: parentDirectory
    });
  }

  knownFiles.add(absoluteTarget);
}

function expandShellDirectoryAncestors(target) {
  const normalized = normalizePath(target);
  if (!normalized || normalized === '.') {
    return ['.'];
  }

  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length) {
    return ['.'];
  }

  const directories = ['.'];
  let current = normalized.startsWith('/') ? '' : '';
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : (normalized.startsWith('/') ? `/${segment}` : segment);
    directories.push(current);
  }

  return directories;
}

function escapeRegExp(value) {
  return value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

function trimEdgeOverlap({ source, candidate, sourceFromEnd, candidateFromStart }) {
  const normalizedSource = String(source || '');
  const normalizedCandidate = String(candidate || '');

  if (!normalizedSource || !normalizedCandidate) {
    return normalizedCandidate;
  }

  const sourceWindow = sourceFromEnd
    ? normalizedSource.slice(-160)
    : normalizedSource.slice(0, 160);
  const maxOverlap = Math.min(sourceWindow.length, normalizedCandidate.length, 160);

  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    const sourceSlice = sourceFromEnd
      ? sourceWindow.slice(-overlap)
      : sourceWindow.slice(0, overlap);
    const candidateSlice = candidateFromStart
      ? normalizedCandidate.slice(0, overlap)
      : normalizedCandidate.slice(-overlap);

    if (sourceSlice === candidateSlice) {
      return candidateFromStart
        ? normalizedCandidate.slice(overlap)
        : normalizedCandidate.slice(0, -overlap);
    }
  }

  return normalizedCandidate;
}

function computeBracketBalance(value) {
  const source = String(value || '');
  let braces = 0;
  let brackets = 0;
  let parens = 0;
  let quote = '';
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (inLineComment) {
      if (character === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (inBlockComment) {
      if (character === '*' && next === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    if (quote) {
      if (escape) {
        escape = false;
        continue;
      }

      if (character === '\\') {
        escape = true;
        continue;
      }

      if (character === quote) {
        quote = '';
      }
      continue;
    }

    if (character === '/' && next === '/') {
      inLineComment = true;
      index += 1;
      continue;
    }

    if (character === '/' && next === '*') {
      inBlockComment = true;
      index += 1;
      continue;
    }

    if (character === '"' || character === '\'' || character === '`') {
      quote = character;
      continue;
    }

    if (character === '{') {
      braces += 1;
    } else if (character === '}') {
      braces = Math.max(0, braces - 1);
    } else if (character === '[') {
      brackets += 1;
    } else if (character === ']') {
      brackets = Math.max(0, brackets - 1);
    } else if (character === '(') {
      parens += 1;
    } else if (character === ')') {
      parens = Math.max(0, parens - 1);
    }
  }

  return { braces, brackets, parens };
}

function inferAssistantFileBaseName(content, languageHint = '') {
  const normalizedContent = String(content || '').trim();
  const normalizedLanguage = String(languageHint || '').trim().toLowerCase();

  if (!normalizedContent) {
    return 'generated';
  }

  if (normalizedLanguage === 'markdown' || normalizedLanguage === 'md') {
    const heading = normalizedContent.match(/^#\s+(.+)$/m)?.[1];
    if (heading) {
      return sanitizeAssistantFileBaseName(heading);
    }
  }

  if (normalizedLanguage === 'html' && /<html[\s>]/i.test(normalizedContent)) {
    return 'index';
  }

  const identifierPatterns = [
    /^\s*export\s+default\s+class\s+([A-Za-z_$][\w$]*)/m,
    /^\s*export\s+class\s+([A-Za-z_$][\w$]*)/m,
    /^\s*class\s+([A-Za-z_$][\w$]*)/m,
    /^\s*export\s+default\s+function\s+([A-Za-z_$][\w$]*)/m,
    /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/m,
    /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/m,
    /^\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*=/m,
    /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/m,
    /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/m,
    /^\s*export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/m,
    /^\s*(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/m,
    /^\s*module\.exports\s*=\s*([A-Za-z_$][\w$]*)/m,
    /^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?$/m,
    /^\s*def\s+([A-Za-z_][\w]*)\s*\(/m,
    /^\s*class\s+([A-Za-z_][\w]*)\s*(?:\(|:)/m,
    /^\s*pub\s+(?:struct|enum|trait|fn)\s+([A-Za-z_][\w]*)/m,
    /^\s*(?:struct|enum|trait|fn)\s+([A-Za-z_][\w]*)/m,
    /^\s*package\s+([A-Za-z_][\w]*)/m
  ];

  for (const pattern of identifierPatterns) {
    const match = normalizedContent.match(pattern);
    if (match?.[1]) {
      const sanitized = sanitizeAssistantFileBaseName(match[1]);
      if (sanitized) {
        return sanitized;
      }
    }
  }

  const cssSelector = normalizedContent.match(/^\s*[.#]([A-Za-z_-][\w-]*)/m)?.[1];
  if (cssSelector) {
    return sanitizeAssistantFileBaseName(cssSelector);
  }

  const fallbackLine = normalizedContent
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('//') && !line.startsWith('#!') && !line.startsWith('/*'));

  return sanitizeAssistantFileBaseName(fallbackLine || normalizedLanguage || 'generated') || 'generated';
}

function sanitizeAssistantFileBaseName(value) {
  const normalized = String(value || '')
    .replace(/^[`"'#*\s]+|[`"'#*\s]+$/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s/]+/g, '-')
    .replace(/[^A-Za-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();

  return normalized.slice(0, 64);
}

module.exports = {
  buildSystemPrompt,
  buildInlinePrompt,
  buildPrompt,
  buildTerminalDebugPrompt,
  cleanInlineCompletionText,
  detectTerminalFailure,
  deriveAssistantFileName,
  ensureSystemMessageFirst,
  escapeSnippetText,
  estimateTokenCount,
  extractCodeBlocks,
  extractPreferredCodeBlock,
  extractPreferredSnippet,
  globToRegExp,
  isRunnableCommandLanguage,
  languageToExtension,
  looksLikeIncompleteCodeResponse,
  matchesAnyGlob,
  normalizeBaseUrl,
  normalizeStopSequences,
  sanitizeCommandText,
  findShellScaffoldIssues,
  findShellScriptIssues,
  sanitizeModelList,
  stripAnsi,
  stripCodeFences,
  trimTerminalOutput,
  truncateToTokenBudget,
  trimCompletionPrefixOverlap,
  trimCompletionSuffixOverlap
};
