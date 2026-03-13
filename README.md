# Gopher powered by Ollama

Gopher is a local-first VS Code coding agent that runs against your own Ollama server. It gives you a compact Copilot-style sidebar, inline ghost text, editor-aware chat, research packs, checkpoints, and smart model routing without sending your code to a hosted model provider.

## Feature Highlights

- Local Ollama chat with streaming replies, retry, copy, stop, and quick chat controls directly in the composer.
- Inline ghost text completions through Ollama fill-in-the-middle generation for supported code files.
- Dynamic model routing that can auto-pick the smallest viable local model for the task, while still letting you pin a preferred model.
- Compact sidebar flow with `New chat`, persistent conversation history, route trace details, timers, and ETA for long-running tasks.
- Editor-aware context built from the active selection, surrounding lines, breadcrumbs, symbol definitions, incoming references, imports, diagnostics, terminal failures, and optional git context.
- Research packs backed by a background workspace atlas, so you can generate and pin compact repo maps instead of sending large raw file dumps every turn.
- Safe code actions from assistant output: copy a full message, copy a code block, insert a snippet, create a new file, preview a diff, apply a change, or run a shell command with confirmation.
- Automatic checkpoints before code-changing actions, plus restore of code, chat, or both.
- Workspace personalization through `gopher.md`, `GOPHER.md`, or `.gopher.md`.
- Latency-focused optimizations including model warmup, model catalog caching, prompt-context caching, symbol-compressed context, response continuation, and throttled webview streaming.

## Core Workflows

### Chat and Edit

- Ask for an explanation, refactor, tests, bug fix, architecture review, or shell command.
- Use the inline chat controls for `Explain`, `Refactor`, `Debug`, `Research`, `Retry`, `Copy`, `Diff`, `Apply`, and `Restore`.
- Use `New chat` to start a clean thread without losing previous conversation history.

### Inline Autocomplete

- Gopher can provide ghost text completions as you type.
- Automatic suggestions depend on VS Code inline suggestions being enabled: `Editor: Inline Suggest Enabled`.
- You can force a suggestion with `Gopher: Trigger Inline Suggestion`.

### Research Packs

- Create a research pack from the drawer or by sending `/research <goal>`.
- Gopher writes research packs to `.gopher/research/` as both Markdown and JSON.
- Pin a pack to the current conversation to inject a compact repo map before normal editor context.

### Checkpoints and Review

- Gopher creates a silent checkpoint before code-oriented apply flows.
- `Preview Last Response Diff` opens a reviewable diff instead of blindly overwriting code.
- `Restore Last Checkpoint` can restore code, chat, or both.

## Commands

- `Gopher: Open Chat`
- `Gopher: New Chat`
- `Gopher: Explain Selection`
- `Gopher: Refactor Selection`
- `Gopher: Debug Terminal Failure`
- `Gopher: Select Model`
- `Gopher: Refresh Models`
- `Gopher: Trigger Inline Suggestion`
- `Gopher: Preview Last Response Diff`
- `Gopher: Apply Last Response to Editor`
- `Gopher: Create File From Last Response`
- `Gopher: Restore Last Checkpoint`
- `Gopher: Create Research Pack`
- `Gopher: Pin Research Pack`
- `Gopher: Clear Pinned Research Pack`
- `Gopher: Open Pinned Research Pack`
- `Gopher: Stop Generation`

## Slash Commands

- `/new`
- `/clear`
- `/research <goal>`
- `/unpin-research`
- `/open-research`

## Settings

Important settings live under the `ollamaCodingAgent.*` namespace.

- `baseUrl`, `model`, `routingMode`, and `performanceMode` control the basic Ollama and routing behavior.
- `requestNumPredict`, `requestNumCtx`, `keepAlive`, `timeoutMs`, and `maxRetries` control request budget and latency behavior.
- `inlineCompletions.*` controls inline ghost text.
- `research.*` controls workspace atlas and research pack limits.
- `contextBudgetTokens`, `compressActiveFileContext`, `includeReferenceContext`, `includeImportContext`, `includeTerminalFailureContext`, and `privateFileGlobs` control prompt context quality and privacy.

## Personalization

Add a workspace-root `gopher.md` file to give Gopher repo-specific instructions.

Good things to put there:

- project conventions
- preferred commands
- testing expectations
- architectural constraints
- code style rules that should apply to every answer

## Run Locally

1. Install Ollama and start the server.
2. Pull at least one coding model, for example `ollama pull qwen2.5-coder:7b`.
3. Install dependencies:
   `npm install`
4. Open this repository in VS Code.
5. Press `F5` to launch an Extension Development Host.
6. Open the `Gopher` activity bar view and pick a model if needed.

## Development

- Regenerate the Gopher icon assets:
  `npm run generate:icon`
- Syntax check:
  `npm run check`
- Unit tests:
  `npm test`
- Combined verification:
  `npm run ci`
- Package a VSIX:
  `npm run package:vsix`

## Performance Notes

- The default profile is tuned for local latency, not maximum chain depth.
- `maxSpeed` keeps prompts smaller, biases harder toward fast models, and reduces multi-stage routing overhead.
- Gopher keeps stable prompt structure and caches context aggressively so Ollama can reuse more prefix cache.
- Context favors symbol outlines, local bodies, and pinned research packs instead of large whole-file dumps.

## Privacy

- Requests are sent only to the configured Ollama endpoint.
- Files matching `ollamaCodingAgent.privateFileGlobs` are excluded from prompt content.
- Git status is opt-in.

## License

MIT
