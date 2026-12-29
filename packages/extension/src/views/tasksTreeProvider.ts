import * as vscode from 'vscode';
import type { AgentTask, TaskStatus } from '@agent-hub/core';
import type { TaskManager } from '../taskManager.js';

export type GroupByMode = 'host' | 'agent' | 'status';

const HIDDEN_TASKS_KEY = 'agentTaskManager.hiddenTaskIds';

class GroupTreeItem extends vscode.TreeItem {
  constructor(
    public readonly groupKey: string,
    label: string,
    public readonly rootTasks: AgentTask[],
    public readonly subagentCount: number,
    runningCount: number,
    visibleLimit: number,
    hideHistory: boolean,
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `group::${groupKey}`;
    const parts: string[] = [];
    if (runningCount > 0) parts.push(`${runningCount} running`);
    if (hideHistory && visibleLimit > 0 && rootTasks.length > visibleLimit) {
      parts.push(`${Math.min(visibleLimit, rootTasks.length)}/${rootTasks.length} tasks (history hidden)`);
    } else {
      parts.push(`${rootTasks.length} tasks`);
    }
    if (subagentCount > 0) parts.push(`${subagentCount} sub-agents`);
    this.description = parts.join(' · ');
    this.contextValue = 'group';
    this.iconPath = new vscode.ThemeIcon(
      runningCount > 0 ? 'pulse' : 'folder-library',
      runningCount > 0 ? new vscode.ThemeColor('charts.green') : undefined,
    );
  }
}

class HistoryGroupTreeItem extends vscode.TreeItem {
  constructor(
    public readonly groupKey: string,
    public readonly hiddenTasks: AgentTask[],
  ) {
    super(
      `More / History (${hiddenTasks.length})`,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.id = `history::${groupKey}`;
    const oldest = hiddenTasks[hiddenTasks.length - 1];
    const newest = hiddenTasks[0];
    this.description =
      newest && oldest && newest !== oldest
        ? `${formatRelativeTime(newest.updatedAt)} – ${formatRelativeTime(oldest.updatedAt)}`
        : newest
          ? formatRelativeTime(newest.updatedAt)
          : 'collapsed';
    this.contextValue = 'historyGroup';
    this.iconPath = new vscode.ThemeIcon(
      'history',
      new vscode.ThemeColor('descriptionForeground'),
    );
    this.tooltip = `${hiddenTasks.length} older task(s) collapsed. Click to expand, or click "Hide History Tasks" in the view toolbar to hide completely.`;
  }
}

export class TaskTreeItem extends vscode.TreeItem {
  constructor(
    public readonly task: AgentTask,
    public readonly children: AgentTask[] = [],
    autoExpand = false,
  ) {
    const hasChildren = children.length > 0;
    const anyChildRunning = children.some((c) => c.status === 'running');
    super(
      task.isSubagent && task.subagentRole && !task.title.startsWith('[')
        ? `[${task.subagentRole}] ${task.title}`
        : task.title,
      hasChildren
        ? autoExpand || anyChildRunning
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    this.id = task.id;
    const model = task.preferredModel ?? task.model;
    const relTime = formatRelativeTime(task.updatedAt);

    if (task.isSubagent) {
      this.description = ['sub-agent', model, relTime].filter(Boolean).join(' · ');
      this.iconPath = subagentStatusIcon(task.status);
    } else {
      const subBadge = hasChildren
        ? anyChildRunning
          ? `${children.filter((c) => c.status === 'running').length}/${children.length} sub-agents running`
          : `${children.length} sub-agent${children.length > 1 ? 's' : ''}`
        : undefined;
      this.description = [task.agentName, subBadge, model, relTime]
        .filter(Boolean)
        .join(' · ');
      this.iconPath = statusIcon(anyChildRunning && task.status !== 'running' ? 'running' : task.status);
    }

    this.contextValue = `task:${task.status}`;
    this.tooltip = buildTooltip(task, children.length);
    this.command = {
      command: 'agentTaskManager.openTask',
      title: 'Open Task Worklog',
      arguments: [task],
    };
  }
}

export type TasksTreeElement = GroupTreeItem | HistoryGroupTreeItem | TaskTreeItem;

export class TasksTreeProvider implements vscode.TreeDataProvider<TasksTreeElement> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TasksTreeElement | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private filterQuery = '';
  private statusFilter: TaskStatus | 'all' = 'all';
  private childrenMap = new Map<string, AgentTask[]>();

  constructor(
    private readonly taskManager: TaskManager,
    private readonly context: vscode.ExtensionContext,
  ) {
    this.taskManager.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getHiddenTaskIds(): string[] {
    return this.context.globalState.get<string[]>(HIDDEN_TASKS_KEY, []);
  }

  async hideTask(taskId: string): Promise<void> {
    const current = this.getHiddenTaskIds();
    if (!current.includes(taskId)) {
      await this.context.globalState.update(HIDDEN_TASKS_KEY, [...current, taskId]);
      this.refresh();
    }
  }

  async unhideTask(taskId: string): Promise<void> {
    const current = this.getHiddenTaskIds();
    const next = current.filter((id) => id !== taskId);
    if (next.length !== current.length) {
      await this.context.globalState.update(HIDDEN_TASKS_KEY, next);
      this.refresh();
    }
  }

  async unhideAllTasks(): Promise<number> {
    const current = this.getHiddenTaskIds();
    if (current.length === 0) return 0;
    await this.context.globalState.update(HIDDEN_TASKS_KEY, []);
    this.refresh();
    return current.length;
  }

  isHideHistoryEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<boolean>('hideHistoryTasks', false);
  }

  getDefaultVisibleLimit(): number {
    const raw = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<number>('defaultVisibleTasksPerGroup', 5);
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 5;
  }

  setFilter(query: string, status: TaskStatus | 'all' = 'all'): void {
    this.filterQuery = query.trim().toLowerCase();
    this.statusFilter = status;
    this.refresh();
  }

  getFilterState(): { query: string; status: TaskStatus | 'all' } {
    return { query: this.filterQuery, status: this.statusFilter };
  }

  getTreeItem(element: TasksTreeElement): vscode.TreeItem {
    return element;
  }

  getChildren(element?: TasksTreeElement): TasksTreeElement[] {
    if (element instanceof TaskTreeItem) {
      const children = this.childrenMap.get(element.task.id) ?? element.children;
      return children.map(
        (child) =>
          new TaskTreeItem(
            child,
            this.childrenMap.get(child.id) ?? [],
            Boolean(this.filterQuery),
          ),
      );
    }

    if (element instanceof HistoryGroupTreeItem) {
      return element.hiddenTasks.map((t) => {
        const kids = this.childrenMap.get(t.id) ?? [];
        return new TaskTreeItem(t, kids, false);
      });
    }

    if (element instanceof GroupTreeItem) {
      const limit = this.getDefaultVisibleLimit();
      const hideHistory = this.isHideHistoryEnabled();
      const shouldFold = !this.filterQuery && limit > 0 && element.rootTasks.length > limit;

      if (!shouldFold) {
        return element.rootTasks.map((t) => {
          const kids = this.childrenMap.get(t.id) ?? [];
          return new TaskTreeItem(t, kids, Boolean(this.filterQuery && kids.length > 0));
        });
      }

      const hasRunningDescendant = (taskId: string): boolean => {
        const kids = this.childrenMap.get(taskId) ?? [];
        return kids.some((k) => k.status === 'running' || hasRunningDescendant(k.id));
      };

      const visibleTasks: AgentTask[] = [];
      const olderTasks: AgentTask[] = [];

      for (let i = 0; i < element.rootTasks.length; i++) {
        const task = element.rootTasks[i];
        const isActive = task.status === 'running' || hasRunningDescendant(task.id);
        if (i < limit || isActive) {
          visibleTasks.push(task);
        } else {
          olderTasks.push(task);
        }
      }

      const nodes: TasksTreeElement[] = visibleTasks.map((t) => {
        const kids = this.childrenMap.get(t.id) ?? [];
        return new TaskTreeItem(t, kids, false);
      });

      if (olderTasks.length > 0 && !hideHistory) {
        nodes.push(new HistoryGroupTreeItem(element.groupKey, olderTasks));
      }
      return nodes;
    }

    const allTasks = this.taskManager.getTasks();
    if (allTasks.length === 0) {
      this.childrenMap.clear();
      return [];
    }

    // Build parent -> children hierarchy across all discovered tasks
    const taskById = new Map<string, AgentTask>();
    for (const t of allTasks) taskById.set(t.id, t);

    const rawChildrenMap = new Map<string, AgentTask[]>();
    const rootCandidates: AgentTask[] = [];

    for (const task of allTasks) {
      if (task.parentTaskId && task.parentTaskId !== task.id && taskById.has(task.parentTaskId)) {
        const arr = rawChildrenMap.get(task.parentTaskId) ?? [];
        arr.push(task);
        rawChildrenMap.set(task.parentTaskId, arr);
      } else {
        rootCandidates.push(task);
      }
    }

    // Sort sub-agents chronologically (oldest -> newest so execution order reads naturally)
    for (const arr of rawChildrenMap.values()) {
      arr.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }

    // Apply search/status filter while preserving parent-child grouping
    const hiddenIdSet = new Set(this.getHiddenTaskIds());
    const filteredChildrenMap = new Map<string, AgentTask[]>();
    const filteredRoots: AgentTask[] = [];

    const matchesSelf = (task: AgentTask): boolean => {
      if (this.statusFilter !== 'all' && task.status !== this.statusFilter) return false;
      if (!this.filterQuery) return true;
      const haystack =
        `${task.title} ${task.subagentRole ?? ''} ${task.agentName} ${task.hostName} ${task.model ?? ''} ${task.cwd ?? ''}`.toLowerCase();
      return haystack.includes(this.filterQuery);
    };

    const collectFilteredChildren = (parentId: string): AgentTask[] => {
      const kids = rawChildrenMap.get(parentId) ?? [];
      const kept: AgentTask[] = [];
      for (const kid of kids) {
        if (hiddenIdSet.has(kid.id)) continue;
        const grandKids = collectFilteredChildren(kid.id);
        if (matchesSelf(kid) || grandKids.length > 0) {
          filteredChildrenMap.set(kid.id, grandKids);
          kept.push(kid);
        }
      }
      return kept;
    };

    for (const root of rootCandidates) {
      if (hiddenIdSet.has(root.id)) continue;
      const allKids = (rawChildrenMap.get(root.id) ?? []).filter((k) => !hiddenIdSet.has(k.id));
      if (!this.filterQuery && this.statusFilter === 'all') {
        filteredChildrenMap.set(root.id, allKids);
        // Copy any nested children too
        const copyNested = (list: AgentTask[]) => {
          for (const item of list) {
            const sub = rawChildrenMap.get(item.id) ?? [];
            if (sub.length > 0) {
              filteredChildrenMap.set(item.id, sub);
              copyNested(sub);
            }
          }
        };
        copyNested(allKids);
        filteredRoots.push(root);
      } else {
        const matchedKids = collectFilteredChildren(root.id);
        if (matchesSelf(root)) {
          filteredChildrenMap.set(root.id, matchedKids.length > 0 ? matchedKids : allKids);
          filteredRoots.push(root);
        } else if (matchedKids.length > 0) {
          filteredChildrenMap.set(root.id, matchedKids);
          filteredRoots.push(root);
        }
      }
    }

    this.childrenMap = filteredChildrenMap;
    if (filteredRoots.length === 0) return [];

    const groupBy = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<GroupByMode>('groupBy', 'host');

    const countDescendants = (taskId: string): { total: number; running: number } => {
      const kids = this.childrenMap.get(taskId) ?? [];
      let total = kids.length;
      let running = kids.filter((k) => k.status === 'running').length;
      for (const k of kids) {
        const sub = countDescendants(k.id);
        total += sub.total;
        running += sub.running;
      }
      return { total, running };
    };

    const buckets = new Map<
      string,
      { label: string; roots: AgentTask[]; subagentCount: number; runningCount: number }
    >();
    for (const task of filteredRoots) {
      let key: string;
      let label: string;
      if (groupBy === 'agent') {
        key = task.adapterId;
        label = task.agentName;
      } else if (groupBy === 'status') {
        key = task.status;
        label = statusLabel(task.status);
      } else {
        key = task.hostId;
        label = `${task.hostName} (${task.hostKind})`;
      }
      const bucket = buckets.get(key) ?? {
        label,
        roots: [],
        subagentCount: 0,
        runningCount: 0,
      };
      bucket.roots.push(task);
      const desc = countDescendants(task.id);
      bucket.subagentCount += desc.total;
      bucket.runningCount += (task.status === 'running' ? 1 : 0) + desc.running;
      buckets.set(key, bucket);
    }

    const visibleLimit = this.getDefaultVisibleLimit();
    const hideHistory = this.isHideHistoryEnabled();

    return Array.from(buckets.entries()).map(
      ([key, bucket]) =>
        new GroupTreeItem(
          key,
          bucket.label,
          bucket.roots,
          bucket.subagentCount,
          bucket.runningCount,
          visibleLimit,
          hideHistory,
        ),
    );
  }
}

function statusIcon(status: TaskStatus): vscode.ThemeIcon {
  switch (status) {
    case 'running':
      return new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.green'));
    case 'waiting_input':
      return new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('charts.yellow'));
    case 'error':
      return new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
    case 'completed':
      return new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.blue'));
    case 'idle':
      return new vscode.ThemeIcon('clock', new vscode.ThemeColor('descriptionForeground'));
    default:
      return new vscode.ThemeIcon('circle-outline');
  }
}

function subagentStatusIcon(status: TaskStatus): vscode.ThemeIcon {
  switch (status) {
    case 'running':
      return new vscode.ThemeIcon('loading~spin', new vscode.ThemeColor('charts.green'));
    case 'error':
      return new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.red'));
    default:
      return new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.purple'));
  }
}

function statusLabel(status: TaskStatus): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'waiting_input':
      return 'Waiting Input';
    case 'idle':
      return 'Idle';
    case 'completed':
      return 'Completed';
    case 'error':
      return 'Error';
    default:
      return 'Unknown';
  }
}

function buildTooltip(task: AgentTask, subagentCount: number): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${task.title}**\n\n`);
  if (task.isSubagent) {
    md.appendMarkdown(`- **Type**: Sub-Agent${task.subagentRole ? ` (${task.subagentRole})` : ''}\n`);
  }
  md.appendMarkdown(`- **Agent**: ${task.agentName} (\`${task.adapterId}\`)\n`);
  md.appendMarkdown(`- **Host**: ${task.hostName} (\`${task.hostKind}\`)\n`);
  md.appendMarkdown(`- **Status**: ${task.status}${task.pid ? ` (PID ${task.pid})` : ''}\n`);
  if (subagentCount > 0) {
    md.appendMarkdown(`- **Sub-Agents**: ${subagentCount}\n`);
  }
  if (task.preferredModel || task.model) {
    md.appendMarkdown(`- **Model**: \`${task.preferredModel ?? task.model}\`\n`);
  }
  if (task.cwd) {
    md.appendMarkdown(`- **Workspace**: \`${task.cwd}\`\n`);
  }
  if (task.messageCount) {
    md.appendMarkdown(`- **Entries**: ${task.messageCount}\n`);
  }
  md.appendMarkdown(`- **Updated**: ${new Date(task.updatedAt).toLocaleString()}\n`);
  return md;
}

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 0) return 'now';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  return `${day}d`;
}
