const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const {
  ResearchManager,
  buildResearchPromptContext,
  pickResearchFiles,
  slugifyResearchGoal,
  summarizeResearchPack
} = require('../src/researchManager');

test('pickResearchFiles favors active goal-matching files and their local dependencies', () => {
  const atlas = {
    files: [
      {
        path: 'src/auth/service.js',
        imports: ['./tokens', '../db/client'],
        exports: ['login'],
        symbols: [{ name: 'login', kind: 'function', signature: 'export async function login(user)' }]
      },
      {
        path: 'src/auth/tokens.js',
        imports: [],
        exports: ['validateToken'],
        symbols: [{ name: 'validateToken', kind: 'function', signature: 'export function validateToken(token)' }]
      },
      {
        path: 'src/payments/retries.js',
        imports: [],
        exports: ['retryCharge'],
        symbols: [{ name: 'retryCharge', kind: 'function', signature: 'export function retryCharge()' }]
      }
    ]
  };

  const selected = pickResearchFiles(atlas, 'auth flow', {
    activeFile: 'src/auth/service.js',
    maxFiles: 3
  });

  assert.equal(selected[0].path, 'src/auth/service.js');
  assert.ok(selected.some((file) => file.path === 'src/auth/tokens.js'));
  assert.ok(!selected.some((file) => file.path === 'src/payments/retries.js'));
});

test('buildResearchPromptContext produces a compact pack summary for injection', () => {
  const context = buildResearchPromptContext({
    title: 'Research: auth flow',
    goal: 'auth flow',
    activeFile: 'src/auth/service.js',
    files: [
      {
        path: 'src/auth/service.js',
        reason: 'was the active file; contains login, logout',
        imports: ['./tokens'],
        exports: ['login'],
        symbols: [{ kind: 'function', name: 'login' }]
      }
    ]
  }, 120);

  assert.match(context, /Pinned research pack: Research: auth flow/);
  assert.match(context, /Key files:/);
  assert.match(context, /src\/auth\/service\.js/);
});

test('research manager persists packs as markdown and json and can load them again', async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gopher-research-'));
  const manager = new ResearchManager();
  const atlas = {
    files: [
      {
        path: 'src/auth/service.js',
        languageId: 'javascript',
        imports: ['./tokens'],
        exports: ['login'],
        symbols: [
          {
            name: 'login',
            kind: 'function',
            signature: 'export async function login(user)',
            startLine: 3,
            endLine: 22
          }
        ]
      },
      {
        path: 'src/auth/tokens.js',
        languageId: 'javascript',
        imports: [],
        exports: ['validateToken'],
        symbols: [
          {
            name: 'validateToken',
            kind: 'function',
            signature: 'export function validateToken(token)',
            startLine: 1,
            endLine: 14
          }
        ]
      }
    ]
  };

  const created = await manager.createPack({
    workspaceRoot,
    atlas,
    goal: 'auth flow',
    activeFile: 'src/auth/service.js',
    maxFiles: 4,
    contextTokens: 240
  });

  assert.match(created.id, /^\d{14}-/);
  assert.equal(created.title, 'Research: auth flow');
  assert.match(created.preview, /files/);

  const listed = await manager.listPacks(workspaceRoot);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);

  const loaded = await manager.loadPack(workspaceRoot, created.id);
  assert.equal(loaded.goal, 'auth flow');
  assert.equal(loaded.files[0].path, 'src/auth/service.js');

  const markdown = await fs.readFile(loaded.markdownPath, 'utf8');
  assert.match(markdown, /# Research: auth flow/);
  assert.match(markdown, /## Compact Prompt Context/);

  await fs.rm(workspaceRoot, {
    recursive: true,
    force: true
  });
});

test('slugifyResearchGoal and summarizeResearchPack keep pack metadata human-readable', () => {
  assert.equal(slugifyResearchGoal('Auth Flow / Token Validation'), 'auth-flow-token-validation');
  assert.equal(summarizeResearchPack({
    fileCount: 4,
    symbolCount: 11,
    goal: 'auth flow'
  }), '4 files • 11 symbols • auth flow');
});
