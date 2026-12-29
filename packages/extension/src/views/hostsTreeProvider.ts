import * as vscode from 'vscode';
import {
  formatBytesCompact,
  formatHostMetricsCompact,
  type GpuDeviceMetrics,
  type HostStatus,
} from '@agent-hub/core';
import type { TaskManager } from '../taskManager.js';

export class HostTreeItem extends vscode.TreeItem {
  constructor(public readonly host: HostStatus) {
    super(
      host.name,
      host.metrics
        ? host.kind === 'local'
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    this.id = host.id;
    const metricsSummary = formatHostMetricsCompact(host.metrics);
    const fallbackStatus = host.connected
      ? `${host.runningCount} running / ${host.taskCount} tasks`
      : `Disconnected${host.error ? ` (${host.error.slice(0, 40)})` : ''}`;
    this.description = metricsSummary
      ? `${host.kind} · ${metricsSummary}`
      : `${host.kind} · ${fallbackStatus}`;
    this.contextValue = host.kind === 'local' ? 'host:local' : 'host:remote';
    this.iconPath = new vscode.ThemeIcon(
      host.kind === 'local' ? 'device-desktop' : host.kind === 'ssh' ? 'remote' : 'cloud',
      host.connected
        ? new vscode.ThemeColor('charts.green')
        : new vscode.ThemeColor('charts.red'),
    );

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${host.name}** (\`${host.kind}\`)\n\n`);
    md.appendMarkdown(`- **Endpoint**: \`${host.endpoint ?? '-'}\`\n`);
    md.appendMarkdown(`- **Connected**: ${host.connected ? 'Yes' : 'No'}\n`);
    md.appendMarkdown(`- **Tasks**: ${host.taskCount} (${host.runningCount} running)\n`);
    if (host.metrics) {
      const m = host.metrics;
      md.appendMarkdown(`- **CPU**: ${m.cpu.usagePercent}% (${m.cpu.model}, ${m.cpu.cores} cores)\n`);
      md.appendMarkdown(
        `- **Memory**: ${formatBytesCompact(m.memory.usedBytes)} / ${formatBytesCompact(m.memory.totalBytes)} (${m.memory.usagePercent}%)\n`,
      );
      if (m.gpus.length > 0) {
        md.appendMarkdown(`- **GPUs / Accelerators**: ${m.gpus.length}\n`);
      }
    }
    if (host.lastSyncAt) {
      md.appendMarkdown(`- **Last Sync**: ${new Date(host.lastSyncAt).toLocaleString()}\n`);
    }
    if (host.error) {
      md.appendMarkdown(`- **Error**: ${host.error}\n`);
    }
    this.tooltip = md;
  }
}

class GpuGroupTreeItem extends vscode.TreeItem {
  constructor(
    public readonly host: HostStatus,
    public readonly gpus: GpuDeviceMetrics[],
  ) {
    const utils = gpus
      .map((g) => g.utilizationPercent)
      .filter((u): u is number => u !== undefined);
    const avg =
      utils.length > 0
        ? Math.round(utils.reduce((a, b) => a + b, 0) / utils.length)
        : undefined;
    const vendors = Array.from(new Set(gpus.map((g) => g.vendorLabel))).join(', ');
    super(`GPUs (${gpus.length}× ${vendors})`, vscode.TreeItemCollapsibleState.Collapsed);
    this.description = avg !== undefined ? `avg ${avg}% util` : undefined;
    this.iconPath = new vscode.ThemeIcon('circuit-board', usageColor(avg));
    this.command = {
      command: 'agentTaskManager.openHostMonitor',
      title: 'Open Machine Monitor',
      arguments: [host],
    };
  }
}

class HostMetricTreeItem extends vscode.TreeItem {
  constructor(
    host: HostStatus,
    label: string,
    description: string,
    iconId: string,
    usagePercent?: number,
    tooltip?: string,
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(iconId, usageColor(usagePercent));
    if (tooltip) this.tooltip = tooltip;
    this.command = {
      command: 'agentTaskManager.openHostMonitor',
      title: 'Open Machine Monitor',
      arguments: [host],
    };
  }
}

export type HostsTreeElement = HostTreeItem | GpuGroupTreeItem | HostMetricTreeItem;

export class HostsTreeProvider implements vscode.TreeDataProvider<HostsTreeElement> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<HostsTreeElement | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly taskManager: TaskManager) {
    this.taskManager.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: HostsTreeElement): vscode.TreeItem {
    return element;
  }

  getChildren(element?: HostsTreeElement): HostsTreeElement[] {
    if (element instanceof GpuGroupTreeItem) {
      return element.gpus.map((gpu) => makeGpuTreeItem(element.host, gpu));
    }

    if (element instanceof HostTreeItem) {
      const m = element.host.metrics;
      if (!m) return [];

      const items: HostsTreeElement[] = [];

      const loadStr =
        m.cpu.loadAvg1m !== undefined ? ` · load ${m.cpu.loadAvg1m}` : '';
      items.push(
        new HostMetricTreeItem(
          element.host,
          `CPU ${m.cpu.usagePercent}%`,
          `${m.cpu.model} (${m.cpu.cores}c)${loadStr}`,
          'dashboard',
          m.cpu.usagePercent,
          `CPU: ${m.cpu.model}\nCores: ${m.cpu.cores}\nUsage: ${m.cpu.usagePercent}%`,
        ),
      );

      items.push(
        new HostMetricTreeItem(
          element.host,
          `Memory ${m.memory.usagePercent}%`,
          `${formatBytesCompact(m.memory.usedBytes)} / ${formatBytesCompact(m.memory.totalBytes)}`,
          'server',
          m.memory.usagePercent,
          `Memory: ${formatBytesCompact(m.memory.usedBytes)} used / ${formatBytesCompact(m.memory.totalBytes)} total`,
        ),
      );

      for (const disk of m.disks.slice(0, 2)) {
        items.push(
          new HostMetricTreeItem(
            element.host,
            `Disk ${disk.usagePercent}%`,
            `${formatBytesCompact(disk.usedBytes)} / ${formatBytesCompact(disk.totalBytes)} (${disk.mount})`,
            'database',
            disk.usagePercent,
          ),
        );
      }

      if (m.gpus.length === 0) {
        items.push(
          new HostMetricTreeItem(
            element.host,
            'GPU / Accelerator',
            'None detected',
            'circuit-board',
          ),
        );
      } else {
        const byVendor = new Map<string, GpuDeviceMetrics[]>();
        for (const gpu of m.gpus) {
          const list = byVendor.get(gpu.vendor) ?? [];
          list.push(gpu);
          byVendor.set(gpu.vendor, list);
        }

        if (byVendor.size > 1) {
          // Heterogeneous multi-vendor host: show one clear group per vendor!
          for (const vendorGpus of byVendor.values()) {
            if (vendorGpus.length === 1) {
              items.push(makeGpuTreeItem(element.host, vendorGpus[0]));
            } else {
              items.push(new GpuGroupTreeItem(element.host, vendorGpus));
            }
          }
        } else if (m.gpus.length <= 2) {
          for (const gpu of m.gpus) {
            items.push(makeGpuTreeItem(element.host, gpu));
          }
        } else {
          items.push(new GpuGroupTreeItem(element.host, m.gpus));
        }
      }

      return items;
    }

    return this.taskManager.getHostStatuses().map((h) => new HostTreeItem(h));
  }
}

function makeGpuTreeItem(host: HostStatus, gpu: GpuDeviceMetrics): HostMetricTreeItem {
  const parts: string[] = [gpu.vendorLabel];
  if (gpu.utilizationPercent !== undefined) parts.push(`${gpu.utilizationPercent}%`);
  if (gpu.memoryUsedMB !== undefined && gpu.memoryTotalMB !== undefined) {
    parts.push(
      `${formatMB(gpu.memoryUsedMB)}/${formatMB(gpu.memoryTotalMB)}`,
    );
  } else if (gpu.memoryTotalMB !== undefined) {
    parts.push(`${formatMB(gpu.memoryTotalMB)} VRAM`);
  }
  if (gpu.temperatureC !== undefined) parts.push(`${gpu.temperatureC}°C`);
  if (gpu.powerDrawW !== undefined) {
    parts.push(
      gpu.powerLimitW !== undefined
        ? `${Math.round(gpu.powerDrawW)}/${Math.round(gpu.powerLimitW)}W`
        : `${Math.round(gpu.powerDrawW)}W`,
    );
  }

  return new HostMetricTreeItem(
    host,
    `GPU ${gpu.index}: ${gpu.name}`,
    parts.join(' · '),
    'circuit-board',
    gpu.utilizationPercent ?? gpu.memoryPercent,
    `${gpu.vendorLabel} — ${gpu.name}\n${parts.join(' · ')}`,
  );
}

function formatMB(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)}GB`;
  return `${Math.round(mb)}MB`;
}

function usageColor(percent?: number): vscode.ThemeColor | undefined {
  if (percent === undefined) return undefined;
  if (percent >= 85) return new vscode.ThemeColor('charts.red');
  if (percent >= 60) return new vscode.ThemeColor('charts.yellow');
  return new vscode.ThemeColor('charts.green');
}
