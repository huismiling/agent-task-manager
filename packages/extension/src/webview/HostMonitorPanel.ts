import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { AgentTask, HostMetrics, HostStatus } from '@agent-hub/core';
import type { TaskManager } from '../taskManager.js';
import { TaskDetailPanel } from './TaskDetailPanel.js';

type MonitorInboundMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'switchHost'; hostId: string }
  | { type: 'setAutoRefresh'; enabled: boolean }
  | { type: 'openTask'; taskId: string };

export class HostMonitorPanel implements vscode.Disposable {
  private static readonly panels = new Map<string, HostMonitorPanel>();

  static openOrReveal(
    extensionUri: vscode.Uri,
    taskManager: TaskManager,
    host: HostStatus,
  ): HostMonitorPanel {
    const existing = HostMonitorPanel.panels.get(host.id);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.One);
      void existing.refreshMetrics();
      return existing;
    }

    const panel = vscode.window.createWebviewPanel(
      'agentHostMonitor',
      `Machine: ${host.name}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      },
    );

    const instance = new HostMonitorPanel(panel, extensionUri, taskManager, host.id);
    HostMonitorPanel.panels.set(host.id, instance);
    return instance;
  }

  private readonly disposables: vscode.Disposable[] = [];
  private pollTimer?: NodeJS.Timeout;
  private autoRefresh = true;
  private hostId: string;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly taskManager: TaskManager,
    initialHostId: string,
  ) {
    this.hostId = initialHostId;
    this.panel.webview.html = this.renderHtml();

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((msg: MonitorInboundMessage) => {
        void this.handleMessage(msg);
      }),
      this.taskManager.onDidChange((ev) => {
        if (
          ev.type === 'event' &&
          ev.event?.type === 'host_metrics' &&
          ev.event.hostId === this.hostId
        ) {
          this.postState(ev.event.metrics);
        }
      }),
    );

    this.startPolling();
  }

  private startPolling(): void {
    this.stopPolling();
    if (!this.autoRefresh) return;
    this.pollTimer = setInterval(() => {
      if (this.panel.visible) {
        void this.refreshMetrics();
      }
    }, 5000);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  async refreshMetrics(): Promise<void> {
    const metrics = await this.taskManager.getHostMetrics(this.hostId);
    this.postState(metrics);
  }

  private postState(metrics: HostMetrics | null): void {
    const hosts = this.taskManager.getHostStatuses();
    const currentHost = hosts.find((h) => h.id === this.hostId);
    const effectiveMetrics = metrics ?? currentHost?.metrics ?? null;
    const tasks: AgentTask[] = this.taskManager.getTasksForHost(this.hostId);

    if (currentHost) {
      this.panel.title = `Machine: ${currentHost.name}`;
    }

    void this.panel.webview.postMessage({
      type: 'monitorState',
      hostId: this.hostId,
      host: currentHost ?? null,
      hosts,
      metrics: effectiveMetrics,
      tasks,
      autoRefresh: this.autoRefresh,
    });
  }

  private async handleMessage(msg: MonitorInboundMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        await this.refreshMetrics();
        return;

      case 'switchHost': {
        if (!msg.hostId || msg.hostId === this.hostId) return;
        HostMonitorPanel.panels.delete(this.hostId);
        this.hostId = msg.hostId;
        HostMonitorPanel.panels.set(this.hostId, this);
        await this.refreshMetrics();
        return;
      }

      case 'setAutoRefresh':
        this.autoRefresh = Boolean(msg.enabled);
        if (this.autoRefresh) {
          this.startPolling();
        } else {
          this.stopPolling();
        }
        return;

      case 'openTask': {
        const task = this.taskManager.getTask(msg.taskId);
        if (task) {
          TaskDetailPanel.openOrReveal(this.extensionUri, this.taskManager, task);
        }
        return;
      }
    }
  }

  private renderHtml(): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'monitor.js'),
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
  <title>Machine Resource Monitor</title>
</head>
<body>
  <div id="monitor-app">
    <div class="loading">Collecting CPU / Memory / GPU metrics...</div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.stopPolling();
    HostMonitorPanel.panels.delete(this.hostId);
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
