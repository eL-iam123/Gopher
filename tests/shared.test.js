const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildInlinePrompt,
  buildPrompt,
  buildSystemPrompt,
  buildTerminalDebugPrompt,
  cleanInlineCompletionText,
  detectTerminalFailure,
  deriveAssistantFileName,
  ensureSystemMessageFirst,
  escapeSnippetText,
  estimateTokenCount,
  extractPreferredCodeBlock,
  extractPreferredSnippet,
  findShellScaffoldIssues,
  findShellScriptIssues,
  isRunnableCommandLanguage,
  languageToExtension,
  looksLikeIncompleteCodeResponse,
  matchesAnyGlob,
  normalizeBaseUrl,
  normalizeStopSequences,
  sanitizeCommandText,
  sanitizeModelList,
  stripAnsi,
  stripCodeFences,
  trimTerminalOutput,
  truncateToTokenBudget,
  trimCompletionPrefixOverlap,
  trimCompletionSuffixOverlap
} = require('../src/shared');

test('normalizeBaseUrl trims trailing slashes', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:11434///'), 'http://127.0.0.1:11434');
});

test('extractPreferredSnippet returns the largest fenced block', () => {
  const result = extractPreferredSnippet([
    'Here is a fix:',
    '```js',
    'const a = 1;',
    '```',
    '',
    '```js',
    'function longer() {',
    '  return 2;',
    '}',
    '```'
  ].join('\n'));

  assert.equal(result, "function longer() {\n  return 2;\n}");
});

test('extractPreferredCodeBlock keeps language metadata for the largest fenced block', () => {
  const result = extractPreferredCodeBlock([
    '```bash',
    'npm test',
    '```',
    '',
    '```ts',
    'export function run() {',
    '  return true;',
    '}',
    '```'
  ].join('\n'));

  assert.deepEqual(result, {
    language: 'ts',
    content: 'export function run() {\n  return true;\n}'
  });
});

test('deriveAssistantFileName uses the primary symbol name instead of a static generated filename', () => {
  const result = deriveAssistantFileName([
    'export class AuthService {',
    '  validateToken() {',
    '    return true;',
    '  }',
    '}'
  ].join('\n'), 'typescript');

  assert.equal(result, 'auth-service.ts');
});

test('deriveAssistantFileName handles markdown headings and dockerfiles', () => {
  assert.equal(deriveAssistantFileName('# API Reference\n\nDetails', 'markdown'), 'api-reference.md');
  assert.equal(deriveAssistantFileName('FROM node:20-alpine', 'dockerfile'), 'Dockerfile');
});

test('stripCodeFences removes surrounding fenced markdown', () => {
  assert.equal(stripCodeFences('```bash\nnpm test\n```'), 'npm test');
});

test('buildPrompt places stable context before the volatile user request', () => {
  const prompt = buildPrompt('Explain this.', 'Active file: src/index.js');
  assert.match(prompt, /User request:/);
  assert.match(prompt, /Editor context:/);
  assert.match(prompt, /Active file: src\/index\.js/);
  assert.ok(prompt.indexOf('Editor context:') < prompt.indexOf('User request:'));
  assert.doesNotMatch(prompt, /Respond with concrete code/);
});

test('ensureSystemMessageFirst keeps system messages ahead of user and assistant turns', () => {
  const reordered = ensureSystemMessageFirst([
    { role: 'user', content: 'Refactor this.' },
    { role: 'assistant', content: 'Need more context.' },
    { role: 'system', content: 'You are a coding agent.' }
  ]);

  assert.deepEqual(reordered.map((message) => message.role), ['system', 'user', 'assistant']);
});

test('buildSystemPrompt appends personalization and stable response instructions once', () => {
  const prompt = buildSystemPrompt('You are a coding agent.', '- Prefer minimal diffs.\n- Use npm for scripts.');

  assert.match(prompt, /You are a coding agent\./);
  assert.match(prompt, /Workspace personalization/);
  assert.match(prompt, /Prefer minimal diffs\./);
  assert.match(prompt, /Respond with concrete code when changes are needed/);
});

test('buildInlinePrompt produces a fill-in-the-middle prompt', () => {
  const prompt = buildInlinePrompt({
    prefix: 'function greet(name) {\n  return ',
    suffix: ';\n}\n'
  });

  assert.equal(prompt, '<fim_prefix>function greet(name) {\n  return <fim_suffix>;\n}\n<fim_middle>');
});

test('sanitizeModelList sorts and deduplicates model names', () => {
  const models = sanitizeModelList({
    models: [{ name: 'codellama:7b' }, { name: 'qwen2.5-coder:7b' }, { name: 'codellama:7b' }]
  });

  assert.deepEqual(models, ['codellama:7b', 'qwen2.5-coder:7b']);
});

test('languageToExtension maps common language hints to file extensions', () => {
  assert.equal(languageToExtension('typescript'), 'ts');
  assert.equal(languageToExtension('dockerfile'), 'Dockerfile');
  assert.equal(languageToExtension(''), '');
});

test('matchesAnyGlob handles common secret-file patterns', () => {
  assert.equal(matchesAnyGlob('.env.local', ['**/.env.*']), true);
  assert.equal(matchesAnyGlob('config/id_rsa', ['**/id_rsa']), true);
  assert.equal(matchesAnyGlob('src/app.js', ['**/.env.*', '**/id_rsa']), false);
});

test('cleanInlineCompletionText removes think tags and fenced markdown', () => {
  const result = cleanInlineCompletionText([
    '<think>deliberate</think>',
    '```js',
    'console.log(name);',
    '```'
  ].join('\n'));

  assert.equal(result, 'console.log(name);');
});

test('cleanInlineCompletionText removes echoed fill-in-the-middle tokens', () => {
  const result = cleanInlineCompletionText('<fim_middle>value + suffix<fim_suffix>');

  assert.equal(result, 'value + suffix');
});

test('looksLikeIncompleteCodeResponse detects unfinished code blocks', () => {
  assert.equal(looksLikeIncompleteCodeResponse('```ts\nexport function run() {\n  return 1;\n'), true);
  assert.equal(looksLikeIncompleteCodeResponse('```ts\nexport function run() {\n  return 1;\n}\n```', 'ts'), false);
  assert.equal(looksLikeIncompleteCodeResponse('```py\ndef run():\n    if ready:\n```', 'python'), true);
});

test('trimCompletionPrefixOverlap removes repeated text already before the cursor', () => {
  assert.equal(trimCompletionPrefixOverlap('console.log(name)', 'const value = con'), 'sole.log(name)');
});

test('trimCompletionSuffixOverlap removes duplicated trailing text already after the cursor', () => {
  assert.equal(trimCompletionSuffixOverlap('name);', '); return name;'), 'name');
});

test('stripAnsi removes terminal color sequences', () => {
  assert.equal(stripAnsi('\u001b[31mError\u001b[0m'), 'Error');
});

test('trimTerminalOutput keeps the tail when terminal output is too long', () => {
  const result = trimTerminalOutput(`prefix output\nstacktrace`, 10);

  assert.equal(result, '[terminal output truncated]\nstacktrace');
});

test('detectTerminalFailure flags non-zero exits and error output', () => {
  const result = detectTerminalFailure({
    command: 'npm test',
    output: 'TypeError: boom',
    exitCode: 1
  });

  assert.equal(result.isFailure, true);
  assert.equal(result.exitCode, 1);
});

test('estimateTokenCount approximates tokens from characters', () => {
  assert.equal(estimateTokenCount('12345678'), 2);
});

test('truncateToTokenBudget trims text to the configured budget', () => {
  const result = truncateToTokenBudget('a'.repeat(100), 10);

  assert.match(result, /\[truncated\]$/);
  assert.ok(result.length <= 40);
});

test('normalizeStopSequences trims and filters stop strings', () => {
  assert.deepEqual(normalizeStopSequences([' User request: ', '', 'Editor context:']), ['User request:', 'Editor context:']);
});

test('isRunnableCommandLanguage detects shell-like fenced blocks', () => {
  assert.equal(isRunnableCommandLanguage('bash'), true);
  assert.equal(isRunnableCommandLanguage('pwsh'), true);
  assert.equal(isRunnableCommandLanguage('javascript'), false);
});

test('sanitizeCommandText removes shell prompts from runnable blocks', () => {
  const command = sanitizeCommandText('```bash\n$ npm test\nPS> node script.js\n```');

  assert.equal(command, 'npm test\nnode script.js');
});

test('findShellScaffoldIssues flags mkdir calls that target file-like paths', () => {
  const issues = findShellScaffoldIssues([
    'mkdir src',
    'mkdir -p src/modules',
    'mkdir requirements.txt',
    'mkdir README.md'
  ].join('\n'));

  assert.equal(issues.length, 2);
  assert.deepEqual(issues[0].targets, ['requirements.txt']);
  assert.deepEqual(issues[1].targets, ['README.md']);
});

test('findShellScaffoldIssues ignores normal directory scaffolding and file creation commands', () => {
  const issues = findShellScaffoldIssues([
    'mkdir -p src/modules/recon',
    'touch requirements.txt',
    'cat > README.md <<\'EOF\'',
    'EOF'
  ].join('\n'));

  assert.equal(issues.length, 0);
});

test('findShellScriptIssues flags prose lines and writes before parent directories exist', () => {
  const issues = findShellScriptIssues([
    '#!/bin/bash',
    'Create the src directory',
    'touch tests/reconnaissance/__init__.py',
    'chmod +x tests/reconnaissance/__init__.py'
  ].join('\n'));

  assert.equal(issues[0].type, 'narrative-line');
  assert.equal(issues[1].type, 'missing-parent-dir');
  assert.equal(issues[2].type, 'chmod-missing-file');
});

test('findShellScriptIssues allows a sane mkdir -p plus cat scaffold', () => {
  const issues = findShellScriptIssues([
    '#!/bin/bash',
    'set -euo pipefail',
    'mkdir -p src/modules/reporting tests/reporting',
    'cat <<\'EOF\' > src/main.py',
    '#!/usr/bin/env python3',
    'EOF',
    'touch tests/reporting/__init__.py'
  ].join('\n'));

  assert.equal(issues.length, 0);
});

test('escapeSnippetText protects literal dollars for snippet insertion', () => {
  assert.equal(escapeSnippetText('const value = `${name}`;'), 'const value = `\\${name\\}`;');
});

test('buildTerminalDebugPrompt includes structured terminal details', () => {
  const prompt = buildTerminalDebugPrompt({
    command: 'npm test',
    cwd: '/workspace/app',
    exitCode: 1,
    output: 'TypeError: boom'
  });

  assert.match(prompt, /Debug this terminal failure/);
  assert.match(prompt, /Command: npm test/);
  assert.match(prompt, /Working directory: \/workspace\/app/);
  assert.match(prompt, /```text/);
});
