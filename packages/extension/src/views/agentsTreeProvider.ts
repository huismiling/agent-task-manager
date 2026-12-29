import * as vscode from 'vscode';
import type { AgentInfo, ModelInfo } from '@agent-hub/core';
import type { TaskManager } from '../taskManager.js';

export class AgentTreeItem extends vscode.TreeItem {
  constructor(public readonly agent: AgentInfo) {
    super(
      agent.name,
      agent.availableModels.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    this.id = `agent:${agent.id}`;
    this.contextValue = 'agent';
    this.description = [
      agent.installed ? 'Installed' : 'Not detected',
      agent.defaultModel ? `default: ${agent.defaultModel}` : undefined,
    ]
      .filter(Boolean)
      .join(' · ');

    this.iconPath = new vscode.ThemeIcon(
      agent.category === 'ide' ? 'extensions' : 'terminal',
      agent.installed
        ? new vscode.ThemeColor('charts.green')
        : new vscode.ThemeColor('disabledForeground'),
    );

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${agent.name}** (\`${agent.id}\`)\n\n`);
    md.appendMarkdown(`${agent.description}\n\n`);
    md.appendMarkdown(`- **Category**: ${agent.category.toUpperCase()}\n`);
    md.appendMarkdown(`- **Installed**: ${agent.installed ? `Yes (${agent.version ?? 'detected'})` : 'No'}\n`);
    md.appendMarkdown(`- **Default Model**: \`${agent.defaultModel ?? '-'}\`\n`);
    if (agent.configuredModel) {
      md.appendMarkdown(`- **Native Config Model**: \`${agent.configuredModel}\`\n`);
    }
    if (agent.configPath) {
      md.appendMarkdown(`- **Config File**: \`${agent.configPath}\`\n`);
    }
    md.appendMarkdown(`- **Available Models**: ${agent.availableModels.length}\n`);
    this.tooltip = md;
  }
}

class ModelFamilyTreeItem extends vscode.TreeItem {
  constructor(
    public readonly agent: AgentInfo,
    public readonly familyLabel: string,
    public readonly variants: ModelInfo[],
  ) {
    const hasDefault = variants.some((v) => v.id === agent.defaultModel);
    super(
      familyLabel,
      hasDefault
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed,
    );
    const efforts = variants.map((v) => formatEffortLabel(v.effort)).filter(Boolean);
    this.description = [
      variants[0]?.provider,
      efforts.length > 0 ? efforts.join(' / ') : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    this.iconPath = new vscode.ThemeIcon(
      hasDefault ? 'star-full' : 'layers',
      hasDefault ? new vscode.ThemeColor('charts.yellow') : undefined,
    );
  }
}

class ModelTreeItem extends vscode.TreeItem {
  constructor(
    public readonly agent: AgentInfo,
    public readonly model: ModelInfo,
    isDefault: boolean,
    showEffortOnly = false,
  ) {
    super(
      showEffortOnly && model.effort ? formatEffortLabel(model.effort) : model.label,
      vscode.TreeItemCollapsibleState.None,
    );
    this.description = isDefault ? `${model.id} (default)` : model.id;
    this.iconPath = new vscode.ThemeIcon(
      isDefault ? 'star-full' : 'sparkle',
      isDefault ? new vscode.ThemeColor('charts.yellow') : undefined,
    );
    this.command = {
      command: 'agentTaskManager.setDefaultModel',
      title: 'Set as Default Model',
      arguments: [agent, model.id],
    };
  }
}

export type AgentsTreeElement = AgentTreeItem | ModelFamilyTreeItem | ModelTreeItem;

export class AgentsTreeProvider implements vscode.TreeDataProvider<AgentsTreeElement> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<AgentsTreeElement | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly taskManager: TaskManager) {
    this.taskManager.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: AgentsTreeElement): vscode.TreeItem {
    return element;
  }

  getChildren(element?: AgentsTreeElement): AgentsTreeElement[] {
    if (element instanceof ModelFamilyTreeItem) {
      return element.variants.map(
        (m) => new ModelTreeItem(element.agent, m, m.id === element.agent.defaultModel, true),
      );
    }

    if (element instanceof AgentTreeItem) {
      const families = new Map<string, { label: string; variants: ModelInfo[] }>();
      for (const m of element.agent.availableModels) {
        const key = m.familyId || m.id;
        const label = m.familyLabel || m.label;
        const group = families.get(key) ?? { label, variants: [] };
        group.variants.push(m);
        families.set(key, group);
      }

      const items: AgentsTreeElement[] = [];
      for (const group of families.values()) {
        if (group.variants.length > 1) {
          items.push(new ModelFamilyTreeItem(element.agent, group.label, group.variants));
        } else {
          const single = group.variants[0];
          items.push(
            new ModelTreeItem(element.agent, single, single.id === element.agent.defaultModel),
          );
        }
      }
      return items;
    }

    return this.taskManager.getAgents().map((a) => new AgentTreeItem(a));
  }
}

function formatEffortLabel(effort?: string): string {
  if (!effort) return '';
  const map: Record<string, string> = {
    none: 'None',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
  };
  return map[effort.toLowerCase()] ?? effort;
}
