import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  buildHandoffBundle,
  buildTitleInputFromTaskAndLogs,
  createDefaultAdapterRegistry,
  generateSmartTitle,
  isInternalHelperText,
  LocalHostProvider,
  needsSmartTitle,
  RemoteDaemonProvider,
  sortAgentsByUsage,
  SshHostProvider,
  writeHandoffFile,
  type AdapterRegistry,
  type AgentInfo,
  type AgentModelOptionInput,
  type AgentTask,
  type AgentUsageRecord,
  type ContinueTaskOptions,
  type ContinueTaskResult,
  type CustomAgentConfig,
  type DaemonEvent,
  type HostMetrics,
  type HostStatus,
  type ModelInfo,
  type RankedAgentInfo,
  type RemoteDaemonConfig,
  type SshHostConfig,
  type StartTaskOptions,
  type SwitchModelResult,
  type TakeoverOptions,
  type TaskDetail,
  type TaskHostProvider,
  type TitleGenerationInput,
  type TitleGeneratorConfig,
} from '@agent-hub/core';

interface PendingLaunchTitle {
  adapterId: string;
  hostId: string;
  knownTaskIds: Set<string>;
  createdAtMs: number;
  resolvedTitle?: string;
  boundTaskId?: string;
  needsPromptFromDisk?: boolean;
}
import { AgentTerminalManager } from './terminalManager.js';

const MODEL_OVERRIDES_KEY = 'agentTaskManager.modelOverrides';
const GENERATED_TITLES_KEY = 'agentTaskManager.generatedTitles';
const AGENT_USAGE_KEY = 'agentTaskManager.agentUsage';
const RECENT_HOST_CWDS_KEY = 'agentTaskManager.recentHostCwds';
const LAST_NEW_TASK_HOST_KEY = 'agentTaskManager.lastNewTaskHost';

export interface ExtensionTaskEvent {
  type: 'tasks_changed' | 'event';
  event?: DaemonEvent;
}

export class TaskManager implements vscode.Disposable {
  private registry: AdapterRegistry;
  private localProvider!: LocalHostProvider;
  private providers = new Map<string, TaskHostProvider>();
  private unsubscribes: Array<() => void> = [];
  private tasks: AgentTask[] = [];
  private agents: AgentInfo[] = [];
  private refreshTimer?: NodeJS.Timeout;
  private refreshing = false;
  private readonly titleQueue: string[] = [];
  private readonly titleAttempted = new Set<string>();
  private readonly pendingLaunchTitles: PendingLaunchTitle[] = [];
  private readonly followUpTimers = new Set<NodeJS.Timeout>();
  private processingTitleQueue = false;

  private readonly _onDidChange = new vscode.EventEmitter<ExtensionTaskEvent>();
  readonly onDidChange = this._onDidChange.event;

  readonly terminalManager: AgentTerminalManager;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.terminalManager = new AgentTerminalManager(context);
    this.registry = createDefaultAdapterRegistry();
    this.rebuildProviders();
  }

  rebuildProviders(): void {
    this.disposeProviders();

    const cfg = vscode.workspace.getConfiguration('agentTaskManager');
    const customAgents = cfg.get<CustomAgentConfig[]>('customAgents', []);
    const defaultModels = cfg.get<Record<string, string>>('defaultModels', {});
    const customAgentModels = cfg.get<Record<string, AgentModelOptionInput[]>>('agentModels', {});
    const maxTasksPerAdapter = cfg.get<number>('maxTasksPerAdapter', 40);
    const remoteDaemons = cfg.get<RemoteDaemonConfig[]>('remoteDaemons', []);
    const sshHosts = cfg.get<SshHostConfig[]>('sshHosts', []);
    const modelOverrides = this.context.globalState.get<Record<string, string>>(
      MODEL_OVERRIDES_KEY,
      {},
    );
    const workspaces = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);

    this.registry = createDefaultAdapterRegistry(customAgents);
    this.localProvider = new LocalHostProvider(this.registry, {
      hostId: 'local',
      hostName: 'Local Machine',
      workspaces,
      maxTasksPerAdapter,
      defaultModels,
      customAgentModels,
      modelOverrides,
    });
    this.registerProvider(this.localProvider);

    for (const daemonCfg of remoteDaemons) {
      if (daemonCfg.enabled === false || !daemonCfg.id || !daemonCfg.url) continue;
      this.registerProvider(new RemoteDaemonProvider(daemonCfg));
    }

    for (const sshCfg of sshHosts) {
      if (sshCfg.enabled === false || !sshCfg.id || !sshCfg.host) continue;
      this.registerProvider(new SshHostProvider(sshCfg, this.registry));
    }

    this.restartAutoRefresh();
  }

  private registerProvider(provider: TaskHostProvider): void {
    this.providers.set(provider.id, provider);
    const unsub = provider.onEvent((event) => {
      if (event.type === 'tasks_updated') {
        this.mergeHostTasks(provider.id, event.tasks);
      } else if (event.type === 'task_status') {
        const existing = this.tasks.find((t) => t.id === event.taskId);
        if (existing) {
          existing.status = event.status;
          existing.pid = event.pid;
          existing.updatedAt = new Date().toISOString();
        }
      }
      this._onDidChange.fire({ type: 'event', event });
    });
    this.unsubscribes.push(unsub);
  }

  private mergeHostTasks(hostId: string, hostTasks: AgentTask[]): void {
    const cleanHostTasks = hostTasks.filter((t) => !isInternalHelperText(t.title));
    const others = this.tasks.filter((t) => t.hostId !== hostId);
    this.tasks = [...others, ...cleanHostTasks].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  async refreshAll(): Promise<AgentTask[]> {
    if (this.refreshing) return this.tasks;
    this.refreshing = true;
    try {
      const providerList = Array.from(this.providers.values());
      const [taskLists, localAgents] = await Promise.all([
        Promise.all(providerList.map((p) => p.listTasks().catch(() => [] as AgentTask[]))),
        this.localProvider.listAgents().catch(() => [] as AgentInfo[]),
        Promise.all(providerList.map((p) => p.getMetrics().catch(() => null))),
      ]);

      this.tasks = taskLists
        .flat()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      await this.bindPendingLaunchTitles(this.tasks);
      this.applyCachedTitles(this.tasks);
      this.agents = localAgents;
      this._onDidChange.fire({ type: 'tasks_changed' });
      this.scheduleAutoTitles(this.tasks);
      return this.tasks;
    } finally {
      this.refreshing = false;
    }
  }

  getTasks(): AgentTask[] {
    return this.tasks;
  }

  getTask(taskId: string): AgentTask | undefined {
    return this.tasks.find((t) => t.id === taskId);
  }

  getAgents(): AgentInfo[] {
    return this.agents;
  }

  async getAvailableModelsForAdapter(adapterId: string): Promise<ModelInfo[]> {
    const cached = this.agents.find((a) => a.id === adapterId);
    if (cached && cached.availableModels.length > 0) {
      return cached.availableModels;
    }
    const cfg = vscode.workspace.getConfiguration('agentTaskManager');
    const customAgentModels = cfg.get<Record<string, AgentModelOptionInput[]>>('agentModels', {});
    return this.registry.resolveAvailableModels(adapterId, { customAgentModels });
  }

  async setAgentDefaultModel(
    adapterId: string,
    modelId: string,
  ): Promise<{ syncedConfigPath?: string; message: string }> {
    const cfg = vscode.workspace.getConfiguration('agentTaskManager');
    const current = { ...cfg.get<Record<string, string>>('defaultModels', {}) };
    current[adapterId] = modelId;
    await cfg.update('defaultModels', current, vscode.ConfigurationTarget.Global);

    const shouldSync = cfg.get<boolean>('syncModelToAgentConfig', true);
    const adapter = this.registry.get(adapterId);
    if (shouldSync && adapter?.writeNativeDefaultModel) {
      const writeRes = await adapter.writeNativeDefaultModel(modelId);
      if (writeRes.updated) {
        return {
          syncedConfigPath: writeRes.configPath,
          message: `Default model for ${adapter.name} set to ${modelId} (synced to ${writeRes.configPath}).`,
        };
      }
    }

    return {
      message: `Default model for ${adapter?.name ?? adapterId} set to ${modelId}.`,
    };
  }

  getAdapterRegistry(): AdapterRegistry {
    return this.registry;
  }

  getHostStatuses(): HostStatus[] {
    return Array.from(this.providers.values()).map((p) => p.getStatus());
  }

  async getHostMetrics(hostId: string): Promise<HostMetrics | null> {
    const provider = this.providers.get(hostId);
    if (!provider) return null;
    const metrics = await provider.getMetrics().catch(() => null);
    this._onDidChange.fire({ type: 'tasks_changed' });
    return metrics;
  }

  getTasksForHost(hostId: string): AgentTask[] {
    return this.tasks.filter((t) => t.hostId === hostId);
  }

  async fetchRemoteFileToLocalCache(
    hostId: string,
    remoteFilePath: string,
    cwd?: string,
  ): Promise<{
    ok: boolean;
    localPath?: string;
    remotePath?: string;
    size?: number;
    cached?: boolean;
    isDirectory?: boolean;
    error?: string;
  }> {
    const provider = this.providers.get(hostId);
    if (!provider) {
      return { ok: false, error: `Host "${hostId}" is not available.` };
    }

    const safeHost = hostId.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const cacheRoot = path.resolve(
      os.homedir(),
      '.agent-task-manager',
      'remote-cache',
      safeHost,
    );

    // Prefer streaming download (supports large files up to 250 MB with gzip + mtime cache)
    if (provider.downloadFile) {
      const dl = await provider.downloadFile(remoteFilePath, cacheRoot, cwd);
      if (!dl.ok || !dl.localPath) {
        return {
          ok: false,
          remotePath: dl.resolvedPath ?? remoteFilePath,
          size: dl.size,
          isDirectory: dl.isDirectory,
          error: dl.error || `Failed to download remote file: ${remoteFilePath}`,
        };
      }
      return {
        ok: true,
        localPath: dl.localPath,
        remotePath: dl.resolvedPath ?? remoteFilePath,
        size: dl.size,
        cached: dl.cached,
      };
    }

    if (!provider.readFile) {
      return { ok: false, error: `Host "${hostId}" does not support remote file reading.` };
    }
    const res = await provider.readFile(remoteFilePath, cwd);
    if (!res.ok || !res.contentBase64) {
      return {
        ok: false,
        remotePath: res.resolvedPath ?? remoteFilePath,
        isDirectory: res.isDirectory,
        error: res.error || `Failed to read remote file: ${remoteFilePath}`,
      };
    }

    const remoteResolved = res.resolvedPath || remoteFilePath;
    const segments = remoteResolved
      .replace(/\\/g, '/')
      .split('/')
      .filter((seg) => seg && seg !== '.' && seg !== '..');
    const localPath = path.resolve(
      cacheRoot,
      ...(segments.length > 0 ? segments : ['remote-file']),
    );
    if (!localPath.startsWith(`${cacheRoot}${path.sep}`)) {
      return { ok: false, error: `Invalid remote path: ${remoteResolved}` };
    }

    await fs.mkdir(path.dirname(localPath), { recursive: true });
    await fs.writeFile(localPath, Buffer.from(res.contentBase64, 'base64'));
    return {
      ok: true,
      localPath,
      remotePath: remoteResolved,
      size: res.size,
    };
  }

  getLastNewTaskHostId(): string | undefined {
    return this.context.globalState.get<string>(LAST_NEW_TASK_HOST_KEY);
  }

  getRecentCwdsForHost(hostId: string): string[] {
    const savedMap = this.context.globalState.get<Record<string, string[]>>(
      RECENT_HOST_CWDS_KEY,
      {},
    );
    const seen = new Set<string>();
    const out: string[] = [];
    const pushUnique = (dir?: string) => {
      const cleaned = dir?.trim();
      if (!cleaned || seen.has(cleaned)) return;
      seen.add(cleaned);
      out.push(cleaned);
    };

    for (const d of savedMap[hostId] ?? []) {
      pushUnique(d);
    }

    if (hostId !== 'local') {
      const sshHosts = vscode.workspace
        .getConfiguration('agentTaskManager')
        .get<SshHostConfig[]>('sshHosts', []);
      const sshCfg = sshHosts.find((h) => h.id === hostId);
      for (const d of sshCfg?.remoteWorkspaces ?? []) {
        pushUnique(d);
      }
    }

    const hostTasks = this.tasks
      .filter((t) => t.hostId === hostId && !t.isSubagent && Boolean(t.cwd))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const t of hostTasks) {
      pushUnique(t.cwd);
    }

    return out;
  }

  async recordHostCwd(hostId: string, cwd: string): Promise<void> {
    const cleaned = cwd.trim();
    if (!cleaned) return;
    const savedMap = {
      ...this.context.globalState.get<Record<string, string[]>>(RECENT_HOST_CWDS_KEY, {}),
    };
    const prev = savedMap[hostId] ?? [];
    savedMap[hostId] = [cleaned, ...prev.filter((d) => d !== cleaned)].slice(0, 8);
    await this.context.globalState.update(RECENT_HOST_CWDS_KEY, savedMap);
  }

  async recordAgentUsage(adapterId: string): Promise<void> {
    if (!adapterId) return;
    const current = {
      ...this.context.globalState.get<Record<string, AgentUsageRecord>>(AGENT_USAGE_KEY, {}),
    };
    const prev = current[adapterId];
    current[adapterId] = {
      count: (prev?.count ?? 0) + 1,
      lastUsedAt: Date.now(),
    };
    await this.context.globalState.update(AGENT_USAGE_KEY, current);
  }

  async getCliAgentsSortedByUsage(hostId?: string): Promise<RankedAgentInfo[]> {
    let baseAgents = this.agents.filter((a) => a.capabilities.canReceiveHandoff);
    if (hostId && hostId !== 'local') {
      const provider = this.providers.get(hostId);
      if (provider?.kind === 'remote-daemon') {
        const remoteAgents = await provider.listAgents().catch(() => [] as AgentInfo[]);
        if (remoteAgents.length > 0) {
          const byId = new Map(remoteAgents.map((a) => [a.id, a]));
          baseAgents = baseAgents.map((localA) => {
            const remoteA = byId.get(localA.id);
            return remoteA
              ? {
                  ...localA,
                  installed: remoteA.installed,
                  defaultModel: remoteA.defaultModel || localA.defaultModel,
                  availableModels:
                    remoteA.availableModels.length > 0
                      ? remoteA.availableModels
                      : localA.availableModels,
                }
              : localA;
          });
        }
      }
    }
    const explicitUsage = this.context.globalState.get<Record<string, AgentUsageRecord>>(
      AGENT_USAGE_KEY,
      {},
    );
    return sortAgentsByUsage(baseAgents, this.tasks, explicitUsage, hostId);
  }

  async getTaskDetail(taskId: string): Promise<TaskDetail | null> {
    const task = this.getTask(taskId);
    const provider = task ? this.providers.get(task.hostId) : this.localProvider;
    if (!provider) return null;
    const detail = await provider.getTaskDetail(taskId);
    if (!detail) return null;
    const cachedTitles = this.getCachedTitles();
    if (cachedTitles[detail.task.id]) {
      detail.task.title = cachedTitles[detail.task.id];
    }
    if (detail.parentTask && cachedTitles[detail.parentTask.id]) {
      detail.parentTask.title = cachedTitles[detail.parentTask.id];
    }
    if (detail.task.hostKind === 'local' && !detail.task.remoteSession) {
      const liveMux = await this.terminalManager.findLiveSessionForTask(detail.task);
      if (liveMux) {
        detail.task.remoteSession = {
          runId: liveMux.sessionName,
          mux: liveMux.backend,
          sessionName: liveMux.sessionName,
          alive: true,
        };
        detail.task.status = 'running';
      }
    }
    return detail;
  }

  async regenerateTaskTitle(taskId: string): Promise<string | null> {
    const task = this.getTask(taskId);
    if (!task) return null;
    const cfg = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<TitleGeneratorConfig>('titleGenerator', { enabled: true, backend: 'auto' });

    const detail = await this.getTaskDetail(taskId).catch(() => null);
    const input = buildTitleInputFromTaskAndLogs(task, detail?.logs ?? []);
    const generated = await generateSmartTitle(input, { ...cfg, enabled: true });
    if (!generated) return null;

    await this.saveGeneratedTitle(taskId, generated);
    task.title = generated;
    this._onDidChange.fire({ type: 'tasks_changed' });
    return generated;
  }

  private getCachedTitles(): Record<string, string> {
    return this.context.globalState.get<Record<string, string>>(GENERATED_TITLES_KEY, {});
  }

  private async saveGeneratedTitle(taskId: string, title: string): Promise<void> {
    const current = { ...this.getCachedTitles(), [taskId]: title };
    await this.context.globalState.update(GENERATED_TITLES_KEY, current);
  }

  private applyCachedTitles(tasks: AgentTask[]): void {
    const cached = this.getCachedTitles();
    for (const t of tasks) {
      if (cached[t.id]) {
        t.title = cached[t.id];
      }
    }
  }

  private scheduleAutoTitles(tasks: AgentTask[]): void {
    const cfg = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<TitleGeneratorConfig>('titleGenerator', { enabled: true, backend: 'auto' });
    if (cfg.enabled === false) return;

    const cached = this.getCachedTitles();
    for (const t of tasks) {
      if (cached[t.id] || this.titleAttempted.has(t.id)) continue;
      if (!needsSmartTitle(t)) continue;
      this.titleAttempted.add(t.id);
      this.titleQueue.push(t.id);
    }
    void this.drainTitleQueue();
  }

  private async drainTitleQueue(): Promise<void> {
    if (this.processingTitleQueue) return;
    this.processingTitleQueue = true;
    try {
      const cfg = vscode.workspace
        .getConfiguration('agentTaskManager')
        .get<TitleGeneratorConfig>('titleGenerator', { enabled: true, backend: 'auto' });
      if (cfg.enabled === false) {
        this.titleQueue.length = 0;
        return;
      }
      while (this.titleQueue.length > 0) {
        const taskId = this.titleQueue.shift()!;
        const task = this.getTask(taskId);
        if (!task) continue;
        const detail = await this.getTaskDetail(taskId).catch(() => null);
        const input = buildTitleInputFromTaskAndLogs(task, detail?.logs ?? []);
        const generated = await generateSmartTitle(input, cfg).catch(() => null);
        if (generated) {
          await this.saveGeneratedTitle(taskId, generated);
          const latest = this.getTask(taskId);
          if (latest) latest.title = generated;
          this._onDidChange.fire({ type: 'tasks_changed' });
        }
      }
    } finally {
      this.processingTitleQueue = false;
    }
  }

  async resumeInTerminal(
    taskId: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): Promise<void> {
    const task = this.getTask(taskId);
    if (!task) {
      vscode.window.showErrorMessage('Task not found.');
      return;
    }
    const provider = this.providers.get(task.hostId);
    if (!provider) return;

    const cmd = await provider.buildResumeCommand(taskId, model, sessionOptions);
    if (!cmd) {
      const pick = await vscode.window.showWarningMessage(
        `${task.agentName} does not expose a direct CLI resume command. Hand off this task to a local CLI agent instead?`,
        'Takeover / Handoff',
        'Cancel',
      );
      if (pick === 'Takeover / Handoff') {
        await vscode.commands.executeCommand('agentTaskManager.takeoverTask', task);
      }
      return;
    }

    if (task.hostKind === 'remote-daemon') {
      vscode.window.showInformationMessage(
        `Remote daemon task resume command: ${cmd.displayCommand} (use Continue or Takeover Locally to run directly).`,
      );
      return;
    }

    this.terminalManager.runCommandInTerminal(
      task.id,
      `${task.agentName}: ${task.title}`,
      cmd,
      { adapterId: task.adapterId, taskId: task.id },
    );
  }

  async continueTask(
    taskId: string,
    options: ContinueTaskOptions,
  ): Promise<ContinueTaskResult> {
    const task = this.getTask(taskId);
    if (!task) {
      return { started: false, mode: options.mode ?? 'headless', error: 'Task not found' };
    }
    const provider = this.providers.get(task.hostId);
    if (!provider) {
      return { started: false, mode: options.mode ?? 'headless', error: 'Host provider unavailable' };
    }

    // If a local persistent tmux/screen terminal session is live for this task (e.g. running
    // directly on a remote machine via VS Code Remote-SSH), inject the new instruction directly!
    if (task.hostKind === 'local' && options.mode !== 'interactive' && options.prompt.trim()) {
      const liveMux = await this.terminalManager.findLiveSessionForTask(task);
      if (liveMux) {
        const sent = await this.terminalManager.sendInputToLiveSession(liveMux, options.prompt);
        if (sent.ok) {
          return {
            started: true,
            mode: 'headless',
            taskId,
            remoteSession: {
              runId: liveMux.sessionName,
              mux: liveMux.backend,
              sessionName: liveMux.sessionName,
              alive: true,
            },
            output: `Sent instruction to live persistent session (${liveMux.backend}:${liveMux.sessionName}).`,
          };
        }
      }
    }

    const result = await provider.continueTask(taskId, options);
    if (options.model) {
      await this.persistModelOverride(taskId, options.model);
    }

    if (result.started && result.mode === 'interactive' && result.command) {
      if (task.hostKind !== 'remote-daemon') {
        this.terminalManager.runCommandInTerminal(
          task.id,
          `${task.agentName}: ${task.title}`,
          result.command,
          { adapterId: task.adapterId, taskId: task.id },
        );
      }
    }
    return result;
  }

  async takeoverTask(
    taskId: string,
    options: TakeoverOptions & { executeLocally?: boolean },
  ): Promise<ContinueTaskResult> {
    const task = this.getTask(taskId);
    if (!task) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Task not found' };
    }
    const sourceProvider = this.providers.get(task.hostId);
    if (!sourceProvider) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Source host provider not found' };
    }

    // Cross-host takeover: pull remote worklog and take over on Local Machine!
    if (task.hostKind !== 'local' && options.executeLocally) {
      const detail = await sourceProvider.getTaskDetail(taskId);
      if (!detail) {
        return { started: false, mode: options.mode ?? 'interactive', error: 'Failed to fetch remote task worklog' };
      }
      if (options.stopSource && detail.task.pid) {
        await sourceProvider.stopTask(taskId);
      }
      const targetAdapterId = options.targetAdapterId || 'claude-code';
      const targetAdapter = this.registry.get(targetAdapterId);
      if (!targetAdapter) {
        return { started: false, mode: options.mode ?? 'interactive', error: `Target adapter ${targetAdapterId} not found` };
      }

      const bundle = buildHandoffBundle(detail.task, detail.logs, options.additionalInstruction);
      const handoffFile = await writeHandoffFile(bundle);
      const localCwd =
        options.targetCwd ||
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
        process.cwd();

      const singleLineSummary = bundle.compactPrompt.replace(/\s+/g, ' ').trim();
      const conciseBundle = {
        ...bundle,
        markdownPrompt: `Take over remote task from ${detail.task.hostName}. Read full handoff context at ${handoffFile}. Summary: ${singleLineSummary}`,
      };

      const cmd =
        targetAdapter.buildHandoffCommand?.(
          conciseBundle,
          localCwd,
          options.targetModel,
          options.mode ?? 'interactive',
          options.sessionOptions,
        ) ??
        targetAdapter.buildNewTaskCommand?.(
          conciseBundle.markdownPrompt,
          localCwd,
          options.targetModel,
          options.sessionOptions,
        );

      if (!cmd) {
        return { started: false, mode: options.mode ?? 'interactive', error: `${targetAdapter.name} cannot accept CLI handoff` };
      }

      this.beginAutoTitleForNewLaunch({
        adapterId: targetAdapterId,
        hostId: 'local',
        input: {
          rawTitle: detail.task.title,
          agentName: targetAdapter.name,
          cwd: localCwd,
          firstUserMessage: options.additionalInstruction || detail.task.title,
          recentMessages: [detail.task.title],
        },
      });

      if (options.targetAdapterId) {
        await this.recordAgentUsage(options.targetAdapterId);
      }

      this.terminalManager.runCommandInTerminal(
        `handoff:${task.id}`,
        `Takeover → ${targetAdapter.name}`,
        cmd,
      );
      return { started: true, mode: 'interactive', command: cmd };
    }

    // Same-host takeover (local, remote-daemon, or SSH)
    if (options.targetAdapterId) {
      await this.recordAgentUsage(options.targetAdapterId);
    }
    const isNewSessionTakeover =
      (options.targetAdapterId && options.targetAdapterId !== task.adapterId) ||
      Boolean(options.additionalInstruction);
    if (isNewSessionTakeover) {
      const targetAdapterId = options.targetAdapterId || task.adapterId;
      const targetAdapter = this.registry.get(targetAdapterId);
      this.beginAutoTitleForNewLaunch({
        adapterId: targetAdapterId,
        hostId: task.hostId,
        input: {
          rawTitle: task.title,
          agentName: targetAdapter?.name ?? targetAdapterId,
          cwd: options.targetCwd || task.cwd,
          firstUserMessage: options.additionalInstruction || task.title,
          recentMessages: [task.title],
        },
      });
    }

    const result = await sourceProvider.takeoverTask(taskId, options);
    if (result.started && result.mode === 'interactive' && result.command) {
      if (task.hostKind !== 'remote-daemon') {
        const targetLabel =
          this.registry.get(options.targetAdapterId || task.adapterId)?.name ?? task.agentName;
        this.terminalManager.runCommandInTerminal(
          `takeover:${task.id}`,
          `Takeover → ${targetLabel}`,
          result.command,
        );
      }
    }
    return result;
  }

  async switchModel(
    taskId: string,
    newModel: string,
    sessionOptions?: Record<string, string>,
  ): Promise<SwitchModelResult> {
    const task = this.getTask(taskId);
    if (!task) {
      return { success: false, taskId, newModel, message: 'Task not found' };
    }
    const provider = this.providers.get(task.hostId);
    if (!provider) {
      return { success: false, taskId, newModel, message: 'Provider not found' };
    }
    const res = await provider.switchModel(taskId, newModel, sessionOptions);
    if (res.success) {
      if (newModel) {
        task.preferredModel = newModel;
        await this.persistModelOverride(taskId, newModel);
      }
      if (sessionOptions) {
        task.sessionOptions = sessionOptions;
      }
      this._onDidChange.fire({ type: 'tasks_changed' });
    }
    return res;
  }

  async stopTask(taskId: string): Promise<boolean> {
    const task = this.getTask(taskId);
    if (!task) return false;
    const provider = this.providers.get(task.hostId);
    if (!provider) return false;
    const stoppedProvider = await provider.stopTask(taskId);
    const stoppedMux = await this.terminalManager.stopPersistentSession(taskId);
    const stopped = stoppedProvider || stoppedMux;
    if (stopped) {
      task.status = 'idle';
      task.pid = undefined;
      this._onDidChange.fire({ type: 'tasks_changed' });
    }
    return stopped;
  }

  async startNewTask(
    options: Omit<StartTaskOptions, 'cwd'> & { hostId?: string; cwd?: string },
  ): Promise<ContinueTaskResult> {
    const hostId = options.hostId || 'local';
    const provider = this.providers.get(hostId);
    if (!provider) {
      return {
        started: false,
        mode: options.mode === 'interactive' ? 'interactive' : 'headless',
        error: `Host "${hostId}" is not available.`,
      };
    }

    const adapter = this.registry.get(options.adapterId);
    const adapterName = adapter?.name ?? options.adapterId;
    const defaultCwd =
      provider.kind === 'local'
        ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.env.HOME || '/'
        : '~';
    const targetCwd = options.cwd?.trim() || defaultCwd;
    const mode =
      options.mode ??
      (provider.kind === 'ssh'
        ? 'background'
        : provider.kind === 'remote-daemon'
          ? 'headless'
          : 'interactive');

    const result = await provider.startNewTask({
      adapterId: options.adapterId,
      prompt: options.prompt,
      cwd: targetCwd,
      model: options.model,
      sessionOptions: options.sessionOptions,
      mode,
    });
    if (!result.started) {
      return result;
    }

    await Promise.all([
      this.context.globalState.update(LAST_NEW_TASK_HOST_KEY, hostId),
      this.recordHostCwd(hostId, targetCwd),
      this.recordAgentUsage(options.adapterId),
    ]);

    this.beginAutoTitleForNewLaunch({
      adapterId: options.adapterId,
      hostId,
      input: options.prompt.trim()
        ? {
            rawTitle: options.prompt.trim(),
            agentName: adapterName,
            cwd: targetCwd,
            firstUserMessage: options.prompt.trim(),
          }
        : undefined,
    });

    if (result.mode === 'interactive' && result.command && provider.kind !== 'remote-daemon') {
      const hostPrefix = provider.kind === 'local' ? '' : `[${provider.name}] `;
      const termLabel = options.prompt.trim()
        ? `${hostPrefix}${adapterName}: ${options.prompt.trim().slice(0, 26)}`
        : `${hostPrefix}New ${adapterName}`;
      this.terminalManager.runCommandInTerminal(
        `new:${hostId}:${options.adapterId}:${Date.now()}`,
        termLabel,
        result.command,
        { adapterId: options.adapterId },
      );
    }

    return result;
  }

  private beginAutoTitleForNewLaunch(params: {
    adapterId: string;
    hostId: string;
    input?: TitleGenerationInput;
  }): void {
    const cfg = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<TitleGeneratorConfig>('titleGenerator', { enabled: true, backend: 'auto' });
    if (cfg.enabled === false) return;

    const knownTaskIds = new Set(
      this.tasks
        .filter((t) => t.hostId === params.hostId && t.adapterId === params.adapterId)
        .map((t) => t.id),
    );

    const pending: PendingLaunchTitle = {
      adapterId: params.adapterId,
      hostId: params.hostId,
      knownTaskIds,
      createdAtMs: Date.now(),
      needsPromptFromDisk: !params.input,
    };
    this.pendingLaunchTitles.push(pending);

    if (params.input) {
      void generateSmartTitle(params.input, cfg)
        .then(async (generated) => {
          if (!generated) return;
          pending.resolvedTitle = generated;
          if (pending.boundTaskId) {
            await this.saveGeneratedTitle(pending.boundTaskId, generated);
            const t = this.getTask(pending.boundTaskId);
            if (t) t.title = generated;
            this._onDidChange.fire({ type: 'tasks_changed' });
          } else {
            await this.bindPendingLaunchTitles(this.tasks);
          }
        })
        .catch(() => {});
    }

    // Trigger quick follow-up scans so the newly created session is discovered & named promptly
    for (const delayMs of [2500, 6500, 13000]) {
      const timer = setTimeout(() => {
        this.followUpTimers.delete(timer);
        void this.refreshAll();
      }, delayMs);
      this.followUpTimers.add(timer);
    }
  }

  private async bindPendingLaunchTitles(tasks: AgentTask[]): Promise<void> {
    const now = Date.now();
    // Prune stale pending launch records (> 2 minutes old)
    for (let i = this.pendingLaunchTitles.length - 1; i >= 0; i--) {
      if (now - this.pendingLaunchTitles[i].createdAtMs > 120_000) {
        this.pendingLaunchTitles.splice(i, 1);
      }
    }

    for (let i = this.pendingLaunchTitles.length - 1; i >= 0; i--) {
      const pending = this.pendingLaunchTitles[i];
      const candidate = pending.boundTaskId
        ? tasks.find((t) => t.id === pending.boundTaskId)
        : tasks.find(
            (t) =>
              t.hostId === pending.hostId &&
              t.adapterId === pending.adapterId &&
              !t.isSubagent &&
              !pending.knownTaskIds.has(t.id),
          );

      if (!candidate) continue;
      pending.boundTaskId = candidate.id;

      if (pending.resolvedTitle) {
        await this.saveGeneratedTitle(candidate.id, pending.resolvedTitle);
        candidate.title = pending.resolvedTitle;
        this.titleAttempted.add(candidate.id);
        this.pendingLaunchTitles.splice(i, 1);
      } else if (pending.needsPromptFromDisk && (candidate.messageCount ?? 0) > 0) {
        // Blank interactive session now has its first user turn on disk -> force AI naming!
        this.pendingLaunchTitles.splice(i, 1);
        if (!this.titleAttempted.has(candidate.id)) {
          this.titleAttempted.add(candidate.id);
          this.titleQueue.unshift(candidate.id);
          void this.drainTitleQueue();
        }
      }
    }
  }

  private async persistModelOverride(taskId: string, model: string): Promise<void> {
    const current = this.context.globalState.get<Record<string, string>>(
      MODEL_OVERRIDES_KEY,
      {},
    );
    current[taskId] = model;
    await this.context.globalState.update(MODEL_OVERRIDES_KEY, current);
  }

  private restartAutoRefresh(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    const sec = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<number>('refreshIntervalSeconds', 15);
    const ms = Math.max(3, sec) * 1000;
    this.refreshTimer = setInterval(() => {
      void this.refreshAll();
    }, ms);
  }

  private disposeProviders(): void {
    for (const unsub of this.unsubscribes) unsub();
    this.unsubscribes = [];
    for (const provider of this.providers.values()) {
      provider.dispose();
    }
    this.providers.clear();
  }

  dispose(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    for (const timer of this.followUpTimers) clearTimeout(timer);
    this.followUpTimers.clear();
    this.disposeProviders();
    this.terminalManager.dispose();
    this._onDidChange.dispose();
  }
}
