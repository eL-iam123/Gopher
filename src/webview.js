function getSidebarHtml(webview, scriptUris) {
  const nonce = getNonce();

  return String.raw`<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}'; img-src ${webview.cspSource} https:;"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Gopher powered by Ollama</title>
    <link rel="stylesheet" href="${scriptUris.highlightCss}">
    <style>
      :root {
        color-scheme: dark;
        --page: var(--vscode-sideBar-background, #0a0a0a);
        --panel: var(--vscode-editor-background, #161616);
        --panel-strong: var(--vscode-welcomePage-tileBackground, #202020);
        --border: var(--vscode-sideBar-border, #333333);
        --border-strong: var(--vscode-focusBorder, #444444);
        --text: var(--vscode-sideBar-foreground, #eeeeee);
        --muted: var(--vscode-descriptionForeground, #999999);
        --accent: var(--vscode-button-background, #3b82f6);
        --accent-strong: var(--vscode-button-hoverBackground, #60a5fa);
        --input-bg: var(--vscode-input-background, #18181b);
        --input-fg: var(--vscode-input-foreground, #ffffff);
        --button-bg: var(--vscode-button-background, #3b82f6);
        --button-fg: var(--vscode-button-foreground, #ffffff);
        --success: var(--vscode-charts-green, #22c55e);
        --warning: var(--vscode-charts-orange, #eab308);
        --danger: var(--vscode-errorForeground, #ef4444);
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        height: 100%;
        margin: 0;
      }

      body {
        font-family: var(--vscode-font-family);
        color: var(--text);
        overflow: hidden;
        background: var(--page);
      }

      button,
      select,
      textarea {
        font: inherit;
      }

      .app {
        display: grid;
        grid-template-rows: auto auto 1fr auto;
        gap: 6px;
        height: 100vh;
        padding: 6px;
      }

      .topbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        min-height: 42px;
        padding: 8px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel);
      }

      .topbar-main {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 2px;
        min-width: 0;
      }

      .topbar-title {
        font-size: 14px;
        font-weight: 700;
        letter-spacing: 0.03em;
        color: var(--accent-strong);
      }

      .topbar-kicker {
        font-size: 9px;
        letter-spacing: 0.14em;
        text-transform: uppercase;
        color: var(--muted);
      }

      .topbar-subtitle {
        font-size: 10px;
        color: var(--muted);
      }

      .brand-row {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }

      .brand-mark {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        flex-shrink: 0;
        border: 1px solid var(--border-strong);
        border-radius: 8px;
        background: var(--panel-strong);
        overflow: hidden;
      }

      .brand-mark img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }

      .brand-copy {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
      }

      .topbar-side {
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
      }

      .activity-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 26px;
        padding: 0 8px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel);
      }

      .activity-dot {
        width: 7px;
        height: 7px;
        border-radius: 999px;
        background: var(--muted);
        flex-shrink: 0;
      }

      .activity-bar[data-state="streaming"] .activity-dot,
      .activity-bar[data-state="loading"] .activity-dot {
        background: var(--accent);
        animation: pulse 1.1s infinite ease-in-out;
      }

      .activity-bar[data-state="warning"] .activity-dot {
        background: var(--warning);
      }

      .activity-bar[data-state="offline"] .activity-dot {
        background: var(--danger);
      }

      .activity-copy {
        min-width: 0;
        flex: 1;
      }

      .connection-badge,
      .model-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-height: 20px;
        padding: 0 6px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--input-bg);
        font-size: 10px;
      }

      .connection-badge::before {
        content: '';
        width: 7px;
        height: 7px;
        border-radius: 999px;
        background: var(--muted);
      }

      .connection-badge.ready::before {
        background: var(--success);
      }

      .connection-badge.warning::before {
        background: var(--warning);
      }

      .connection-badge.offline::before {
        background: var(--danger);
      }

      .connection-badge.loading::before {
        background: var(--accent);
      }

      .model-chip {
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--accent-strong);
      }

      .status-text {
        min-height: 14px;
        padding: 0;
        font-size: 10px;
        color: var(--muted);
        overflow-wrap: anywhere;
      }

      .task-meta {
        margin-top: 2px;
        font-size: 9px;
        color: var(--accent-strong);
        letter-spacing: 0.03em;
        overflow-wrap: anywhere;
      }

      .icon-button,
      .action-button,
      .secondary-button,
      .send-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid var(--border);
        cursor: pointer;
      }

      .icon-button {
        width: 26px;
        height: 26px;
        border-radius: 6px;
        background: var(--input-bg);
        color: var(--text);
        font-size: 14px;
        line-height: 1;
      }

      .icon-button svg {
        width: 14px;
        height: 14px;
        fill: currentColor;
      }

      .icon-button:hover:not(:disabled) {
        border-color: var(--accent);
        color: var(--accent-strong);
      }

      .messages {
        min-height: 0;
        overflow-y: auto;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      .message {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 0;
        border: 0;
        background: transparent;
      }

      .message.user {
        align-self: flex-end;
        width: fit-content;
        max-width: 88%;
      }

      .message-body {
        font-size: 12px;
        line-height: 1.55;
        word-break: break-word;
        overflow-wrap: anywhere;
      }

      .message.user .message-body {
        padding: 8px 10px;
        border: 1px solid var(--border-strong);
        border-radius: 10px;
        background: var(--panel-strong);
      }

      .thinking-placeholder {
        display: grid;
        gap: 6px;
        padding: 8px 10px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel);
        color: var(--muted);
        font-size: 11px;
      }

      .thinking-header {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 10px;
        font-weight: 600;
        color: var(--text);
      }

      .thinking-dots {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }

      .thinking-dots span {
        width: 4px;
        height: 4px;
        border-radius: 999px;
        background: currentColor;
        opacity: 0.35;
        animation: typingPulse 1s infinite ease-in-out;
      }

      .thinking-dots span:nth-child(2) {
        animation-delay: 0.16s;
      }

      .thinking-dots span:nth-child(3) {
        animation-delay: 0.32s;
      }

      .thinking-steps {
        display: grid;
        gap: 4px;
      }

      .thinking-meta {
        margin-top: 2px;
        color: var(--accent-strong);
        font-size: 10px;
        letter-spacing: 0.03em;
      }

      .thinking-step {
        font-size: 11px;
        line-height: 1.45;
        color: var(--muted);
      }

      .thinking-step.current {
        color: var(--text);
      }

      .message-role {
        display: none;
      }

      .message-tools {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
        opacity: 0;
        transition: opacity 0.16s ease;
        flex-wrap: wrap;
      }

      .message.assistant:hover .message-tools,
      .message.assistant:focus-within .message-tools {
        opacity: 1;
      }

      .message-tool,
      .code-action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        min-height: 22px;
        padding: 0 7px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--input-bg);
        color: var(--muted);
        font-size: 9px;
        cursor: pointer;
      }

      .message-tool:hover,
      .code-action:hover {
        color: var(--accent-strong);
        border-color: var(--accent);
      }

      .message p,
      .message ul,
      .message ol,
      .message blockquote {
        margin: 6px 0;
      }

      .message p:first-child {
        margin-top: 0;
      }

      .message p:last-child {
        margin-bottom: 0;
      }

      .message a {
        color: var(--accent);
      }

      .message pre {
        position: relative;
        margin: 8px 0;
        padding: 10px;
        overflow-x: auto;
        border: 1px solid var(--border-strong);
        border-radius: 8px;
        background: var(--panel-strong);
      }

      .message code {
        font-family: var(--vscode-editor-font-family);
        font-size: 11px;
      }

      think {
        display: block;
        margin: 8px 0;
        padding: 7px 9px;
        border-left: 2px solid var(--accent);
        background: var(--panel-strong);
        color: var(--muted);
        font-size: 11px;
        font-style: italic;
      }

      think::before {
        content: 'Thinking';
        display: block;
        margin-bottom: 6px;
        color: var(--text);
        font-size: 11px;
        font-style: normal;
        font-weight: 600;
        letter-spacing: 0.02em;
      }

      .code-actions {
        position: absolute;
        top: 6px;
        right: 6px;
        display: flex;
        gap: 4px;
        opacity: 0;
        transition: opacity 0.16s ease;
        flex-wrap: wrap;
        max-width: calc(100% - 12px);
      }

      .message pre:hover .code-actions {
        opacity: 1;
      }

      .code-action {
        border-color: var(--border);
        background: var(--panel-strong);
        color: var(--muted);
      }

      .empty {
        margin: auto 0;
        padding: 16px 10px;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: var(--muted);
        font-size: 11px;
        text-align: center;
        line-height: 1.5;
      }

      .composer {
        display: grid;
        gap: 4px;
        padding: 8px 0 0;
        border-top: 1px solid var(--border);
        background: transparent;
      }

      .composer-toolbar {
        display: grid;
        gap: 4px;
      }

      .composer-rail {
        display: flex;
        gap: 4px;
        overflow-x: auto;
        padding-bottom: 1px;
        scrollbar-width: thin;
      }

      .composer-rail::-webkit-scrollbar {
        height: 6px;
      }

      .composer-rail::-webkit-scrollbar-thumb {
        background: var(--border-strong);
        border-radius: 999px;
      }

      .composer-rail-label {
        min-width: fit-content;
        padding: 0 1px;
        color: var(--muted);
        font-size: 9px;
        font-weight: 700;
        letter-spacing: 0.1em;
        text-transform: uppercase;
        align-self: center;
      }

      .composer-tool-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        min-height: 24px;
        padding: 0 8px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--input-bg);
        color: var(--muted);
        font-size: 10px;
        white-space: nowrap;
        cursor: pointer;
      }

      .composer-tool-button:hover:not(:disabled) {
        border-color: var(--accent);
        background: var(--panel-strong);
        color: var(--accent-strong);
      }

      .composer-tool-button:disabled {
        opacity: 0.5;
        cursor: default;
      }

      .composer-tool-button.primary {
        border-color: var(--border-strong);
        color: var(--accent-strong);
      }

      .button-content {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
      }

      .button-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 12px;
        height: 12px;
        flex-shrink: 0;
      }

      .button-icon svg {
        width: 12px;
        height: 12px;
        fill: currentColor;
      }

      .model-selector {
        min-width: 0;
        width: 100%;
        height: 30px;
        padding: 0 8px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--input-bg);
        color: var(--text);
      }

      .actions-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px;
      }

      .action-button,
      .secondary-button {
        min-height: 28px;
        padding: 0 8px;
        border-radius: 8px;
        background: var(--input-bg);
        color: var(--muted);
        font-size: 11px;
      }

      .action-button svg {
        width: 14px;
        height: 14px;
        fill: currentColor;
      }

      .action-button:hover:not(:disabled),
      .secondary-button:hover:not(:disabled) {
        color: var(--accent-strong);
        border-color: var(--accent);
        background: var(--panel-strong);
      }

      .action-button:disabled,
      .secondary-button:disabled {
        opacity: 0.5;
        cursor: default;
      }

      .input-container {
        position: relative;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--input-bg);
      }

      textarea {
        width: 100%;
        min-height: 44px;
        max-height: 160px;
        padding: 10px 40px 10px 10px;
        border: 0;
        resize: none;
        background: transparent;
        color: var(--input-fg);
        font-size: 12px;
        line-height: 1.45;
      }

      textarea:focus {
        outline: none;
      }

      .send-button {
        position: absolute;
        right: 6px;
        bottom: 6px;
        width: 24px;
        height: 24px;
        border-radius: 6px;
        background: var(--button-bg);
        color: var(--button-fg);
      }

      .send-button:hover:not(:disabled) {
        border-color: var(--accent-strong);
        filter: brightness(1.06);
      }

      .send-button.stop {
        background: var(--danger);
        color: #fff;
      }

      .send-button:disabled,
      .model-selector:disabled,
      textarea:disabled {
        opacity: 0.55;
        cursor: default;
      }

      .composer-hint {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 10px;
        color: var(--muted);
        overflow-wrap: anywhere;
      }

      .footer-link {
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--accent);
        cursor: pointer;
        font-size: 10px;
      }

      .details-page {
        position: fixed;
        inset: 0;
        z-index: 20;
        display: flex;
        align-items: stretch;
        justify-content: flex-end;
        opacity: 0;
        pointer-events: none;
        background: rgba(0, 0, 0, 0.68);
        transition: opacity 0.16s ease;
      }

      .details-page.open {
        opacity: 1;
        pointer-events: auto;
      }

      .details-sheet {
        width: min(100%, 360px);
        height: 100%;
        display: grid;
        grid-template-rows: auto 1fr;
        border-left: 1px solid var(--border);
        background: var(--page);
      }

      .details-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 10px;
        border-bottom: 1px solid var(--border);
      }

      .details-title {
        font-size: 14px;
        font-weight: 700;
      }

      .details-subcopy {
        margin-top: 3px;
        color: var(--muted);
        font-size: 11px;
        line-height: 1.45;
      }

      .details-body {
        overflow-y: auto;
        padding: 10px;
        display: grid;
        gap: 10px;
      }

      .detail-card {
        display: grid;
        gap: 8px;
        padding: 10px 0;
        border: 0;
        border-top: 1px solid var(--border);
        border-radius: 0;
        background: transparent;
      }

      .detail-card:first-child {
        padding-top: 0;
        border-top: 0;
      }

      .detail-label {
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--muted);
      }

      .detail-copy,
      .context-body {
        font-size: 11px;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }

      .context-body {
        white-space: pre-wrap;
        color: var(--text);
      }

      .detail-row {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }

      .detail-row .detail-label {
        margin: 0;
      }

      .history-list {
        display: grid;
        gap: 4px;
      }

      .history-item {
        display: grid;
        gap: 4px;
        width: 100%;
        padding: 8px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--input-bg);
        color: var(--text);
        text-align: left;
        cursor: pointer;
      }

      .history-item:hover:not(:disabled),
      .history-item.active {
        border-color: var(--accent);
        background: var(--panel-strong);
      }

      .history-item:disabled {
        opacity: 0.6;
        cursor: default;
      }

      .history-title {
        font-size: 11px;
        font-weight: 600;
        line-height: 1.35;
        overflow-wrap: anywhere;
      }

      .history-meta,
      .history-preview {
        color: var(--muted);
        font-size: 10px;
        line-height: 1.35;
        overflow-wrap: anywhere;
      }

      .empty-history {
        color: var(--muted);
        font-size: 11px;
        line-height: 1.4;
      }

      .hidden {
        display: none !important;
      }

      @media (max-width: 380px) {
        .topbar-kicker,
        .topbar-subtitle,
        .composer-rail-label {
          display: none;
        }

        .topbar {
          min-height: 38px;
          padding: 6px;
        }

        .topbar-title {
          font-size: 13px;
        }

        .brand-mark {
          width: 18px;
          height: 18px;
          font-size: 10px;
        }

        .model-chip {
          display: none;
        }

        .actions-grid {
          grid-template-columns: 1fr;
        }

        .details-sheet {
          width: 100%;
        }
      }

      @keyframes pulse {
        0% {
          opacity: 0.35;
          transform: scale(0.82);
        }

        50% {
          opacity: 1;
          transform: scale(1);
        }

        100% {
          opacity: 0.35;
          transform: scale(0.82);
        }
      }

      @keyframes typingPulse {
        0%,
        100% {
          opacity: 0.3;
        }

        50% {
          opacity: 1;
        }
      }
    </style>
    <script nonce="${nonce}" src="${scriptUris.marked}"></script>
    <script nonce="${nonce}" src="${scriptUris.highlight}"></script>
  </head>
  <body>
    <div class="app">
      <header class="topbar">
        <div class="topbar-main">
          <div class="topbar-kicker">Local Coding Agent</div>
          <div class="brand-row">
            <div class="brand-mark">
              <img src="${scriptUris.mascot}" alt="Gopher mascot" />
            </div>
            <div class="brand-copy">
              <div class="topbar-title">Gopher</div>
              <div class="topbar-subtitle">Powered by Ollama</div>
            </div>
          </div>
        </div>
        <div class="topbar-side">
          <div id="activeModel" class="model-chip">No model selected</div>
          <button id="topNewConversationButton" class="icon-button" title="Start new chat" aria-label="Start new chat">+</button>
          <button id="detailsButton" class="icon-button" title="Open chat details" aria-label="Open chat details">...</button>
        </div>
      </header>

      <div id="activityBar" class="activity-bar hidden" data-state="ready">
        <div class="activity-dot"></div>
        <div class="activity-copy">
          <div id="status" class="status-text">Ready.</div>
          <div id="taskMeta" class="task-meta hidden"></div>
        </div>
        <div id="connectionBadge" class="connection-badge loading hidden">Loading</div>
      </div>

      <section id="messages" class="messages">
        <div class="empty">Ask about the current file, a selection, or the code you want changed.</div>
      </section>

      <section class="composer">
        <div class="composer-toolbar">
          <div class="composer-rail" aria-label="Quick commands">
            <div class="composer-rail-label">Commands</div>
            <button class="composer-tool-button primary composer-command-button" type="button" data-command-id="ollamaCodingAgent.explainSelection">Explain</button>
            <button class="composer-tool-button composer-command-button" type="button" data-command-id="ollamaCodingAgent.refactorSelection">Refactor</button>
            <button class="composer-tool-button composer-command-button" type="button" data-command-id="ollamaCodingAgent.debugTerminal">Debug</button>
            <button class="composer-tool-button composer-command-button" type="button" data-command-id="ollamaCodingAgent.triggerInlineCompletion">Inline</button>
            <button class="composer-tool-button composer-command-button" type="button" data-command-id="ollamaCodingAgent.createResearchPack">Research</button>
            <button class="composer-tool-button composer-command-button" type="button" data-command-id="ollamaCodingAgent.selectModel">Model</button>
            <button class="composer-tool-button composer-command-button" type="button" data-command-id="ollamaCodingAgent.refreshModels">Refresh</button>
          </div>
          <div class="composer-rail" aria-label="Chat controls">
            <div class="composer-rail-label">Chat</div>
            <button id="composerNewButton" class="composer-tool-button primary" type="button">New</button>
            <button id="composerRetryButton" class="composer-tool-button" type="button">Retry</button>
            <button id="composerCopyButton" class="composer-tool-button" type="button">Copy</button>
            <button id="composerPreviewButton" class="composer-tool-button" type="button">Diff</button>
            <button id="composerApplyButton" class="composer-tool-button" type="button">Apply</button>
            <button id="composerRestoreButton" class="composer-tool-button" type="button">Restore</button>
          </div>
        </div>

        <div class="input-container">
          <textarea id="prompt" placeholder="Ask for a refactor, bug fix, tests, or an explanation..." rows="1"></textarea>
          <button id="sendButton" class="send-button" title="Send message (Ctrl/Cmd + Enter)" aria-label="Send message">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
              <path d="M1.176 8.005L1.03 1.259 15 8.242l-13.97 6.983.146-7.22zm1.68-.311l-.096 4.75 9.482-4.739-9.386-4.747.114 5.275 6.014.004-6.128-.543z"/>
            </svg>
          </button>
          <button id="stopButton" class="send-button stop hidden" title="Stop response" aria-label="Stop response">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
              <rect x="2" y="2" width="12" height="12"/>
            </svg>
          </button>
        </div>

        <div class="composer-hint">
          <span id="composerHintText">Ctrl/Cmd + Enter to send</span>
          <button id="restoreCheckpointButton" class="footer-link hidden" type="button">Restore last checkpoint</button>
        </div>
      </section>
    </div>

    <aside id="detailsPage" class="details-page" aria-hidden="true">
      <section class="details-sheet">
        <div class="details-header">
          <div>
            <div class="details-title">Chat details</div>
            <div class="details-subcopy">Conversation history, model selection, and runtime details.</div>
          </div>
          <button id="closeDetailsButton" class="icon-button" title="Close chat details" aria-label="Close chat details">X</button>
        </div>

        <div class="details-body">
          <section class="detail-card">
            <div class="detail-row">
              <div class="detail-label">Conversations</div>
              <button id="newConversationButton" class="secondary-button" type="button">New chat</button>
            </div>
            <div id="historyList" class="history-list">
              <div class="empty-history">No saved conversations yet.</div>
            </div>
          </section>

          <section class="detail-card">
            <div class="detail-label">Quick Commands</div>
            <div class="detail-copy">Open common Gopher actions without leaving the sidebar.</div>
            <div class="actions-grid">
              <button class="action-button quick-command-button" type="button" data-command-id="ollamaCodingAgent.explainSelection">Explain selection</button>
              <button class="action-button quick-command-button" type="button" data-command-id="ollamaCodingAgent.refactorSelection">Refactor selection</button>
              <button class="action-button quick-command-button" type="button" data-command-id="ollamaCodingAgent.debugTerminal">Debug terminal</button>
              <button class="action-button quick-command-button" type="button" data-command-id="ollamaCodingAgent.triggerInlineCompletion">Inline suggestion</button>
              <button class="action-button quick-command-button" type="button" data-command-id="ollamaCodingAgent.createResearchPack">Create research pack</button>
              <button class="action-button quick-command-button" type="button" data-command-id="workbench.action.showCommands">Command palette</button>
            </div>
          </section>

          <section class="detail-card">
            <div class="detail-label">Chat Controls</div>
            <select id="modelSelect" class="model-selector" title="Select model"></select>
            <div class="actions-grid">
              <button id="retryButton" class="action-button" type="button" disabled>Retry</button>
              <button id="copyResponseButton" class="action-button" type="button" disabled>Copy reply</button>
              <button id="previewButton" class="action-button" type="button" disabled>Diff</button>
              <button id="applyButton" class="action-button" type="button" disabled>Apply</button>
              <button id="refreshModelsButton" class="action-button" type="button">Refresh models</button>
            </div>
          </section>

          <section class="detail-card">
            <div class="detail-label">Runtime</div>
            <div id="configLabel" class="detail-copy">Waiting for runtime configuration...</div>
            <div id="modelHint" class="detail-copy">No model metadata yet.</div>
            <div id="routeHint" class="detail-copy">No routed execution yet.</div>
            <div id="routeMetaHint" class="detail-copy">Task routing details will appear here.</div>
          </section>

          <section class="detail-card">
            <div class="detail-row">
              <div class="detail-label">Research Packs</div>
              <button id="createResearchPackButton" class="secondary-button" type="button">Create pack</button>
            </div>
            <div id="researchPackStatus" class="detail-copy">No research pack pinned to this chat.</div>
            <div class="actions-grid">
              <button id="openResearchPackButton" class="action-button" type="button" disabled>Open pack</button>
              <button id="clearResearchPackButton" class="action-button" type="button" disabled>Unpin</button>
            </div>
            <div id="researchPackList" class="history-list">
              <div class="empty-history">No research packs yet.</div>
            </div>
          </section>

          <section class="detail-card">
            <div class="detail-label">Editor Context</div>
            <div id="context" class="context-body">No active editor context yet.</div>
          </section>
        </div>
      </section>
    </aside>

    <script nonce="${nonce}">
      const vscode = acquireVsCodeApi();
      const markdownApi = (typeof marked !== 'undefined' && marked && typeof marked.parse === 'function')
        ? marked
        : {
          setOptions: function () {},
          parse: function (value) {
            return escapeHtml(String(value || '')).replace(/\n/g, '<br>');
          }
        };
      const highlightApi = (typeof hljs !== 'undefined' && hljs)
        ? hljs
        : {
          getLanguage: function () { return false; },
          highlight: function (code) {
            return { value: escapeHtml(String(code || '')) };
          },
          highlightAuto: function (code) {
            return { value: escapeHtml(String(code || '')) };
          }
        };
      const state = {
        messages: [],
        hasAssistantResponse: false,
        hasPendingPreview: false,
        streaming: false,
        statusText: 'Ready.',
        activitySteps: [],
        pendingAssistantDelta: '',
        assistantFlushHandle: 0,
        models: [],
        selectedModel: '',
        effectiveModel: '',
        modelFallbackActive: false,
        baseUrl: '',
        connection: {
          state: 'loading',
          message: 'Checking local Ollama...'
        },
        routeSummary: 'No routed execution yet.',
        routeDetail: 'Task routing details will appear here.',
        routingMode: 'blend',
        latestCheckpoint: null,
        detailsOpen: false,
        historyThreads: [],
        currentThreadId: '',
        researchPacks: [],
        activeResearchPackId: '',
        activeResearchPack: null,
        activeTask: null,
        bootstrapped: false,
        lastRenderedContent: '',
        highlightThrottleTimer: 0,
        userHasScrolledUp: false
      };

      markdownApi.setOptions({
        highlight: function (code, lang) {
          // THREADED/ASYNC HIGHLIGHTING: Skip heavy lifting during high-speed streaming
          if (state.streaming && code.length > 1200) {
            return escapeHtml(code);
          }

          if (lang && highlightApi.getLanguage(lang)) {
            try {
              return highlightApi.highlight(code, { language: lang }).value;
            } catch (_) {}
          }

          return highlightApi.highlightAuto(code).value;
        },
        breaks: true,
        gfm: true
      });

      const messagesEl = document.getElementById('messages');
      const activityBarEl = document.getElementById('activityBar');
      const connectionBadgeEl = document.getElementById('connectionBadge');
      const activeModelEl = document.getElementById('activeModel');
      const statusEl = document.getElementById('status');
      const taskMetaEl = document.getElementById('taskMeta');
      const promptEl = document.getElementById('prompt');
      const sendButtonEl = document.getElementById('sendButton');
      const stopButtonEl = document.getElementById('stopButton');
      const modelSelectEl = document.getElementById('modelSelect');
      const retryButtonEl = document.getElementById('retryButton');
      const copyResponseButtonEl = document.getElementById('copyResponseButton');
      const previewButtonEl = document.getElementById('previewButton');
      const applyButtonEl = document.getElementById('applyButton');
      const detailsButtonEl = document.getElementById('detailsButton');
      const topNewConversationButtonEl = document.getElementById('topNewConversationButton');
      const detailsPageEl = document.getElementById('detailsPage');
      const closeDetailsButtonEl = document.getElementById('closeDetailsButton');
      const newConversationButtonEl = document.getElementById('newConversationButton');
      const historyListEl = document.getElementById('historyList');
      const researchPackListEl = document.getElementById('researchPackList');
      const configLabelEl = document.getElementById('configLabel');
      const modelHintEl = document.getElementById('modelHint');
      const routeHintEl = document.getElementById('routeHint');
      const routeMetaHintEl = document.getElementById('routeMetaHint');
      const contextEl = document.getElementById('context');
      const composerHintTextEl = document.getElementById('composerHintText');
      const composerNewButtonEl = document.getElementById('composerNewButton');
      const composerRetryButtonEl = document.getElementById('composerRetryButton');
      const composerCopyButtonEl = document.getElementById('composerCopyButton');
      const composerPreviewButtonEl = document.getElementById('composerPreviewButton');
      const composerApplyButtonEl = document.getElementById('composerApplyButton');
      const composerRestoreButtonEl = document.getElementById('composerRestoreButton');
      const refreshModelsButtonEl = document.getElementById('refreshModelsButton');
      const restoreCheckpointButtonEl = document.getElementById('restoreCheckpointButton');
      const createResearchPackButtonEl = document.getElementById('createResearchPackButton');
      const openResearchPackButtonEl = document.getElementById('openResearchPackButton');
      const clearResearchPackButtonEl = document.getElementById('clearResearchPackButton');
      const researchPackStatusEl = document.getElementById('researchPackStatus');
      const quickCommandButtons = Array.from(document.querySelectorAll('.quick-command-button'));
      const composerCommandButtons = Array.from(document.querySelectorAll('.composer-command-button'));
      let promptWarmupTimer = 0;
      let bootstrapRetryTimer = 0;
      let bootstrapAttempts = 0;
      let taskTicker = 0;

      const scheduleFrame = typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : function (callback) { return window.setTimeout(callback, 16); };
      const cancelFrame = typeof window.cancelAnimationFrame === 'function'
        ? window.cancelAnimationFrame.bind(window)
        : window.clearTimeout.bind(window);

      messagesEl.addEventListener('scroll', function () {
        if (!state.streaming) {
          state.userHasScrolledUp = false;
          return;
        }

        const threshold = 24;
        const isAtBottom = messagesEl.scrollHeight - messagesEl.clientHeight - messagesEl.scrollTop < threshold;
        state.userHasScrolledUp = !isAtBottom;
      });

      function renderMessages() {
        if (!state.messages.length) {
          messagesEl.innerHTML = '<div class="empty">Ask about the current file, a selection, or the code you want changed.</div>';
          state.lastRenderedContent = '';
          updateButtons();
          return;
        }

        // OPTIMIZATION: Only update the list if the count changed or we are not streaming
        if (!state.streaming || messagesEl.children.length !== state.messages.length) {
          messagesEl.innerHTML = '';
          for (let index = 0; index < state.messages.length; index += 1) {
            const message = state.messages[index];
            const wrapper = document.createElement('div');
            syncMessageElement(wrapper, message, {
              index,
              isStreamingAssistant: state.streaming && index === state.messages.length - 1
            });
            messagesEl.appendChild(wrapper);
          }
        } else {
          renderStreamingAssistantMessage();
        }

        scrollToBottom();
        updateButtons();
      }

      function renderStreamingAssistantMessage() {
        const index = state.messages.length - 1;
        const message = state.messages[index];
        const wrapper = messagesEl.lastElementChild;

        if (!message
          || message.role !== 'assistant'
          || !wrapper
          || wrapper.dataset.role !== 'assistant'
          || Number(wrapper.dataset.messageIndex) !== index) {
          renderMessages();
          return;
        }

        // OPTIMIZATION: Skip re-parsing and re-rendering if content hasn't changed
        if (state.lastRenderedContent === message.content && state.streaming) {
          return;
        }

        state.lastRenderedContent = message.content;
        syncMessageElement(wrapper, message, {
          index,
          isStreamingAssistant: state.streaming
        });
        scrollToBottom();
        updateButtons();
      }

      function scrollToBottom() {
        if (state.userHasScrolledUp && state.streaming) {
          return;
        }
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }

      function syncMessageElement(wrapper, message, options) {
        wrapper.className = 'message ' + message.role;
        wrapper.dataset.role = message.role;
        wrapper.dataset.messageIndex = String(options.index);

        const children = [];
        if (message.role === 'assistant') {
          if (options.isStreamingAssistant) {
            children.push(createThinkingBubble());
          }

          if (message.content.trim()) {
            const tools = createMessageTools(message.content);
            if (tools) {
              children.push(tools);
            }

            const content = document.createElement('div');
            content.className = 'message-body';
            let contentToParse = message.content;
            if (contentToParse.includes('<think>') && !contentToParse.includes('</think>')) {
              contentToParse += '</think>';
            }

            content.innerHTML = sanitizeHtml(markdownApi.parse(contentToParse));
            attachCodeButtons(content);
            children.push(content);
          }
        } else {
          const content = document.createElement('div');
          content.className = 'message-body';
          content.textContent = message.content;
          children.push(content);
        }

        const role = document.createElement('div');
        role.className = 'message-role';
        role.textContent = message.role;
        children.push(role);

        wrapper.replaceChildren(...children);
      }

      function renderHistory() {
        const threads = Array.isArray(state.historyThreads) ? state.historyThreads : [];
        if (!threads.length) {
          historyListEl.innerHTML = '<div class="empty-history">No saved conversations yet.</div>';
          return;
        }

        historyListEl.innerHTML = '';

        for (const thread of threads) {
          const button = document.createElement('button');
          button.className = 'history-item' + (thread.id === state.currentThreadId ? ' active' : '');
          button.type = 'button';
          button.dataset.threadId = thread.id;
          button.disabled = state.streaming;

          const title = document.createElement('div');
          title.className = 'history-title';
          title.textContent = thread.title || 'New chat';

          const meta = document.createElement('div');
          meta.className = 'history-meta';
          meta.textContent = formatConversationMeta(thread);

          const preview = document.createElement('div');
          preview.className = 'history-preview';
          preview.textContent = thread.preview || 'No messages yet.';

          button.appendChild(title);
          button.appendChild(meta);
          button.appendChild(preview);
          historyListEl.appendChild(button);
        }
      }

      function renderResearchPacks() {
        const packs = Array.isArray(state.researchPacks) ? state.researchPacks : [];
        if (!packs.length) {
          researchPackListEl.innerHTML = '<div class="empty-history">No research packs yet.</div>';
        } else {
          researchPackListEl.innerHTML = '';

          for (const pack of packs) {
            const button = document.createElement('button');
            button.className = 'history-item' + (pack.id === state.activeResearchPackId ? ' active' : '');
            button.type = 'button';
            button.dataset.packId = pack.id;
            button.disabled = state.streaming;

            const title = document.createElement('div');
            title.className = 'history-title';
            title.textContent = pack.title || 'Research pack';

            const meta = document.createElement('div');
            meta.className = 'history-meta';
            meta.textContent = formatResearchPackMeta(pack);

            const preview = document.createElement('div');
            preview.className = 'history-preview';
            preview.textContent = pack.preview || pack.goal || 'Workspace research pack.';

            button.appendChild(title);
            button.appendChild(meta);
            button.appendChild(preview);
            researchPackListEl.appendChild(button);
          }
        }

        if (state.activeResearchPack) {
          researchPackStatusEl.textContent = state.activeResearchPack.title + ' • ' + (state.activeResearchPack.preview || state.activeResearchPack.goal || 'Pinned to this chat.');
        } else {
          researchPackStatusEl.textContent = 'No research pack pinned to this chat.';
        }
      }

      function renderRuntime() {
        const activeModelLabel = state.effectiveModel || state.selectedModel || 'No model selected';
        const statusText = (state.statusText || '').trim();
        const task = state.activeTask;
        const isReadyStatus = !statusText || /^ready\b/i.test(statusText);
        const showActivity = Boolean(task) || state.streaming || !isReadyStatus || state.connection.state !== 'ready';
        const activityState = task?.state
          ? task.state
          : (state.streaming ? 'streaming' : state.connection.state);
        const activityText = task?.text
          ? task.text
          : (state.streaming
            ? (statusText || 'Generating response...')
            : (!isReadyStatus ? statusText : (state.connection.message || 'Ready.')));
        const showConnection = !state.streaming && state.connection.state !== 'ready';

        activeModelEl.textContent = activeModelLabel;
        activeModelEl.title = state.modelFallbackActive && state.selectedModel
          ? (activeModelLabel + ' (fallback for ' + state.selectedModel + ')')
          : activeModelLabel;
        statusEl.textContent = activityText;
        renderTaskMeta();
        activityBarEl.dataset.state = activityState || 'ready';
        activityBarEl.classList.toggle('hidden', !showActivity);

        connectionBadgeEl.textContent = connectionLabel(state.connection.state);
        connectionBadgeEl.className = 'connection-badge ' + state.connection.state;
        connectionBadgeEl.title = state.connection.message || '';
        connectionBadgeEl.classList.toggle('hidden', !showConnection);

        configLabelEl.textContent = 'Endpoint: ' + (state.baseUrl || 'Not configured') + ' | Preferred: ' + (state.selectedModel || 'None');
        modelHintEl.textContent = state.modelFallbackActive && state.selectedModel
          ? ('Using ' + activeModelLabel + ' because ' + state.selectedModel + ' is not installed.')
          : (state.connection.message || 'No model metadata yet.');
        routeHintEl.textContent = 'Engine: ' + state.routingMode + ' | Route: ' + (state.routeSummary || 'No routed execution yet.');
        routeMetaHintEl.textContent = state.routeDetail || 'Task routing details will appear here.';
        restoreCheckpointButtonEl.title = state.latestCheckpoint
          ? ('Restore last checkpoint: ' + (state.latestCheckpoint.label || 'checkpoint'))
          : 'No checkpoint available yet';

        rebuildModelOptions();
        renderHistory();
        renderResearchPacks();
        updateButtons();
      }

      function renderTaskMeta() {
        const meta = formatTaskMeta(state.activeTask);
        taskMetaEl.textContent = meta;
        taskMetaEl.classList.toggle('hidden', !meta);
      }

      function rebuildModelOptions() {
        const values = [];

        if (state.selectedModel && !state.models.includes(state.selectedModel)) {
          values.push({ value: state.selectedModel, label: state.selectedModel + ' (configured)' });
        }

        for (const model of state.models) {
          values.push({ value: model, label: model });
        }

        if (!values.length) {
          values.push({ value: '', label: 'No models available' });
        }

        modelSelectEl.innerHTML = '';

        for (const item of values) {
          const option = document.createElement('option');
          option.value = item.value;
          option.textContent = item.label;
          modelSelectEl.appendChild(option);
        }

        modelSelectEl.value = state.selectedModel || values[0].value;
      }

      function updateButtons() {
        const activeModel = state.effectiveModel || state.selectedModel;
        const hasUsableModel = state.models.length > 0 || (state.connection.state === 'loading' && Boolean(activeModel));
        const canSend = hasUsableModel && state.connection.state !== 'offline';
        const latestUserPrompt = getLastMessageContent('user');
        const latestAssistantResponse = getLastMessageContent('assistant');
        let sendHint = 'Ctrl/Cmd + Enter to send';

        if (state.streaming) {
          sendHint = 'Generating response...';
        } else if (state.connection.state === 'offline') {
          sendHint = 'Ollama is offline. Start Ollama and refresh models.';
        } else if (!state.models.length && state.connection.state === 'warning') {
          sendHint = 'No Ollama models found. Pull a model, then refresh.';
        } else if (state.connection.state === 'loading') {
          sendHint = 'Checking Ollama and loading models...';
        } else if (state.modelFallbackActive && state.selectedModel && state.effectiveModel) {
          sendHint = 'Sending with ' + state.effectiveModel + ' because ' + state.selectedModel + ' is unavailable.';
        }

        sendButtonEl.disabled = state.streaming || !canSend;
        stopButtonEl.disabled = !state.streaming;
        retryButtonEl.disabled = state.streaming || !canSend || !latestUserPrompt;
        copyResponseButtonEl.disabled = state.streaming || !latestAssistantResponse;
        previewButtonEl.disabled = !state.hasAssistantResponse || state.streaming;
        applyButtonEl.disabled = (!state.hasAssistantResponse && !state.hasPendingPreview) || state.streaming;
        modelSelectEl.disabled = state.streaming || (!state.models.length && state.connection.state !== 'loading');
        refreshModelsButtonEl.disabled = state.streaming;
        newConversationButtonEl.disabled = state.streaming;
        topNewConversationButtonEl.disabled = state.streaming;
        composerNewButtonEl.disabled = state.streaming;
        restoreCheckpointButtonEl.disabled = state.streaming || !state.latestCheckpoint;
        restoreCheckpointButtonEl.classList.toggle('hidden', !state.latestCheckpoint);
        composerRestoreButtonEl.disabled = state.streaming || !state.latestCheckpoint;
        createResearchPackButtonEl.disabled = state.streaming;
        openResearchPackButtonEl.disabled = !state.activeResearchPack;
        clearResearchPackButtonEl.disabled = !state.activeResearchPack;
        quickCommandButtons.forEach(function (button) {
          button.disabled = state.streaming;
        });
        composerCommandButtons.forEach(function (button) {
          button.disabled = state.streaming;
        });
        composerRetryButtonEl.disabled = state.streaming || !canSend || !latestUserPrompt;
        composerCopyButtonEl.disabled = state.streaming || !latestAssistantResponse;
        composerPreviewButtonEl.disabled = !state.hasAssistantResponse || state.streaming;
        composerApplyButtonEl.disabled = (!state.hasAssistantResponse && !state.hasPendingPreview) || state.streaming;
        applyButtonEl.textContent = state.hasPendingPreview ? 'Accept' : 'Apply';
        previewButtonEl.textContent = state.hasPendingPreview ? 'Refresh Diff' : 'Diff';
        composerApplyButtonEl.textContent = state.hasPendingPreview ? 'Accept' : 'Apply';
        composerPreviewButtonEl.textContent = state.hasPendingPreview ? 'Refresh Diff' : 'Diff';
        composerHintTextEl.textContent = sendHint;
        sendButtonEl.title = canSend ? 'Send message (Ctrl/Cmd + Enter)' : sendHint;
        sendButtonEl.setAttribute('aria-label', sendButtonEl.title);

        if (state.streaming) {
          sendButtonEl.classList.add('hidden');
          stopButtonEl.classList.remove('hidden');
        } else {
          sendButtonEl.classList.remove('hidden');
          stopButtonEl.classList.add('hidden');
        }
      }

      function appendUserMessage(prompt) {
        state.messages.push({ role: 'user', content: prompt });
        renderMessages();
      }

      function startAssistantMessage() {
        clearAssistantBuffer();
        const lastMessage = state.messages[state.messages.length - 1];
        if (lastMessage?.role === 'assistant') {
          state.streaming = true;
          renderMessages();
          renderRuntime();
          return;
        }

        state.messages.push({ role: 'assistant', content: '' });
        state.streaming = true;
        renderMessages();
        renderRuntime();
      }

      function appendAssistantDelta(chunk) {
        if (!chunk) {
          return;
        }

        state.pendingAssistantDelta += chunk;
        scheduleAssistantFlush();
      }

      function getLastMessageContent(role) {
        for (let index = state.messages.length - 1; index >= 0; index -= 1) {
          const message = state.messages[index];
          if (message.role === role && typeof message.content === 'string' && message.content.trim()) {
            return message.content.trim();
          }
        }

        return '';
      }

      function pushActivityStep(text) {
        const normalized = String(text || '').trim();
        if (!normalized) {
          return;
        }

        if (state.activitySteps[state.activitySteps.length - 1] === normalized) {
          return;
        }

        state.activitySteps.push(normalized);
        if (state.activitySteps.length > 4) {
          state.activitySteps.shift();
        }
      }

      function scheduleAssistantFlush() {
        if (state.assistantFlushHandle) {
          return;
        }

        state.assistantFlushHandle = scheduleFrame(function () {
          state.assistantFlushHandle = 0;
          flushAssistantDelta();
        });
      }

      function flushAssistantDelta() {
        if (!state.pendingAssistantDelta) {
          return;
        }

        const lastMessage = state.messages[state.messages.length - 1];
        if (!lastMessage || lastMessage.role !== 'assistant') {
          state.messages.push({ role: 'assistant', content: '' });
          state.streaming = true;
        }

        state.messages[state.messages.length - 1].content += state.pendingAssistantDelta;
        state.pendingAssistantDelta = '';
        renderStreamingAssistantMessage();
      }

      function clearAssistantBuffer() {
        if (state.assistantFlushHandle) {
          cancelFrame(state.assistantFlushHandle);
          state.assistantFlushHandle = 0;
        }

        state.pendingAssistantDelta = '';
      }

      function schedulePromptWarmup() {
        clearTimeout(promptWarmupTimer);
        promptWarmupTimer = 0;

        const prompt = promptEl.value.trim();
        if (!prompt || state.streaming) {
          return;
        }

        promptWarmupTimer = setTimeout(function () {
          promptWarmupTimer = 0;
          vscode.postMessage({ type: 'promptChanged', prompt: prompt });
        }, 180);
      }

      function openDetails() {
        state.detailsOpen = true;
        detailsPageEl.classList.add('open');
        detailsPageEl.setAttribute('aria-hidden', 'false');
      }

      function closeDetails() {
        state.detailsOpen = false;
        detailsPageEl.classList.remove('open');
        detailsPageEl.setAttribute('aria-hidden', 'true');
      }

      function createMessageTools(messageContent) {
        const normalized = String(messageContent || '').trim();
        if (!normalized) {
          return null;
        }

        const tools = document.createElement('div');
        tools.className = 'message-tools';

        const copyButton = createMiniButton('Copy', function () {
          copyTextToClipboard(normalized, copyButton);
        }, 'message-tool');
        copyButton.title = 'Copy full assistant message';
        tools.appendChild(copyButton);

        return tools;
      }

      function attachCodeButtons(container) {
        container.querySelectorAll('pre').forEach(function (pre) {
          if (pre.querySelector('.code-actions')) {
            return;
          }

          const codeEl = pre.querySelector('code');
          const code = codeEl?.innerText ?? pre.innerText;
          const language = detectCodeLanguage(codeEl);
          const actions = document.createElement('div');
          actions.className = 'code-actions';

          const copyButton = createMiniButton('Copy', function () {
            copyTextToClipboard(code, copyButton);
          }, 'code-action');
          copyButton.title = 'Copy code block';
          actions.appendChild(copyButton);

          if (looksLikeCommandBlock(code, language)) {
            const runButton = createMiniButton('Run', function () {
              vscode.postMessage({ type: 'runAssistantCommand', command: code, language: language });
            }, 'code-action');
            runButton.title = 'Run this command in the integrated terminal';
            actions.appendChild(runButton);
          } else if (code.trim()) {
            const createFileButton = createMiniButton('New File', function () {
              vscode.postMessage({ type: 'createAssistantFile', snippet: code, language: language });
            }, 'code-action');
            createFileButton.title = 'Create a new file from this code block';
            actions.appendChild(createFileButton);

            const insertButton = createMiniButton('Insert', function () {
              vscode.postMessage({ type: 'insertAssistantSnippet', snippet: code, language: language });
            }, 'code-action');
            insertButton.title = 'Insert this code block into the active editor';
            actions.appendChild(insertButton);
          }

          pre.appendChild(actions);
        });
      }

      function createMiniButton(label, onClick, className) {
        const button = document.createElement('button');
        button.className = className;
        button.textContent = label;
        button.type = 'button';
        button.addEventListener('click', onClick);
        return button;
      }

      async function copyTextToClipboard(text, button) {
        await navigator.clipboard.writeText(String(text || ''));
        const originalLabel = button.textContent;
        button.textContent = 'Copied';
        setTimeout(function () {
          button.textContent = originalLabel;
        }, 1200);
      }

      function detectCodeLanguage(codeEl) {
        const className = codeEl?.className || '';
        const match = className.match(/language-([a-zA-Z0-9_-]+)/);
        return match ? match[1].toLowerCase() : '';
      }

      function looksLikeCommandBlock(code, language) {
        const normalizedLanguage = String(language || '').toLowerCase();
        if ([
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
        ].includes(normalizedLanguage)) {
          return true;
        }

        const lines = String(code || '')
          .split('\n')
          .map(function (line) { return line.trim(); })
          .filter(Boolean)
          .slice(0, 5);

        if (!lines.length) {
          return false;
        }

        return lines.every(function (line) {
          return /^(?:[$#]\s+\S+|PS>\s+\S+|(?:npm|pnpm|yarn|bun|npx|node|git|python|pip|cargo|go|docker|kubectl|make|cmake|uv)\b)/i.test(line);
        });
      }

      function createThinkingBubble() {
        const bubble = document.createElement('div');
        bubble.className = 'thinking-placeholder';

        const header = document.createElement('div');
        header.className = 'thinking-header';

        const dots = document.createElement('div');
        dots.className = 'thinking-dots';
        dots.innerHTML = '<span></span><span></span><span></span>';

        const title = document.createElement('span');
        title.textContent = 'Thinking';

        header.appendChild(dots);
        header.appendChild(title);

        const steps = document.createElement('div');
        steps.className = 'thinking-steps';

        const items = state.activitySteps.length
          ? state.activitySteps
          : [state.statusText || 'Generating response...'];

        items.forEach(function (item, index) {
          const step = document.createElement('div');
          step.className = 'thinking-step' + (index === items.length - 1 ? ' current' : '');
          step.textContent = item;
          steps.appendChild(step);
        });

        bubble.appendChild(header);
        bubble.appendChild(steps);
        const meta = formatTaskMeta(state.activeTask);
        if (meta) {
          const metaEl = document.createElement('div');
          metaEl.className = 'thinking-meta';
          metaEl.textContent = meta;
          bubble.appendChild(metaEl);
        }
        return bubble;
      }

      function sanitizeHtml(html) {
        const template = document.createElement('template');
        template.innerHTML = html;

        template.content.querySelectorAll('script, style, iframe, object, embed, link, meta').forEach(function (node) {
          node.remove();
        });

        template.content.querySelectorAll('*').forEach(function (node) {
          for (const attribute of [...node.attributes]) {
            const name = attribute.name.toLowerCase();
            const value = attribute.value;

            if (name.startsWith('on')) {
              node.removeAttribute(attribute.name);
              continue;
            }

            if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(value)) {
              node.removeAttribute(attribute.name);
            }
          }
        });

        return template.innerHTML;
      }

      function escapeHtml(value) {
        return String(value || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function connectionLabel(stateValue) {
        switch (stateValue) {
          case 'ready':
            return 'Online';
          case 'warning':
            return 'Check';
          case 'offline':
            return 'Offline';
          case 'loading':
          default:
            return 'Loading';
        }
      }

      function formatConversationMeta(thread) {
        const parts = [];
        if (thread.isDraft) {
          parts.push('Draft');
        }

        if (thread.messageCount) {
          parts.push(thread.messageCount + (thread.messageCount === 1 ? ' message' : ' messages'));
        }

        if (thread.updatedAt) {
          const timestamp = new Date(thread.updatedAt);
          if (!Number.isNaN(timestamp.getTime())) {
            parts.push(timestamp.toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit'
            }));
          }
        }

        return parts.join(' • ');
      }

      function formatResearchPackMeta(pack) {
        const parts = [];
        if (pack.fileCount) {
          parts.push(pack.fileCount + (pack.fileCount === 1 ? ' file' : ' files'));
        }

        if (pack.symbolCount) {
          parts.push(pack.symbolCount + ' symbols');
        }

        if (pack.createdAt) {
          const timestamp = new Date(pack.createdAt);
          if (!Number.isNaN(timestamp.getTime())) {
            parts.push(timestamp.toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit'
            }));
          }
        }

        return parts.join(' • ');
      }

      function formatTaskMeta(task) {
        if (!task || !task.startedAt) {
          return '';
        }

        const elapsedMs = Math.max(0, Date.now() - Number(task.startedAt));
        const parts = ['Elapsed ' + formatDuration(elapsedMs)];

        if (Number.isFinite(task.estimatedMs) && task.estimatedMs > 0) {
          const remainingMs = Math.max(0, Number(task.estimatedMs) - elapsedMs);
          parts.push(remainingMs > 0 ? ('ETA ' + formatDuration(remainingMs)) : 'ETA soon');
        }

        return parts.join(' • ');
      }

      function formatDuration(ms) {
        const totalSeconds = Math.max(0, Math.round(ms / 1000));
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
      }

      function syncTaskTicker() {
        if (state.activeTask && !taskTicker) {
          taskTicker = setInterval(function () {
            renderTaskMeta();
            if (state.streaming) {
              renderStreamingAssistantMessage();
            }
          }, 1000);
          return;
        }

        if (!state.activeTask && taskTicker) {
          clearInterval(taskTicker);
          taskTicker = 0;
          renderTaskMeta();
        }
      }

      function resizePrompt() {
        promptEl.style.height = 'auto';
        promptEl.style.height = Math.min(promptEl.scrollHeight, 220) + 'px';
      }

      function requestBootstrap() {
        if (state.bootstrapped || bootstrapAttempts >= 6) {
          return;
        }

        bootstrapAttempts += 1;
        vscode.postMessage({ type: 'ready' });
        clearTimeout(bootstrapRetryTimer);
        bootstrapRetryTimer = setTimeout(requestBootstrap, 400);
      }

      detailsButtonEl.addEventListener('click', function () {
        openDetails();
      });

      topNewConversationButtonEl.addEventListener('click', function () {
        if (!topNewConversationButtonEl.disabled) {
          vscode.postMessage({ type: 'newConversation' });
        }
      });

      composerNewButtonEl.addEventListener('click', function () {
        if (!composerNewButtonEl.disabled) {
          vscode.postMessage({ type: 'newConversation' });
        }
      });

      closeDetailsButtonEl.addEventListener('click', function () {
        closeDetails();
      });

      detailsPageEl.addEventListener('click', function (event) {
        if (event.target === detailsPageEl) {
          closeDetails();
        }
      });

      sendButtonEl.addEventListener('click', function () {
        const prompt = promptEl.value.trim();
        if (!prompt || state.streaming) {
          return;
        }

        clearTimeout(promptWarmupTimer);
        promptWarmupTimer = 0;
        vscode.postMessage({ type: 'chat', prompt: prompt });
        promptEl.value = '';
        resizePrompt();
      });

      stopButtonEl.addEventListener('click', function () {
        vscode.postMessage({ type: 'stop' });
      });

      retryButtonEl.addEventListener('click', function () {
        const prompt = getLastMessageContent('user');
        if (!prompt || retryButtonEl.disabled) {
          return;
        }

        vscode.postMessage({ type: 'chat', prompt: prompt });
      });

      composerRetryButtonEl.addEventListener('click', function () {
        if (!composerRetryButtonEl.disabled) {
          retryButtonEl.click();
        }
      });

      copyResponseButtonEl.addEventListener('click', async function () {
        const response = getLastMessageContent('assistant');
        if (!response || copyResponseButtonEl.disabled) {
          return;
        }

        await navigator.clipboard.writeText(response);
        const originalTitle = copyResponseButtonEl.title;
        const originalLabel = copyResponseButtonEl.getAttribute('aria-label');
        copyResponseButtonEl.title = 'Copied';
        copyResponseButtonEl.setAttribute('aria-label', 'Copied');
        setTimeout(function () {
          copyResponseButtonEl.title = originalTitle;
          copyResponseButtonEl.setAttribute('aria-label', originalLabel || originalTitle);
        }, 1200);
      });

      composerCopyButtonEl.addEventListener('click', function () {
        if (!composerCopyButtonEl.disabled) {
          copyResponseButtonEl.click();
        }
      });

      previewButtonEl.addEventListener('click', function () {
        if (!previewButtonEl.disabled) {
          vscode.postMessage({ type: 'previewLastResponse' });
        }
      });

      composerPreviewButtonEl.addEventListener('click', function () {
        if (!composerPreviewButtonEl.disabled) {
          previewButtonEl.click();
        }
      });

      applyButtonEl.addEventListener('click', function () {
        if (!applyButtonEl.disabled) {
          vscode.postMessage({ type: 'applyLastResponse' });
        }
      });

      composerApplyButtonEl.addEventListener('click', function () {
        if (!composerApplyButtonEl.disabled) {
          applyButtonEl.click();
        }
      });

      refreshModelsButtonEl.addEventListener('click', function () {
        vscode.postMessage({ type: 'refreshModels' });
      });

      newConversationButtonEl.addEventListener('click', function () {
        if (!newConversationButtonEl.disabled) {
          vscode.postMessage({ type: 'newConversation' });
        }
      });

      historyListEl.addEventListener('click', function (event) {
        const item = event.target.closest('[data-thread-id]');
        if (!item || item.disabled) {
          return;
        }

        vscode.postMessage({ type: 'switchConversation', threadId: item.dataset.threadId });
      });

      researchPackListEl.addEventListener('click', function (event) {
        const item = event.target.closest('[data-pack-id]');
        if (!item) {
          return;
        }

        vscode.postMessage({ type: 'pinResearchPack', packId: item.dataset.packId });
      });

      restoreCheckpointButtonEl.addEventListener('click', function () {
        if (!restoreCheckpointButtonEl.disabled) {
          vscode.postMessage({ type: 'restoreCheckpoint' });
        }
      });

      composerRestoreButtonEl.addEventListener('click', function () {
        if (!composerRestoreButtonEl.disabled) {
          restoreCheckpointButtonEl.click();
        }
      });

      createResearchPackButtonEl.addEventListener('click', function () {
        if (!createResearchPackButtonEl.disabled) {
          vscode.postMessage({ type: 'createResearchPack' });
        }
      });

      openResearchPackButtonEl.addEventListener('click', function () {
        if (!openResearchPackButtonEl.disabled) {
          vscode.postMessage({ type: 'openResearchPack' });
        }
      });

      clearResearchPackButtonEl.addEventListener('click', function () {
        if (!clearResearchPackButtonEl.disabled) {
          vscode.postMessage({ type: 'clearResearchPack' });
        }
      });

      quickCommandButtons.forEach(function (button) {
        button.addEventListener('click', function () {
          if (button.disabled || !button.dataset.commandId) {
            return;
          }

          vscode.postMessage({
            type: 'runCommand',
            commandId: button.dataset.commandId
          });
        });
      });

      composerCommandButtons.forEach(function (button) {
        button.addEventListener('click', function () {
          if (button.disabled || !button.dataset.commandId) {
            return;
          }

          vscode.postMessage({
            type: 'runCommand',
            commandId: button.dataset.commandId
          });
        });
      });

      modelSelectEl.addEventListener('change', function () {
        if (modelSelectEl.value) {
          vscode.postMessage({ type: 'selectModel', model: modelSelectEl.value });
        }
      });

      promptEl.addEventListener('input', function () {
        resizePrompt();
        schedulePromptWarmup();
      });

      promptEl.addEventListener('keydown', function (event) {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          sendButtonEl.click();
        }
      });

      window.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && state.detailsOpen) {
          closeDetails();
        }
      });

      window.addEventListener('message', function (event) {
        const message = event.data;

        switch (message.type) {
          case 'bootstrap':
            clearAssistantBuffer();
            state.bootstrapped = true;
            clearTimeout(bootstrapRetryTimer);
            bootstrapRetryTimer = 0;
            state.messages = message.messages;
            state.hasAssistantResponse = message.hasAssistantResponse;
            state.hasPendingPreview = Boolean(message.hasPendingPreview);
            state.streaming = message.isStreaming;
            state.activitySteps = [];
            state.models = message.models;
            state.selectedModel = message.selectedModel;
            state.effectiveModel = message.effectiveModel || message.selectedModel || '';
            state.modelFallbackActive = Boolean(message.modelFallbackActive);
            state.connection = message.connection;
            state.baseUrl = message.config.baseUrl;
            state.routeSummary = message.routeSummary;
            state.routeDetail = message.routeDetail || '';
            state.routingMode = message.routingMode;
            state.latestCheckpoint = message.latestCheckpoint || null;
            state.historyThreads = message.historyThreads || [];
            state.currentThreadId = message.currentThreadId || '';
            state.researchPacks = message.researchPacks || [];
            state.activeResearchPackId = message.activeResearchPackId || '';
            state.activeResearchPack = message.activeResearchPack || null;
            state.statusText = 'Ready.';
            contextEl.textContent = message.context;
            renderRuntime();
            renderMessages();
            resizePrompt();
            break;
          case 'runtimeState':
            state.hasAssistantResponse = message.hasAssistantResponse;
            state.hasPendingPreview = Boolean(message.hasPendingPreview);
            state.streaming = message.isStreaming;
            state.models = message.models;
            state.selectedModel = message.selectedModel;
            state.effectiveModel = message.effectiveModel || message.selectedModel || '';
            state.modelFallbackActive = Boolean(message.modelFallbackActive);
            state.connection = message.connection;
            state.baseUrl = message.config.baseUrl;
            state.routeSummary = message.routeSummary;
            state.routeDetail = message.routeDetail || '';
            state.routingMode = message.routingMode;
            state.latestCheckpoint = message.latestCheckpoint || null;
            state.historyThreads = message.historyThreads || [];
            state.currentThreadId = message.currentThreadId || '';
            state.researchPacks = message.researchPacks || [];
            state.activeResearchPackId = message.activeResearchPackId || '';
            state.activeResearchPack = message.activeResearchPack || null;
            renderRuntime();
            break;
          case 'context':
            contextEl.textContent = message.preview;
            break;
          case 'status':
            state.statusText = message.text;
            if (state.streaming) {
              pushActivityStep(message.text);
            }
            renderRuntime();
            if (state.streaming) {
              renderStreamingAssistantMessage();
            }
            break;
          case 'chatStarted':
            state.activitySteps = [];
            appendUserMessage(message.prompt);
            break;
          case 'assistantStart':
            state.hasAssistantResponse = false;
            clearAssistantBuffer();
            if (state.statusText) {
              pushActivityStep(state.statusText);
            }
            startAssistantMessage();
            break;
          case 'assistantDelta':
            appendAssistantDelta(message.text);
            break;
          case 'syncState':
            flushAssistantDelta();
            clearAssistantBuffer();
            state.messages = message.messages;
            state.hasAssistantResponse = message.hasAssistantResponse;
            state.hasPendingPreview = Boolean(message.hasPendingPreview);
            state.streaming = false;
            state.activitySteps = [];
            state.historyThreads = message.historyThreads || [];
            state.currentThreadId = message.currentThreadId || '';
            state.researchPacks = message.researchPacks || [];
            state.activeResearchPackId = message.activeResearchPackId || '';
            state.activeResearchPack = message.activeResearchPack || null;
            renderMessages();
            renderRuntime();
            break;
          case 'error':
            flushAssistantDelta();
            clearAssistantBuffer();
            state.streaming = false;
            state.hasPendingPreview = false;
            state.statusText = message.message;
            state.activitySteps = [];
            renderMessages();
            renderRuntime();
            break;
          case 'composerReset':
            promptEl.value = '';
            resizePrompt();
            if (message.closeDetails) {
              closeDetails();
            }
            if (message.focus) {
              promptEl.focus();
            }
            break;
          default:
            break;
        }
      });

      renderRuntime();
      updateButtons();
      resizePrompt();
      requestBootstrap();
    </script>
  </body>
</html>`;
}

function getNonce() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let value = '';

  for (let index = 0; index < 32; index += 1) {
    value += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  }

  return value;
}

module.exports = {
  getSidebarHtml
};
