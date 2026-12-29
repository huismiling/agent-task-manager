import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  exportTaskToMarkdown,
  readLocalSshConfigHosts,
  type AgentInfo,
  type AgentTask,
  type HostStatus,
  type RemoteDaemonConfig,
  type SshConfigHostEntry,
  type SshHostConfig,
  type TaskStatus,
} from '@agent-hub/core';
import { TaskManager } from './taskManager.js';
import { AgentsTreeProvider, AgentTreeItem } from './views/agentsTreeProvider.js';
import { HostsTreeProvider, HostTreeItem } from './views/hostsTreeProvider.js';
import {
  TasksTreeProvider,
  TaskTreeItem,
  type GroupByMode,
} from './views/tasksTreeProvider.js';
import { HostMonitorPanel } from './webview/HostMonitorPanel.js';
import { TaskDetailPanel } from './webview/TaskDetailPanel.js';

export function activate(context: vscode.ExtensionContext): void {
  const taskManager = new TaskManager(context);
  const tasksProvider = new TasksTreeProvider(taskManager, context);
  const hostsProvider = new HostsTreeProvider(taskManager);
  const agentsProvider = new AgentsTreeProvider(taskManager);

  const syncHideHistoryContext = () => {
    void vscode.commands.executeCommand(
      'setContext',
      'agentTaskManager.hideHistory',
      tasksProvider.isHideHistoryEnabled(),
    );
  };
  syncHideHistoryContext();

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'agentTaskManager.refresh';
  statusBar.tooltip = 'Agent Task Manager — Click to refresh tasks';
  statusBar.show();

  const updateStatusBar = () => {
    const tasks = taskManager.getTasks();
    const taskIds = new Set(tasks.map((t) => t.id));
    const mainTasks = tasks.filter(
      (t) => !(t.parentTaskId && taskIds.has(t.parentTaskId)),
    );
    const subCount = tasks.length - mainTasks.length;
    const running = tasks.filter((t) => t.status === 'running').length;
    const subPart = subCount > 0 ? ` (+${subCount} sub)` : '';
    statusBar.text =
      running > 0
        ? `$(sync~spin) Agents: ${running} running / ${mainTasks.length}${subPart}`
        : `$(hubot) Agents: ${mainTasks.length}${subPart}`;
  };

  taskManager.onDidChange(() => updateStatusBar());

  context.subscriptions.push(
    taskManager,
    statusBar,
    vscode.window.registerTreeDataProvider('agentTaskManager.tasksView', tasksProvider),
    vscode.window.registerTreeDataProvider('agentTaskManager.hostsView', hostsProvider),
    vscode.window.registerTreeDataProvider('agentTaskManager.agentsView', agentsProvider),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('agentTaskManager')) return;
      syncHideHistoryContext();
      const uiOnly =
        (e.affectsConfiguration('agentTaskManager.groupBy') ||
          e.affectsConfiguration('agentTaskManager.defaultVisibleTasksPerGroup') ||
          e.affectsConfiguration('agentTaskManager.hideHistoryTasks')) &&
        !e.affectsConfiguration('agentTaskManager.remoteDaemons') &&
        !e.affectsConfiguration('agentTaskManager.sshHosts') &&
        !e.affectsConfiguration('agentTaskManager.customAgents') &&
        !e.affectsConfiguration('agentTaskManager.defaultModels') &&
        !e.affectsConfiguration('agentTaskManager.agentModels') &&
        !e.affectsConfiguration('agentTaskManager.maxTasksPerAdapter') &&
        !e.affectsConfiguration('agentTaskManager.refreshIntervalSeconds');
      if (uiOnly) {
        tasksProvider.refresh();
        return;
      }
      taskManager.rebuildProviders();
      void taskManager.refreshAll();
    }),
  );

  const resolveTask = async (arg?: AgentTask | TaskTreeItem): Promise<AgentTask | undefined> => {
    if (arg instanceof TaskTreeItem) return arg.task;
    if (arg && typeof arg === 'object' && 'sessionId' in arg) return arg;
    const tasks = taskManager.getTasks();
    if (tasks.length === 0) {
      vscode.window.showInformationMessage('No agent tasks discovered yet.');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      tasks.map((t) => ({
        label: t.title,
        description: `${t.agentName} · ${t.hostName} · ${t.status}`,
        detail: t.preferredModel ?? t.model ?? t.cwd,
        task: t,
      })),
      { placeHolder: 'Select an agent task' },
    );
    return picked?.task;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('agentTaskManager.refresh', async () => {
      await taskManager.refreshAll();
    }),

    vscode.commands.registerCommand(
      'agentTaskManager.openTask',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;
        TaskDetailPanel.openOrReveal(context.extensionUri, taskManager, task);
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.resumeInTerminal',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;
        await taskManager.resumeInTerminal(task.id);
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.continueTask',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;

        const modePick = await vscode.window.showQuickPick(
          [
            { label: 'Continue in Panel (Headless Stream)', mode: 'headless' as const },
            { label: 'Resume in Terminal (Interactive)', mode: 'interactive' as const },
          ],
          { placeHolder: `How do you want to continue "${task.title}"?` },
        );
        if (!modePick) return;

        let prompt = '';
        if (modePick.mode === 'headless') {
          const input = await vscode.window.showInputBox({
            prompt: `Enter follow-up instruction for ${task.agentName}`,
            placeHolder: 'Continue implementing and run tests...',
          });
          if (!input) return;
          prompt = input;
        }

        const res = await taskManager.continueTask(task.id, {
          prompt,
          mode: modePick.mode,
        });
        if (!res.started) {
          vscode.window.showErrorMessage(res.error || 'Failed to continue task.');
        } else if (modePick.mode === 'headless') {
          TaskDetailPanel.openOrReveal(context.extensionUri, taskManager, task);
        }
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.takeoverTask',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;

        const agents = taskManager
          .getAgents()
          .filter((a) => a.capabilities.canReceiveHandoff);
        const targetAgentPick = await vscode.window.showQuickPick(
          agents.map((a) => ({
            label: a.name,
            description: a.installed ? 'Installed' : 'Not detected',
            detail: a.description,
            agent: a,
          })),
          { placeHolder: `Choose target agent to take over "${task.title}"` },
        );
        if (!targetAgentPick) return;

        const modelItems = [
          ...targetAgentPick.agent.availableModels.map((m) => ({
            label: m.label,
            description: m.id,
            modelId: m.id,
          })),
          { label: '$(edit) Custom model ID...', description: 'Type any model name', modelId: '__custom__' },
          { label: '(Use agent default model)', description: '', modelId: '' },
        ];
        const modelPick = await vscode.window.showQuickPick(modelItems, {
          placeHolder: `Select model for ${targetAgentPick.agent.name}`,
        });
        if (!modelPick) return;

        let targetModel = modelPick.modelId || undefined;
        if (targetModel === '__custom__') {
          targetModel = await vscode.window.showInputBox({
            prompt: 'Enter custom model ID',
            placeHolder: 'e.g. claude-opus-4-6',
          });
        }

        let executeLocally = false;
        if (task.hostKind !== 'local') {
          const locPick = await vscode.window.showQuickPick(
            [
              { label: 'Takeover Locally in VS Code (Pull context)', local: true },
              { label: `Takeover on Remote Host (${task.hostName})`, local: false },
            ],
            { placeHolder: 'Where should the takeover run?' },
          );
          if (!locPick) return;
          executeLocally = locPick.local;
        }

        const additionalInstruction = await vscode.window.showInputBox({
          prompt: 'Optional extra instruction for the new agent (press Enter to skip)',
          placeHolder: 'Leave empty to automatically continue from latest worklog',
        });

        const res = await taskManager.takeoverTask(task.id, {
          targetAdapterId: targetAgentPick.agent.id,
          targetModel,
          stopSource: task.status === 'running',
          executeLocally,
          mode: 'interactive',
          additionalInstruction: additionalInstruction?.trim() || undefined,
        });
        if (!res.started) {
          vscode.window.showErrorMessage(res.error || 'Takeover failed.');
        } else {
          vscode.window.showInformationMessage(
            `Takeover launched with ${targetAgentPick.agent.name}${targetModel ? ` (${targetModel})` : ''}.`,
          );
        }
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.switchModel',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;

        const models = await taskManager.getAvailableModelsForAdapter(task.adapterId);
        const pick = await vscode.window.showQuickPick(
          [
            ...models.map((m) => ({
              label: m.label,
              description: m.id,
              detail: m.provider ? `${m.provider}${m.tier ? ` · ${m.tier}` : ''}` : undefined,
              modelId: m.id,
            })),
            {
              label: '$(edit) Enter custom model ID...',
              description: 'Any model supported by this CLI/IDE',
              detail: undefined,
              modelId: '__custom__',
            },
            {
              label: '$(arrow-swap) Switch to another Agent & Model (Handoff)...',
              description: 'Continue this task using a different CLI agent (e.g. agy, traecli, claude, codex)',
              detail: undefined,
              modelId: '__handoff__',
            },
          ],
          {
            placeHolder: `Switch model for "${task.title}" (current: ${task.preferredModel ?? task.model ?? 'default'})`,
          },
        );
        if (!pick) return;

        if (pick.modelId === '__handoff__') {
          await vscode.commands.executeCommand('agentTaskManager.takeoverTask', task);
          return;
        }

        let newModel = pick.modelId;
        if (newModel === '__custom__') {
          const input = await vscode.window.showInputBox({
            prompt: 'Enter custom model ID',
            value: task.preferredModel ?? task.model ?? '',
          });
          if (!input?.trim()) return;
          newModel = input.trim();
        }

        const res = await taskManager.switchModel(task.id, newModel);
        if (res.success) {
          vscode.window.showInformationMessage(res.message);
        } else {
          vscode.window.showErrorMessage(res.message);
        }
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.stopTask',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;
        const ok = await taskManager.stopTask(task.id);
        if (ok) {
          vscode.window.showInformationMessage(`Stopped task "${task.title}".`);
        } else {
          vscode.window.showWarningMessage(`No stoppable running process detected for "${task.title}".`);
        }
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.regenerateTitle',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Generating concise task title...',
          },
          async () => {
            const title = await taskManager.regenerateTaskTitle(task.id);
            if (title) {
              vscode.window.showInformationMessage(`Updated task title: ${title}`);
            } else {
              vscode.window.showWarningMessage(
                'Could not generate title (no available small-model CLI or API responded).',
              );
            }
          },
        );
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.exportWorklog',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;
        const detail = await taskManager.getTaskDetail(task.id);
        if (!detail) return;
        const doc = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: exportTaskToMarkdown(detail.task, detail.logs),
        });
        await vscode.window.showTextDocument(doc);
      },
    ),

    vscode.commands.registerCommand('agentTaskManager.filterTasks', async () => {
      const current = tasksProvider.getFilterState();
      const query = await vscode.window.showInputBox({
        prompt: 'Filter tasks by keyword (title, agent, host, model, workspace). Leave empty to clear.',
        value: current.query,
      });
      if (query === undefined) return;
      const statusPick = await vscode.window.showQuickPick(
        [
          { label: 'All statuses', value: 'all' as const },
          { label: 'Running only', value: 'running' as const },
          { label: 'Waiting Input', value: 'waiting_input' as const },
          { label: 'Idle', value: 'idle' as const },
          { label: 'Completed', value: 'completed' as const },
          { label: 'Error', value: 'error' as const },
        ],
        { placeHolder: 'Filter by status' },
      );
      tasksProvider.setFilter(query, (statusPick?.value ?? 'all') as TaskStatus | 'all');
    }),

    vscode.commands.registerCommand('agentTaskManager.showHistoryTasks', async () => {
      await vscode.commands.executeCommand('agentTaskManager.toggleHideHistory');
    }),

    vscode.commands.registerCommand('agentTaskManager.toggleHideHistory', async () => {
      const cfg = vscode.workspace.getConfiguration('agentTaskManager');
      const next = !cfg.get<boolean>('hideHistoryTasks', false);
      await cfg.update('hideHistoryTasks', next, vscode.ConfigurationTarget.Global);
      syncHideHistoryContext();
      tasksProvider.refresh();
      const limit = tasksProvider.getDefaultVisibleLimit();
      vscode.window.showInformationMessage(
        next
          ? `Older history tasks hidden (showing top ${limit} per group).`
          : `Older history tasks shown (collapsed after top ${limit} per group).`,
      );
    }),

    vscode.commands.registerCommand(
      'agentTaskManager.hideTask',
      async (arg?: AgentTask | TaskTreeItem) => {
        const task = await resolveTask(arg);
        if (!task) return;
        await tasksProvider.hideTask(task.id);
        const choice = await vscode.window.showInformationMessage(
          `Hidden task "${task.title}".`,
          'Undo',
        );
        if (choice === 'Undo') {
          await tasksProvider.unhideTask(task.id);
        }
      },
    ),

    vscode.commands.registerCommand('agentTaskManager.restoreHiddenTasks', async () => {
      const hiddenIds = tasksProvider.getHiddenTaskIds();
      if (hiddenIds.length === 0) {
        vscode.window.showInformationMessage('No manually hidden tasks.');
        return;
      }
      type RestorePick = vscode.QuickPickItem & { taskId?: string; all?: boolean };
      const items: RestorePick[] = [
        {
          label: `$(eye) Restore all hidden tasks (${hiddenIds.length})`,
          description: 'Unhide every manually hidden task',
          all: true,
        },
        ...hiddenIds.map((id) => {
          const t = taskManager.getTask(id);
          return {
            label: t ? t.title : id,
            description: t ? `${t.agentName} · ${t.hostName}` : 'Hidden task',
            taskId: id,
          };
        }),
      ];
      const pick = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a hidden task to restore (or restore all)',
      });
      if (!pick) return;
      if (pick.all) {
        const count = await tasksProvider.unhideAllTasks();
        vscode.window.showInformationMessage(`Restored ${count} hidden task(s).`);
      } else if (pick.taskId) {
        await tasksProvider.unhideTask(pick.taskId);
        vscode.window.showInformationMessage('Restored task.');
      }
    }),

    vscode.commands.registerCommand('agentTaskManager.toggleGroupBy', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'Group by Host (Local / Remote Daemon / SSH)', value: 'host' as GroupByMode },
          { label: 'Group by Agent (Claude / Codex / Antigravity / Cursor...)', value: 'agent' as GroupByMode },
          { label: 'Group by Status (Running / Idle / Completed / Error)', value: 'status' as GroupByMode },
        ],
        { placeHolder: 'Select task grouping mode' },
      );
      if (!pick) return;
      await vscode.workspace
        .getConfiguration('agentTaskManager')
        .update('groupBy', pick.value, vscode.ConfigurationTarget.Global);
      tasksProvider.refresh();
    }),

    vscode.commands.registerCommand('agentTaskManager.addRemoteDaemon', async () => {
      const name = await vscode.window.showInputBox({
        prompt: 'Remote Daemon display name',
        placeHolder: 'GPU Server 01',
      });
      if (!name?.trim()) return;

      const url = await vscode.window.showInputBox({
        prompt: 'Remote Daemon base URL',
        placeHolder: 'http://192.168.1.50:7788',
      });
      if (!url?.trim()) return;

      const token = await vscode.window.showInputBox({
        prompt: 'Optional Bearer Token (press Enter if none)',
        password: true,
      });

      const cfg = vscode.workspace.getConfiguration('agentTaskManager');
      const existing = cfg.get<RemoteDaemonConfig[]>('remoteDaemons', []);
      const id = `daemon-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`;
      await cfg.update(
        'remoteDaemons',
        [...existing, { id, name: name.trim(), url: url.trim(), token: token || undefined, enabled: true }],
        vscode.ConfigurationTarget.Global,
      );
      vscode.window.showInformationMessage(`Added remote daemon "${name.trim()}".`);
    }),

    vscode.commands.registerCommand('agentTaskManager.addSshHost', async () => {
      const cfg = vscode.workspace.getConfiguration('agentTaskManager');
      const existing = cfg.get<SshHostConfig[]>('sshHosts', []);
      const existingHostSet = new Set(existing.map((h) => h.host));

      const sshEntries = await readLocalSshConfigHosts().catch(
        () => [] as SshConfigHostEntry[],
      );

      if (sshEntries.length > 0) {
        type SshPickItem = vscode.QuickPickItem & {
          entry?: SshConfigHostEntry;
          manual?: boolean;
        };

        const items: SshPickItem[] = [
          ...sshEntries.map((entry) => {
            const targetParts: string[] = [];
            if (entry.user && entry.hostName) {
              targetParts.push(`${entry.user}@${entry.hostName}`);
            } else if (entry.hostName) {
              targetParts.push(entry.hostName);
            } else if (entry.user) {
              targetParts.push(entry.user);
            }
            if (entry.port && entry.port !== 22) {
              targetParts.push(`port ${entry.port}`);
            }
            if (entry.proxyJump) {
              targetParts.push(`via ${entry.proxyJump}`);
            }
            const alreadyAdded = existingHostSet.has(entry.alias);
            return {
              label: `${alreadyAdded ? '$(check)' : '$(server)'} ${entry.alias}`,
              description: [
                targetParts.join(' · '),
                alreadyAdded ? '(Already added)' : undefined,
              ]
                .filter(Boolean)
                .join(' '),
              detail: entry.identityFile
                ? `~/.ssh/config · key: ${entry.identityFile}`
                : '~/.ssh/config',
              entry,
            };
          }),
          {
            label: '$(edit) Enter SSH host manually...',
            description: 'Custom hostname / user@ip / port',
            manual: true,
          },
        ];

        const picked = await vscode.window.showQuickPick(items, {
          canPickMany: true,
          placeHolder:
            'Select one or more hosts from ~/.ssh/config (or choose manual entry)',
          matchOnDescription: true,
          matchOnDetail: true,
        });
        if (!picked || picked.length === 0) return;

        const wantManual = picked.some((p) => p.manual);
        const chosenEntries = picked
          .map((p) => p.entry)
          .filter((e): e is SshConfigHostEntry => Boolean(e));

        if (chosenEntries.length > 0) {
          const addedNames: string[] = [];
          const nextList = [...existing];
          for (const entry of chosenEntries) {
            if (existingHostSet.has(entry.alias)) continue;
            const id = `ssh-${entry.alias.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
            // Keep host as the ~/.ssh/config alias so OpenSSH natively honors HostName/User/Port/ProxyJump/IdentityFile
            nextList.push({
              id,
              name: entry.alias,
              host: entry.alias,
              enabled: true,
            });
            existingHostSet.add(entry.alias);
            addedNames.push(entry.alias);
          }

          if (addedNames.length > 0) {
            await cfg.update('sshHosts', nextList, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(
              `Added ${addedNames.length} SSH host(s) from ~/.ssh/config: ${addedNames.join(', ')}`,
            );
          } else if (!wantManual) {
            vscode.window.showInformationMessage(
              'Selected SSH host(s) are already added.',
            );
          }
        }

        if (!wantManual) return;
      }

      // Manual SSH host entry flow
      const name = await vscode.window.showInputBox({
        prompt: 'SSH Host display name',
        placeHolder: 'Staging Box',
      });
      if (!name?.trim()) return;

      const host = await vscode.window.showInputBox({
        prompt: 'SSH host or ~/.ssh/config alias',
        placeHolder: 'dev-box or ubuntu@10.0.0.12',
      });
      if (!host?.trim()) return;

      const portStr = await vscode.window.showInputBox({
        prompt: 'SSH port',
        value: '22',
      });
      const port = Number(portStr || 22) || 22;

      const latest = cfg.get<SshHostConfig[]>('sshHosts', []);
      const id = `ssh-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`;
      await cfg.update(
        'sshHosts',
        [...latest, { id, name: name.trim(), host: host.trim(), port, enabled: true }],
        vscode.ConfigurationTarget.Global,
      );
      vscode.window.showInformationMessage(`Added SSH host "${name.trim()}" (${host.trim()}).`);
    }),

    vscode.commands.registerCommand(
      'agentTaskManager.removeHost',
      async (item?: HostTreeItem) => {
        if (!item || item.host.kind === 'local') return;
        const cfg = vscode.workspace.getConfiguration('agentTaskManager');
        if (item.host.kind === 'remote-daemon') {
          const list = cfg.get<RemoteDaemonConfig[]>('remoteDaemons', []);
          await cfg.update(
            'remoteDaemons',
            list.filter((h) => h.id !== item.host.id),
            vscode.ConfigurationTarget.Global,
          );
        } else if (item.host.kind === 'ssh') {
          const list = cfg.get<SshHostConfig[]>('sshHosts', []);
          await cfg.update(
            'sshHosts',
            list.filter((h) => h.id !== item.host.id),
            vscode.ConfigurationTarget.Global,
          );
        }
        vscode.window.showInformationMessage(`Removed host "${item.host.name}".`);
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.openHostMonitor',
      async (arg?: HostStatus | HostTreeItem) => {
        let host: HostStatus | undefined =
          arg instanceof HostTreeItem ? arg.host : arg;
        if (!host) {
          const hosts = taskManager.getHostStatuses();
          const picked = await vscode.window.showQuickPick(
            hosts.map((h) => ({
              label: h.name,
              description: `${h.kind} · ${h.connected ? 'online' : 'offline'}`,
              host: h,
            })),
            { placeHolder: 'Select a host to inspect CPU / Memory / GPU status' },
          );
          host = picked?.host;
        }
        if (!host) return;
        HostMonitorPanel.openOrReveal(context.extensionUri, taskManager, host);
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.setDefaultModel',
      async (arg?: AgentInfo | AgentTreeItem, directModelId?: string) => {
        const agent = arg instanceof AgentTreeItem ? arg.agent : arg;
        let chosenAgent = agent;
        if (!chosenAgent) {
          const pick = await vscode.window.showQuickPick(
            taskManager.getAgents().map((a) => ({ label: a.name, agent: a })),
            { placeHolder: 'Select an agent' },
          );
          chosenAgent = pick?.agent;
        }
        if (!chosenAgent) return;

        let modelId = directModelId;
        if (!modelId) {
          const pick = await vscode.window.showQuickPick(
            [
              ...chosenAgent.availableModels.map((m) => ({
                label: m.label,
                description: m.id,
                id: m.id,
              })),
              { label: '$(edit) Custom model ID...', description: '', id: '__custom__' },
            ],
            { placeHolder: `Select default model for ${chosenAgent.name}` },
          );
          if (!pick) return;
          modelId = pick.id;
          if (modelId === '__custom__') {
            modelId = await vscode.window.showInputBox({
              prompt: `Enter default model ID for ${chosenAgent.name}`,
            });
          }
        }
        if (!modelId?.trim()) return;

        const result = await taskManager.setAgentDefaultModel(chosenAgent.id, modelId.trim());
        vscode.window.showInformationMessage(result.message);
      },
    ),

    vscode.commands.registerCommand(
      'agentTaskManager.startNewTask',
      async (arg?: HostStatus | HostTreeItem) => {
        // 1. Select Host / Machine (pre-filled when invoked from a host item in Hosts view)
        let chosenHost: HostStatus | undefined =
          arg instanceof HostTreeItem ? arg.host : arg;

        while (!chosenHost) {
          const hosts = taskManager.getHostStatuses();
          const lastHostId = taskManager.getLastNewTaskHostId();
          const orderedHosts = [...hosts].sort((a, b) => {
            if (lastHostId) {
              if (a.id === lastHostId) return -1;
              if (b.id === lastHostId) return 1;
            }
            if (a.kind === 'local') return -1;
            if (b.kind === 'local') return 1;
            return a.name.localeCompare(b.name);
          });

          type HostPickItem = vscode.QuickPickItem & {
            host?: HostStatus;
            addSsh?: boolean;
          };
          const hostItems: HostPickItem[] = [
            ...orderedHosts.map((h) => {
              const icon =
                h.kind === 'local'
                  ? '$(device-desktop)'
                  : h.kind === 'ssh'
                    ? '$(remote)'
                    : '$(cloud)';
              const statusTag = h.connected ? 'online' : 'offline';
              const recentTag = h.id === lastHostId ? ' · Last used' : '';
              return {
                label: `${icon} ${h.name}`,
                description: `${h.kind} · ${statusTag} · ${h.taskCount} tasks${recentTag}`,
                detail: h.endpoint || undefined,
                host: h,
              };
            }),
            {
              label: '$(add) Add SSH Host from ~/.ssh/config...',
              description: 'Configure a new remote machine',
              addSsh: true,
            },
          ];

          const hostPick = await vscode.window.showQuickPick(hostItems, {
            title: 'Start New Agent Task (1/5): Select Machine',
            placeHolder: 'Choose which machine to run the new agent task on',
            matchOnDescription: true,
            matchOnDetail: true,
          });
          if (!hostPick) return;

          if (hostPick.addSsh) {
            await vscode.commands.executeCommand('agentTaskManager.addSshHost');
            taskManager.rebuildProviders();
            continue;
          }
          chosenHost = hostPick.host;
        }

        // 2. Select Working Directory on the chosen machine
        let chosenCwd: string | undefined;
        const recentCwds = taskManager.getRecentCwdsForHost(chosenHost.id);

        if (chosenHost.kind === 'local') {
          type DirPickItem = vscode.QuickPickItem & {
            dirPath?: string;
            browse?: boolean;
            manual?: boolean;
          };
          const dirItems: DirPickItem[] = [];
          const seen = new Set<string>();
          const addDirOption = (
            dirPath: string,
            label: string,
            description: string,
          ) => {
            const resolved = path.resolve(dirPath);
            if (seen.has(resolved)) return;
            seen.add(resolved);
            dirItems.push({
              label,
              description,
              detail: resolved,
              dirPath: resolved,
            });
          };

          for (const ws of vscode.workspace.workspaceFolders ?? []) {
            addDirOption(ws.uri.fsPath, `$(root-folder) ${ws.name}`, 'Current Workspace');
          }
          for (const recent of recentCwds) {
            if (fs.existsSync(recent)) {
              addDirOption(recent, `$(history) ${path.basename(recent) || recent}`, 'Recent');
            }
          }
          addDirOption(os.homedir(), '$(home) Home Directory (~)', 'Local Home');

          dirItems.push(
            {
              label: '$(folder-opened) Browse local folder...',
              description: 'Open system folder picker',
              browse: true,
            },
            {
              label: '$(edit) Enter directory path manually...',
              description: 'Type any local path (supports ~)',
              manual: true,
            },
          );

          const dirPick = await vscode.window.showQuickPick(dirItems, {
            title: `Start New Agent Task (2/5): Working Directory on ${chosenHost.name}`,
            placeHolder: 'Select or browse the working directory',
            matchOnDescription: true,
            matchOnDetail: true,
          });
          if (!dirPick) return;

          if (dirPick.browse) {
            const defaultUri =
              vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
            const selected = await vscode.window.showOpenDialog({
              canSelectFiles: false,
              canSelectFolders: true,
              canSelectMany: false,
              defaultUri,
              openLabel: 'Select Working Directory',
            });
            if (!selected || selected.length === 0) return;
            chosenCwd = selected[0].fsPath;
          } else if (dirPick.manual) {
            const input = await vscode.window.showInputBox({
              title: `Working Directory on ${chosenHost.name}`,
              prompt: 'Enter local working directory path',
              value:
                recentCwds[0] ||
                vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
                os.homedir(),
              placeHolder: '/Users/name/my-project or ~/workspace',
            });
            if (!input?.trim()) return;
            let expanded = input.trim();
            if (expanded === '~') expanded = os.homedir();
            else if (expanded.startsWith('~/')) {
              expanded = path.join(os.homedir(), expanded.slice(2));
            }
            expanded = path.resolve(expanded);
            if (!fs.existsSync(expanded)) {
              const createChoice = await vscode.window.showWarningMessage(
                `Directory does not exist: ${expanded}`,
                'Create Directory',
                'Cancel',
              );
              if (createChoice !== 'Create Directory') return;
              fs.mkdirSync(expanded, { recursive: true });
            }
            chosenCwd = expanded;
          } else {
            chosenCwd = dirPick.dirPath;
          }
        } else {
          // Remote host (SSH or Remote Daemon)
          type RemoteDirPickItem = vscode.QuickPickItem & {
            dirPath?: string;
            manual?: boolean;
          };
          const remoteItems: RemoteDirPickItem[] = [];
          const seen = new Set<string>();
          for (const recent of recentCwds) {
            if (seen.has(recent)) continue;
            seen.add(recent);
            remoteItems.push({
              label: `$(folder) ${recent}`,
              description: 'Recent on host',
              dirPath: recent,
            });
          }
          remoteItems.push({
            label: '$(edit) Enter remote directory path...',
            description: `Custom path on ${chosenHost.name}`,
            manual: true,
          });
          if (!seen.has('~')) {
            remoteItems.push({
              label: '$(home) ~',
              description: 'Remote home directory',
              dirPath: '~',
            });
          }

          const dirPick = await vscode.window.showQuickPick(remoteItems, {
            title: `Start New Agent Task (2/5): Working Directory on ${chosenHost.name}`,
            placeHolder: `Select or enter a working directory on ${chosenHost.name}`,
            matchOnDescription: true,
          });
          if (!dirPick) return;

          if (dirPick.manual) {
            const input = await vscode.window.showInputBox({
              title: `Working Directory on ${chosenHost.name}`,
              prompt: `Enter remote working directory on ${chosenHost.name}`,
              value: recentCwds[0] || '~/',
              placeHolder: '/home/user/project or ~/workspace',
            });
            if (!input?.trim()) return;
            chosenCwd = input.trim();
          } else {
            chosenCwd = dirPick.dirPath;
          }
        }

        if (!chosenCwd) return;

        // 3. Select CLI Agent (sorted by previous usage frequency!)
        const rankedAgents = await taskManager.getCliAgentsSortedByUsage(chosenHost.id);
        const agentPick = await vscode.window.showQuickPick(
          rankedAgents.map(({ agent, usageCount }) => {
            const descParts: string[] = [];
            if (usageCount > 0) descParts.push(`Used ${usageCount}×`);
            if (chosenHost!.kind !== 'ssh') {
              descParts.push(agent.installed ? 'Installed' : 'Not detected');
            }
            return {
              label: agent.name,
              description: descParts.join(' · ') || undefined,
              detail: agent.defaultModel
                ? `Default model: ${agent.defaultModel}`
                : agent.description,
              agent,
            };
          }),
          {
            title: `Start New Agent Task (3/5): Select Agent (sorted by usage)`,
            placeHolder: `Select CLI agent to run on ${chosenHost.name} (${chosenCwd})`,
            matchOnDescription: true,
            matchOnDetail: true,
          },
        );
        if (!agentPick) return;

        // 4. Select Model (Default pre-selected at top)
        const chosenAgent = agentPick.agent;
        const defaultModelLabel = chosenAgent.defaultModel
          ? chosenAgent.availableModels.find((m) => m.id === chosenAgent.defaultModel)?.label ??
            chosenAgent.defaultModel
          : 'Agent Default';
        const modelPick = await vscode.window.showQuickPick(
          [
            {
              label: `$(check) Default (${defaultModelLabel})`,
              description: chosenAgent.defaultModel || '',
              modelId: chosenAgent.defaultModel || '',
            },
            ...chosenAgent.availableModels
              .filter((m) => m.id !== chosenAgent.defaultModel)
              .map((m) => ({
                label: m.label,
                description: m.id,
                detail: m.provider ? `${m.provider}${m.tier ? ` · ${m.tier}` : ''}` : undefined,
                modelId: m.id,
              })),
            {
              label: '$(edit) Custom model ID...',
              description: 'Type any model ID',
              modelId: '__custom__',
            },
          ],
          {
            title: `Start New Agent Task (4/5): Select Model for ${chosenAgent.name}`,
            placeHolder: 'Press Enter for default model, or pick a specific model',
            matchOnDescription: true,
          },
        );
        if (!modelPick) return;

        let chosenModel = modelPick.modelId || undefined;
        if (chosenModel === '__custom__') {
          const custom = await vscode.window.showInputBox({
            title: `Custom Model ID for ${chosenAgent.name}`,
            prompt: 'Enter custom model ID',
            value: chosenAgent.defaultModel || '',
          });
          if (custom === undefined) return;
          chosenModel = custom.trim() || undefined;
        }

        // 5. Enter initial task prompt
        const isDaemon = chosenHost.kind === 'remote-daemon';
        const isSsh = chosenHost.kind === 'ssh';
        const prompt = await vscode.window.showInputBox({
          title: `Start New Agent Task (5/5): ${chosenAgent.name} on ${chosenHost.name}`,
          prompt: isDaemon
            ? `Initial task prompt for ${chosenAgent.name} on ${chosenHost.name} (${chosenCwd}) — required for Remote Daemon`
            : isSsh
              ? `Initial prompt for remote background ${chosenAgent.name} on ${chosenHost.name} (${chosenCwd}) — runs persistently on remote host (survives SSH disconnect)`
              : `Initial task prompt for ${chosenAgent.name} on ${chosenHost.name} (${chosenCwd}) — leave empty for interactive session`,
          placeHolder: 'Implement feature X and add unit tests...',
        });
        if (prompt === undefined) return;
        if (isDaemon && !prompt.trim()) {
          vscode.window.showWarningMessage(
            'Remote Daemon launches tasks in headless mode, which requires an initial prompt.',
          );
          return;
        }

        const res = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: isSsh
              ? `Launching persistent background ${chosenAgent.name} on ${chosenHost.name}...`
              : `Launching ${chosenAgent.name}...`,
          },
          () =>
            taskManager.startNewTask({
              hostId: chosenHost!.id,
              adapterId: chosenAgent.id,
              prompt,
              cwd: chosenCwd,
              model: chosenModel,
            }),
        );
        if (!res.started) {
          vscode.window.showErrorMessage(res.error || 'Failed to start new task.');
        } else if (isSsh && res.taskId) {
          const launchedTask = taskManager.getTask(res.taskId);
          if (launchedTask) {
            TaskDetailPanel.openOrReveal(context.extensionUri, taskManager, launchedTask);
          }
          const sessionTag = res.remoteSession
            ? `${res.remoteSession.mux}:${res.remoteSession.sessionName}`
            : 'background';
          void vscode.window
            .showInformationMessage(
              `Started remote background ${chosenAgent.name} on ${chosenHost.name} (${sessionTag}) — survives SSH disconnect. Send follow-up instructions anytime in the panel.`,
              'Attach Terminal',
            )
            .then((pick) => {
              if (pick === 'Attach Terminal' && res.taskId) {
                void taskManager.resumeInTerminal(res.taskId);
              }
            });
        } else if (isDaemon) {
          vscode.window.showInformationMessage(
            `Started ${chosenAgent.name} on ${chosenHost.name} (${chosenCwd})${res.pid ? ` · PID ${res.pid}` : ''}.`,
          );
        }
      },
    ),
  );

  void taskManager.terminalManager.restoreSurvivingTerminals();
  void taskManager.refreshAll();
}

export function deactivate(): void {
  // Disposables cleaned up via context.subscriptions
}
