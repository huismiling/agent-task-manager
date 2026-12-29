import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  exportTaskToMarkdown,
  type AgentInfo,
  type AgentTask,
  type TaskDetail,
  type WorkLogEntry,
} from '@agent-hub/core';
import type { TaskManager } from '../taskManager.js';
import {
  DocumentPreviewPanel,
  isAutoPreviewableFile,
  isPreviewableFile,
} from './DocumentPreviewPanel.js';

type WebviewInboundMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'resumeTerminal'; model?: string; sessionOptions?: Record<string, string> }
  | {
      type: 'continueTask';
      prompt: string;
      mode: 'headless' | 'interactive';
      model?: string;
      sessionOptions?: Record<string, string>;
    }
  | { type: 'switchModel'; model: string; sessionOptions?: Record<string, string> }
  | { type: 'stopTask' }
  | { type: 'exportMarkdown' }
  | { type: 'regenerateTitle' }
  | {
      type: 'openFile';
      filePath: string;
      line?: number;
      endLine?: number;
      column?: number;
      forceEditor?: boolean;
      forcePreview?: boolean;
    }
  | { type: 'openExternalFile'; filePath: string }
  | { type: 'revealFile'; filePath: string }
  | { type: 'copyFilePath'; filePath: string }
  | { type: 'openTaskById'; taskId: string }
  | {
      type: 'takeoverTask';
      targetAdapterId: string;
      targetModel?: string;
      sessionOptions?: Record<string, string>;
      stopSource: boolean;
      executeLocally: boolean;
      mode: 'interactive' | 'headless';
      additionalInstruction?: string;
    };

export class TaskDetailPanel implements vscode.Disposable {
  private static readonly panels = new Map<string, TaskDetailPanel>();

  static openOrReveal(
    extensionUri: vscode.Uri,
    taskManager: TaskManager,
    task: AgentTask,
  ): TaskDetailPanel {
    const existing = TaskDetailPanel.panels.get(task.id);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.One);
      void existing.loadAndSend();
      return existing;
    }

    const panel = vscode.window.createWebviewPanel(
      'agentTaskDetail',
      `${task.agentName}: ${task.title}`.slice(0, 48),
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      },
    );

    const instance = new TaskDetailPanel(panel, extensionUri, taskManager, task.id);
    TaskDetailPanel.panels.set(task.id, instance);
    return instance;
  }

  private readonly disposables: vscode.Disposable[] = [];

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly taskManager: TaskManager,
    private readonly taskId: string,
  ) {
    this.panel.webview.html = this.renderHtml();

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((msg: WebviewInboundMessage) => {
        void this.handleMessage(msg);
      }),
      this.taskManager.onDidChange((ev) => {
        if (ev.type === 'event' && ev.event) {
          if (ev.event.type === 'log_chunk' && ev.event.taskId === this.taskId) {
            void this.panel.webview.postMessage({
              type: 'appendLog',
              entry: ev.event.entry satisfies WorkLogEntry,
            });
          } else if (ev.event.type === 'task_status' && ev.event.taskId === this.taskId) {
            void this.panel.webview.postMessage({
              type: 'statusChanged',
              status: ev.event.status,
              pid: ev.event.pid,
              message: ev.event.message,
            });
          }
        } else if (ev.type === 'tasks_changed') {
          const updated = this.taskManager.getTask(this.taskId);
          if (updated) {
            this.panel.title = `${updated.agentName}: ${updated.title}`.slice(0, 48);
            void this.panel.webview.postMessage({
              type: 'titleUpdated',
              title: updated.title,
            });
          }
        }
      }),
    );
  }

  async loadAndSend(): Promise<void> {
    const detail = await this.taskManager.getTaskDetail(this.taskId);
    const agents: AgentInfo[] = this.taskManager.getAgents();
    if (!detail) {
      void this.panel.webview.postMessage({
        type: 'error',
        message: 'Task detail could not be loaded (task may have been removed or host disconnected).',
      });
      return;
    }

    const fileItems = this.buildFileItems(detail);
    this.panel.title = `${detail.task.agentName}: ${detail.task.title}`.slice(0, 48);
    void this.panel.webview.postMessage({
      type: 'taskDetail',
      detail: detail satisfies TaskDetail,
      agents,
      fileItems,
    });
  }

  private buildFileItems(detail: TaskDetail): Array<{
    path: string;
    mtimeMs?: number;
    lastTouchedMs?: number;
  }> {
    const touchedMap = new Map<string, number>();
    for (const f of detail.task.modifiedFiles ?? []) {
      if (!touchedMap.has(f)) touchedMap.set(f, 0);
    }
    for (const entry of detail.logs) {
      const ts = Date.parse(entry.timestamp);
      const validTs = Number.isFinite(ts) ? ts : 0;
      for (const f of entry.files ?? []) {
        const prev = touchedMap.get(f) ?? 0;
        if (validTs >= prev) touchedMap.set(f, validTs);
      }
    }

    const isLocal = detail.task.hostKind === 'local';
    const items: Array<{ path: string; mtimeMs?: number; lastTouchedMs?: number }> = [];
    for (const [filePath, lastTouchedMs] of touchedMap.entries()) {
      let mtimeMs: number | undefined;
      const resolved = isLocal ? this.resolveLocalFilePath(filePath) : null;
      if (resolved) {
        try {
          mtimeMs = fs.statSync(resolved).mtimeMs;
        } catch {
          // ignore unreadable/deleted file
        }
      }
      items.push({
        path: filePath,
        mtimeMs,
        lastTouchedMs: lastTouchedMs > 0 ? lastTouchedMs : undefined,
      });
    }
    return items;
  }

  private async handleMessage(msg: WebviewInboundMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        await this.loadAndSend();
        return;

      case 'resumeTerminal':
        await this.taskManager.resumeInTerminal(this.taskId, msg.model, msg.sessionOptions);
        return;

      case 'continueTask': {
        const res = await this.taskManager.continueTask(this.taskId, {
          prompt: msg.prompt,
          mode: msg.mode,
          model: msg.model,
          sessionOptions: msg.sessionOptions,
        });
        void this.panel.webview.postMessage({
          type: 'toast',
          level: res.started ? 'info' : 'error',
          message: res.started
            ? res.mode === 'interactive'
              ? 'Opened terminal session.'
              : res.output ||
                `Continued task (PID ${res.pid ?? 'remote'}). Streaming output...`
            : res.error || 'Failed to continue task.',
        });
        if (res.started && res.mode === 'headless' && res.remoteSession) {
          setTimeout(() => void this.loadAndSend(), 2500);
          setTimeout(() => void this.loadAndSend(), 6500);
        }
        return;
      }

      case 'switchModel': {
        const res = await this.taskManager.switchModel(
          this.taskId,
          msg.model,
          msg.sessionOptions,
        );
        void this.panel.webview.postMessage({
          type: 'toast',
          level: res.success ? 'info' : 'error',
          message: res.message,
        });
        if (res.success) {
          await this.loadAndSend();
        }
        return;
      }

      case 'takeoverTask': {
        const res = await this.taskManager.takeoverTask(this.taskId, {
          targetAdapterId: msg.targetAdapterId,
          targetModel: msg.targetModel,
          sessionOptions: msg.sessionOptions,
          stopSource: msg.stopSource,
          executeLocally: msg.executeLocally,
          mode: msg.mode,
          additionalInstruction: msg.additionalInstruction,
        });
        void this.panel.webview.postMessage({
          type: 'toast',
          level: res.started ? 'info' : 'error',
          message: res.started
            ? `Takeover launched (${res.command?.displayCommand.slice(0, 80) ?? 'started'})`
            : res.error || 'Takeover failed.',
        });
        return;
      }

      case 'stopTask': {
        const stopped = await this.taskManager.stopTask(this.taskId);
        void this.panel.webview.postMessage({
          type: 'toast',
          level: stopped ? 'info' : 'error',
          message: stopped ? 'Sent stop signal to agent task.' : 'No running process found to stop.',
        });
        await this.loadAndSend();
        return;
      }

      case 'regenerateTitle': {
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'info',
          message: 'Generating concise title with small model...',
        });
        const newTitle = await this.taskManager.regenerateTaskTitle(this.taskId);
        void this.panel.webview.postMessage({
          type: 'toast',
          level: newTitle ? 'info' : 'error',
          message: newTitle
            ? `Title updated: ${newTitle}`
            : 'Failed to generate title (check small-model CLI / API settings).',
        });
        if (newTitle) {
          await this.loadAndSend();
        }
        return;
      }

      case 'exportMarkdown': {
        const detail = await this.taskManager.getTaskDetail(this.taskId);
        if (!detail) return;
        const md = exportTaskToMarkdown(detail.task, detail.logs);
        const doc = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: md,
        });
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
        return;
      }

      case 'openFile': {
        await this.openFileReference(
          msg.filePath,
          msg.line,
          msg.endLine,
          msg.column,
          msg.forceEditor,
          msg.forcePreview,
        );
        return;
      }

      case 'openExternalFile': {
        await this.openExternalFileReference(msg.filePath);
        return;
      }

      case 'revealFile': {
        await this.revealFileInManager(msg.filePath);
        return;
      }

      case 'copyFilePath': {
        await this.copyFilePathToClipboard(msg.filePath);
        return;
      }

      case 'openTaskById': {
        const target = this.taskManager.getTask(msg.taskId);
        if (target) {
          TaskDetailPanel.openOrReveal(this.extensionUri, this.taskManager, target);
        }
        return;
      }
    }
  }

  private async openFileReference(
    rawPath: string,
    line?: number,
    endLine?: number,
    column?: number,
    forceEditor = false,
    forcePreview = false,
  ): Promise<void> {
    const parsed = parsePathAndRange(rawPath, line, endLine, column);
    const task = this.taskManager.getTask(this.taskId);
    let resolved: string | null = null;
    let displayPath: string | undefined;

    if (task && task.hostKind !== 'local') {
      const remoteTarget = this.normalizeRemoteFilePath(parsed.filePath, task);
      void this.panel.webview.postMessage({
        type: 'toast',
        level: 'info',
        message: `Fetching ${path.posix.basename(remoteTarget) || remoteTarget} from ${task.hostName}...`,
      });
      const fetched = await this.taskManager.fetchRemoteFileToLocalCache(
        task.hostId,
        remoteTarget,
        task.cwd,
      );
      if (!fetched.ok || !fetched.localPath) {
        if (fetched.isDirectory && fetched.remotePath) {
          await vscode.env.clipboard.writeText(fetched.remotePath);
          void this.panel.webview.postMessage({
            type: 'toast',
            level: 'info',
            message: `Remote directory on ${task.hostName}: ${fetched.remotePath} (path copied)`,
          });
          return;
        }
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: fetched.error || `Remote file not found on ${task.hostName}: ${remoteTarget}`,
        });
        return;
      }
      resolved = fetched.localPath;
      displayPath = `${task.hostName}:${fetched.remotePath ?? remoteTarget}`;
    } else {
      resolved = this.resolveLocalFilePath(parsed.filePath);
      if (!resolved) {
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: `File not found locally: ${parsed.filePath}`,
        });
        return;
      }
      displayPath = resolved;
    }

    const uri = vscode.Uri.file(resolved);
    const ext = path.extname(resolved).toLowerCase();

    // Open rich documents (HTML, Markdown, CSV/TSV, Images, SVG, PDF, DOCX, XLSX, PPTX,
    // and on-demand JSON/JSONL/XML/Diff) in our built-in DocumentPreviewPanel so files outside
    // the workspace or from remote SSH hosts never hit VS Code's trusted-folder restrictions.
    const shouldPreview =
      !forceEditor &&
      parsed.line === undefined &&
      (forcePreview ? isPreviewableFile(resolved) : isAutoPreviewableFile(resolved));

    if (shouldPreview) {
      try {
        await DocumentPreviewPanel.openOrReveal(resolved, displayPath);
        return;
      } catch {
        // Fall through to text editor / external app if preview fails
      }
    }

    try {
      if (parsed.line === undefined && (ext === '.html' || ext === '.htm')) {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          uri,
          'default',
          vscode.ViewColumn.Beside,
        );
        return;
      }
      const doc = await vscode.workspace.openTextDocument(uri);
      const startLine = parsed.line ? Math.max(0, parsed.line - 1) : undefined;
      const startCol = parsed.column ? Math.max(0, parsed.column - 1) : 0;
      const stopLine = parsed.endLine
        ? Math.max(startLine ?? 0, parsed.endLine - 1)
        : startLine;

      const selection =
        startLine !== undefined
          ? new vscode.Range(startLine, startCol, stopLine ?? startLine, startCol)
          : undefined;

      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        selection,
        preserveFocus: false,
      });
    } catch {
      try {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          uri,
          'default',
          vscode.ViewColumn.Beside,
        );
      } catch {
        try {
          await vscode.commands.executeCommand('vscode.open', uri, vscode.ViewColumn.Beside);
        } catch {
          await vscode.env.openExternal(uri);
        }
      }
    }
  }

  private async openExternalFileReference(rawPath: string): Promise<void> {
    const parsed = parsePathAndRange(rawPath);
    const task = this.taskManager.getTask(this.taskId);
    let resolved: string | null = null;

    if (task && task.hostKind !== 'local') {
      const remoteTarget = this.normalizeRemoteFilePath(parsed.filePath, task);
      const fetched = await this.taskManager.fetchRemoteFileToLocalCache(
        task.hostId,
        remoteTarget,
        task.cwd,
      );
      if (!fetched.ok || !fetched.localPath) {
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: fetched.error || `Remote file not found on ${task.hostName}: ${remoteTarget}`,
        });
        return;
      }
      resolved = fetched.localPath;
    } else {
      resolved = this.resolveLocalFilePath(parsed.filePath);
      if (!resolved) {
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: `File not found locally: ${parsed.filePath}`,
        });
        return;
      }
    }

    await vscode.env.openExternal(vscode.Uri.file(resolved));
  }

  private async revealFileInManager(rawPath: string): Promise<void> {
    const parsed = parsePathAndRange(rawPath);
    const task = this.taskManager.getTask(this.taskId);
    let resolved: string | null = null;

    if (task && task.hostKind !== 'local') {
      const remoteTarget = this.normalizeRemoteFilePath(parsed.filePath, task);
      const fetched = await this.taskManager.fetchRemoteFileToLocalCache(
        task.hostId,
        remoteTarget,
        task.cwd,
      );
      if (!fetched.ok || !fetched.localPath) {
        if (fetched.isDirectory && fetched.remotePath) {
          await vscode.env.clipboard.writeText(fetched.remotePath);
          void this.panel.webview.postMessage({
            type: 'toast',
            level: 'info',
            message: `Remote directory on ${task.hostName}: ${fetched.remotePath} (path copied)`,
          });
          return;
        }
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: fetched.error || `Remote file not found on ${task.hostName}: ${remoteTarget}`,
        });
        return;
      }
      resolved = fetched.localPath;
      void this.panel.webview.postMessage({
        type: 'toast',
        level: 'info',
        message: `Downloaded from ${task.hostName} to local cache and revealed in File Manager.`,
      });
    } else {
      resolved = this.resolveLocalFilePath(parsed.filePath);
      if (!resolved) {
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: `File not found locally: ${parsed.filePath}`,
        });
        return;
      }
    }

    const uri = vscode.Uri.file(resolved);
    try {
      await vscode.commands.executeCommand('revealFileInOS', uri);
    } catch {
      try {
        const stat = fs.statSync(resolved);
        const dirUri = vscode.Uri.file(stat.isDirectory() ? resolved : path.dirname(resolved));
        await vscode.env.openExternal(dirUri);
      } catch {
        void this.panel.webview.postMessage({
          type: 'toast',
          level: 'error',
          message: `Cannot reveal in file manager: ${resolved}`,
        });
      }
    }
  }

  private async copyFilePathToClipboard(rawPath: string): Promise<void> {
    const parsed = parsePathAndRange(rawPath);
    const task = this.taskManager.getTask(this.taskId);
    const resolved =
      task && task.hostKind !== 'local'
        ? this.normalizeRemoteFilePath(parsed.filePath, task)
        : this.resolveLocalFilePath(parsed.filePath) ?? parsed.filePath;
    await vscode.env.clipboard.writeText(resolved);
    void this.panel.webview.postMessage({
      type: 'toast',
      level: 'info',
      message: `Copied path: ${resolved}`,
    });
  }

  private normalizeRemoteFilePath(inputPath: string, task: AgentTask): string {
    let p = inputPath.trim();
    if (p.startsWith('file://')) {
      try {
        p = decodeURIComponent(new URL(p).pathname);
      } catch {
        p = decodeURIComponent(p.replace(/^file:\/\//, ''));
      }
    }
    if (p.startsWith('/') || p === '~' || p.startsWith('~/')) {
      return p;
    }
    const normalizedNeedle = p.replace(/^\.\//, '');
    for (const known of task.modifiedFiles ?? []) {
      if (known === normalizedNeedle || known.endsWith(`/${normalizedNeedle}`)) {
        return known;
      }
    }
    if (task.cwd && task.cwd.startsWith('/')) {
      return path.posix.resolve(task.cwd, p);
    }
    return p;
  }

  private resolveLocalFilePath(inputPath: string): string | null {
    let p = inputPath.trim();
    if (!p) return null;
    if (p.startsWith('file://')) {
      try {
        p = decodeURIComponent(new URL(p).pathname);
      } catch {
        p = decodeURIComponent(p.replace(/^file:\/\//, ''));
      }
    }
    if (p === '~') p = os.homedir();
    else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));

    if (path.isAbsolute(p) && fs.existsSync(p)) {
      return p;
    }

    const task = this.taskManager.getTask(this.taskId);
    const candidates: string[] = [];
    if (task?.cwd) {
      candidates.push(path.resolve(task.cwd, p));
      candidates.push(path.resolve(path.dirname(task.cwd), p));
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      candidates.push(path.resolve(folder.uri.fsPath, p));
    }

    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }

    // Fallback: match suffix against task's known modified/touched files (e.g. `types.ts` -> `/abs/.../types.ts`)
    const normalizedNeedle = p.replace(/^\.\//, '');
    for (const known of task?.modifiedFiles ?? []) {
      if (
        (known === normalizedNeedle || known.endsWith(`/${normalizedNeedle}`)) &&
        fs.existsSync(known)
      ) {
        return known;
      }
    }

    return null;
  }

  private renderHtml(): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'app.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'styles.css'),
    );
    const nonce = crypto.randomBytes(16).toString('hex');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Agent Task Worklog</title>
</head>
<body>
  <div id="app">
    <div class="loading">Loading agent task worklog...</div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    TaskDetailPanel.panels.delete(this.taskId);
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
    try {
      this.panel.dispose();
    } catch {
      // already disposed
    }
  }
}

function parsePathAndRange(
  raw: string,
  line?: number,
  endLine?: number,
  column?: number,
): { filePath: string; line?: number; endLine?: number; column?: number } {
  let filePath = raw.trim();
  let l = line;
  let el = endLine;
  let col = column;

  // Handle #L10-L20 or #L10
  const hashMatch = filePath.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    filePath = filePath.slice(0, hashMatch.index);
    if (l === undefined) l = Number(hashMatch[1]);
    if (el === undefined && hashMatch[2]) el = Number(hashMatch[2]);
  }

  // Handle :10:5 or :10
  const colonMatch = filePath.match(/:(\d+)(?::(\d+))?$/);
  if (colonMatch && !filePath.startsWith('file://')) {
    filePath = filePath.slice(0, colonMatch.index);
    if (l === undefined) l = Number(colonMatch[1]);
    if (col === undefined && colonMatch[2]) col = Number(colonMatch[2]);
  }

  return { filePath, line: l, endLine: el, column: col };
}
