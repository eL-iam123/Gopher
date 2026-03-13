const vscode = require('vscode');
const { buildTerminalDebugPrompt, detectTerminalFailure, trimTerminalOutput } = require('./shared');

class TerminalFailureMonitor {
  constructor({ onDebug, outputChannel }) {
    this.onDebug = onDebug;
    this.outputChannel = outputChannel;
    this.executionState = new Map();
    this.failuresByTerminal = new Map();
    this.latestFailure = null;
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 80);
    this.statusBarItem.name = 'Gopher Terminal Debug';
    this.statusBarItem.text = '$(debug) Debug with Gopher';
    this.statusBarItem.tooltip = 'Send the latest detected terminal failure to Gopher';
    this.statusBarItem.command = 'ollamaCodingAgent.debugTerminal';
    this.statusBarItem.hide();

    this.disposables = [this.statusBarItem];

    if (typeof vscode.window.onDidStartTerminalShellExecution === 'function'
      && typeof vscode.window.onDidEndTerminalShellExecution === 'function') {
      this.disposables.push(
        vscode.window.onDidStartTerminalShellExecution((event) => {
          void this.handleExecutionStart(event);
        }),
        vscode.window.onDidEndTerminalShellExecution((event) => {
          this.handleExecutionEnd(event);
        }),
        vscode.window.onDidChangeActiveTerminal(() => {
          this.updateStatusBar();
        }),
        vscode.window.onDidCloseTerminal((terminal) => {
          this.failuresByTerminal.delete(terminal);
          if (this.latestFailure?.terminal === terminal) {
            this.latestFailure = getLastFailure(this.failuresByTerminal);
          }
          this.updateStatusBar();
        })
      );
    } else {
      this.outputChannel.appendLine(
        `[${new Date().toISOString()}] terminal-debug: shell execution API is unavailable in this VS Code build.`
      );
    }
  }

  dispose() {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  async debugLatestFailure() {
    const failure = this.getActiveFailure() || this.latestFailure;
    if (!failure) {
      void vscode.window.showInformationMessage(
        'No recent terminal failure was captured. Run a failing command in a shell-integrated terminal first.'
      );
      return;
    }

    await this.onDebug?.(buildTerminalDebugPrompt(failure), failure);
  }

  async handleExecutionStart(event) {
    const record = {
      terminal: event.terminal,
      command: getCommandText(event.execution.commandLine),
      cwd: getCwdText(event.execution.cwd),
      output: ''
    };

    this.executionState.set(event.execution, record);

    try {
      for await (const chunk of event.execution.read()) {
        record.output = trimTerminalOutput(`${record.output}${chunk}`, 16000);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown terminal read error.';
      this.outputChannel.appendLine(`[${new Date().toISOString()}] terminal-debug: ${message}`);
    }
  }

  handleExecutionEnd(event) {
    const record = this.executionState.get(event.execution) || {
      terminal: event.terminal,
      command: getCommandText(event.execution.commandLine),
      cwd: getCwdText(event.execution.cwd),
      output: ''
    };

    this.executionState.delete(event.execution);

    const analysis = detectTerminalFailure({
      command: record.command,
      output: record.output,
      exitCode: event.exitCode
    });

    if (!analysis.isFailure) {
      this.failuresByTerminal.delete(record.terminal);
      if (this.latestFailure?.terminal === record.terminal) {
        this.latestFailure = getLastFailure(this.failuresByTerminal);
      }
      this.updateStatusBar();
      return;
    }

    const failure = {
      terminal: record.terminal,
      command: analysis.command,
      cwd: record.cwd,
      exitCode: analysis.exitCode,
      output: analysis.output
    };

    this.failuresByTerminal.set(record.terminal, failure);
    this.latestFailure = failure;
    this.updateStatusBar();
  }

  getActiveFailure() {
    const terminal = vscode.window.activeTerminal;
    if (!terminal) {
      return null;
    }

    return this.failuresByTerminal.get(terminal) || null;
  }

  getLatestFailure() {
    const failure = this.getActiveFailure() || this.latestFailure;
    if (!failure) {
      return null;
    }

    return {
      command: failure.command,
      cwd: failure.cwd,
      exitCode: failure.exitCode,
      output: failure.output
    };
  }

  updateStatusBar() {
    const failure = this.getActiveFailure() || this.latestFailure;
    if (!failure) {
      this.statusBarItem.hide();
      return;
    }

    const label = failure.command || 'recent failure';
    this.statusBarItem.tooltip = `Debug with Gopher: ${label}`;
    this.statusBarItem.show();
  }
}

function getCommandText(commandLine) {
  if (!commandLine) {
    return '';
  }

  if (typeof commandLine === 'string') {
    return commandLine;
  }

  if (typeof commandLine.value === 'string') {
    return commandLine.value;
  }

  return '';
}

function getCwdText(cwd) {
  if (!cwd) {
    return '';
  }

  if (typeof cwd === 'string') {
    return cwd;
  }

  if (cwd.fsPath) {
    return cwd.fsPath;
  }

  return '';
}

function getLastFailure(failuresByTerminal) {
  const failures = [...failuresByTerminal.values()];
  return failures.length ? failures[failures.length - 1] : null;
}

module.exports = {
  TerminalFailureMonitor
};
