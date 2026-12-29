import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  attachDetachedRunTailer,
  DetachedRunStore,
  getDefaultRunsDir,
  isPidAlive,
  killDetachedProcessGroup,
  type DetachedRunRecord,
  type LogTailHandle,
} from '../detachedRuns.js';
import { isInternalHelperText } from '../adapters/base.js';
import { buildHandoffBundle, writeHandoffFile } from '../handoff.js';
import { listRunningProcesses, stopProcess } from '../processMonitor.js';
import type { AdapterRegistry } from '../registry.js';
import { collectLocalHostMetrics } from '../systemMetrics.js';
import {
  makeTaskId,
  type AgentInfo,
  type AgentModelOptionInput,
  type AgentTask,
  type CommandSpec,
  type ContinueTaskOptions,
  type ContinueTaskResult,
  type DaemonEvent,
  type HostMetrics,
  type HostStatus,
  type ReadFileResult,
  type ScanContext,
  type StartTaskOptions,
  type SwitchModelResult,
  type TakeoverOptions,
  type TaskDetail,
  type WorkLogEntry,
} from '../types.js';
import type { TaskHostProvider } from './types.js';

export interface LocalProviderOptions {
  hostId?: string;
  hostName?: string;
  homeDir?: string;
  runsDir?: string;
  workspaces?: string[];
  maxTasksPerAdapter?: number;
  defaultModels?: Record<string, string>;
  customAgentModels?: Record<string, AgentModelOptionInput[]>;
  modelOverrides?: Record<string, string>;
}

export class LocalHostProvider implements TaskHostProvider {
  readonly id: string;
  readonly name: string;
  readonly kind = 'local' as const;

  private readonly emitter = new EventEmitter();
  private readonly runStore: DetachedRunStore;
  private readonly activeRuns = new Map<string, { record: DetachedRunRecord; tailer: LogTailHandle }>();
  private readonly liveLogs = new Map<string, WorkLogEntry[]>();
  private readonly modelOverrides: Record<string, string>;
  private readonly sessionOptionOverrides: Record<string, Record<string, string>> = {};
  private readonly defaultModels: Record<string, string>;
  private customAgentModels: Record<string, AgentModelOptionInput[]>;
  private taskCache = new Map<string, AgentTask>();
  private lastMetrics?: { data: HostMetrics; expiresAt: number };
  private lastSyncAt?: string;
  private workspaces: string[];
  private maxTasksPerAdapter: number;
  private homeDir: string;
  private reattachedPromise: Promise<void>;

  constructor(
    private readonly registry: AdapterRegistry,
    options: LocalProviderOptions = {},
  ) {
    this.id = options.hostId ?? 'local';
    this.name = options.hostName ?? 'Local Machine';
    this.homeDir = options.homeDir ?? os.homedir();
    this.runStore = new DetachedRunStore(options.runsDir ?? getDefaultRunsDir(this.homeDir));
    this.workspaces = options.workspaces ?? [];
    this.maxTasksPerAdapter = options.maxTasksPerAdapter ?? 40;
    this.defaultModels = { ...(options.defaultModels ?? {}) };
    this.customAgentModels = { ...(options.customAgentModels ?? {}) };
    this.modelOverrides = { ...(options.modelOverrides ?? {}) };
    this.reattachedPromise = this.reattachPersistedRuns();
  }

  updateConfig(patch: Partial<LocalProviderOptions>): void {
    if (patch.workspaces) this.workspaces = patch.workspaces;
    if (patch.maxTasksPerAdapter) this.maxTasksPerAdapter = patch.maxTasksPerAdapter;
    if (patch.defaultModels) Object.assign(this.defaultModels, patch.defaultModels);
    if (patch.customAgentModels) this.customAgentModels = { ...patch.customAgentModels };
    if (patch.modelOverrides) Object.assign(this.modelOverrides, patch.modelOverrides);
    if (patch.homeDir) this.homeDir = patch.homeDir;
  }

  getModelOverrides(): Record<string, string> {
    return { ...this.modelOverrides };
  }

  getStatus(): HostStatus {
    const tasks = Array.from(this.taskCache.values());
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      connected: true,
      endpoint: this.homeDir,
      taskCount: tasks.length,
      runningCount: tasks.filter((t) => t.status === 'running').length,
      lastSyncAt: this.lastSyncAt,
      metrics: this.lastMetrics?.data,
    };
  }

  async getMetrics(): Promise<HostMetrics | null> {
    const now = Date.now();
    if (this.lastMetrics && this.lastMetrics.expiresAt > now) {
      return this.lastMetrics.data;
    }
    try {
      const data = await collectLocalHostMetrics(this.id, this.name);
      this.lastMetrics = { data, expiresAt: now + 2000 };
      return data;
    } catch {
      return this.lastMetrics?.data ?? null;
    }
  }

  async listTasks(): Promise<AgentTask[]> {
    await this.reattachedPromise;
    const ctx = await this.buildScanContext();
    const adapters = this.registry.list();
    const results = await Promise.all(
      adapters.map((adapter) => adapter.listTasks(ctx).catch(() => [] as AgentTask[])),
    );

    const allTasks: AgentTask[] = [];
    const nextCache = new Map<string, AgentTask>();

    for (const list of results) {
      for (const rawTask of list) {
        if (isInternalHelperText(rawTask.title)) continue;
        const normalizedId = makeTaskId(this.id, rawTask.adapterId, rawTask.sessionId);
        const active = this.activeRuns.get(normalizedId);
        const activeAlive = active ? isPidAlive(active.record.pid) : false;
        const task: AgentTask = {
          ...rawTask,
          id: normalizedId,
          hostId: this.id,
          hostName: this.name,
          hostKind: this.kind,
          parentTaskId: rawTask.parentSessionId
            ? makeTaskId(this.id, rawTask.adapterId, rawTask.parentSessionId)
            : rawTask.parentTaskId,
          preferredModel: this.modelOverrides[normalizedId] ?? rawTask.preferredModel,
          sessionOptions: this.sessionOptionOverrides[normalizedId] ?? rawTask.sessionOptions,
          status: activeAlive ? 'running' : rawTask.status,
          pid: activeAlive ? active?.record.pid : rawTask.pid,
        };
        allTasks.push(task);
        nextCache.set(task.id, task);
      }
    }

    allTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    this.taskCache = nextCache;
    this.lastSyncAt = new Date().toISOString();
    return allTasks;
  }

  async getTaskDetail(taskId: string): Promise<TaskDetail | null> {
    let task = this.taskCache.get(taskId);
    if (!task) {
      await this.listTasks();
      task = this.taskCache.get(taskId);
    }
    if (!task) return null;

    const adapter = this.registry.get(task.adapterId);
    if (!adapter) return null;

    const ctx = await this.buildScanContext();
    const [diskLogs, availableModels] = await Promise.all([
      adapter.getTaskLogs(task, ctx).catch(() => [] as WorkLogEntry[]),
      this.registry.resolveAvailableModels(task.adapterId, {
        homeDir: this.homeDir,
        customAgentModels: this.customAgentModels,
        observedModels: this.collectObservedModels(task.adapterId),
      }),
    ]);
    const streamed = this.liveLogs.get(taskId) ?? [];
    const logs = [...diskLogs, ...streamed];
    const subagents = Array.from(this.taskCache.values())
      .filter((t) => t.parentTaskId === taskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const parentTask = task.parentTaskId
      ? this.taskCache.get(task.parentTaskId)
      : undefined;

    return {
      task,
      logs,
      availableModels,
      optionDefinitions: adapter.optionDefinitions,
      subagents,
      parentTask,
    };
  }

  async readFile(filePath: string, cwd?: string): Promise<ReadFileResult> {
    const maxBytes = 64 * 1024 * 1024;
    let cleaned = filePath.trim();
    if (!cleaned) return { ok: false, error: 'Empty file path' };
    if (cleaned === '~') cleaned = this.homeDir;
    else if (cleaned.startsWith('~/')) cleaned = path.join(this.homeDir, cleaned.slice(2));

    const candidates: string[] = [];
    if (path.isAbsolute(cleaned)) {
      candidates.push(cleaned);
    } else {
      if (cwd) {
        candidates.push(path.resolve(cwd, cleaned));
        candidates.push(path.resolve(path.dirname(cwd), cleaned));
      }
      for (const ws of this.workspaces) {
        candidates.push(path.resolve(ws, cleaned));
      }
      candidates.push(path.resolve(this.homeDir, cleaned));
    }

    for (const candidate of candidates) {
      try {
        const st = await fs.stat(candidate);
        if (st.isDirectory()) {
          return {
            ok: false,
            resolvedPath: candidate,
            isDirectory: true,
            error: `Path is a directory: ${candidate}`,
          };
        }
        if (!st.isFile()) continue;
        if (st.size > maxBytes) {
          return {
            ok: false,
            resolvedPath: candidate,
            size: st.size,
            error: `File too large (${(st.size / (1024 * 1024)).toFixed(1)} MB > 12 MB limit)`,
          };
        }
        const buf = await fs.readFile(candidate);
        return {
          ok: true,
          resolvedPath: candidate,
          size: st.size,
          contentBase64: buf.toString('base64'),
        };
      } catch {
        // try next candidate
      }
    }
    return { ok: false, error: `File not found: ${filePath}` };
  }

  async listAgents(): Promise<AgentInfo[]> {
    const observedModelsByAdapter: Record<string, string[]> = {};
    for (const t of this.taskCache.values()) {
      const m = t.preferredModel || t.model;
      if (!m) continue;
      observedModelsByAdapter[t.adapterId] = observedModelsByAdapter[t.adapterId] ?? [];
      observedModelsByAdapter[t.adapterId].push(m);
    }
    return this.registry.listAgentInfos({
      homeDir: this.homeDir,
      defaultModels: this.defaultModels,
      customAgentModels: this.customAgentModels,
      observedModelsByAdapter,
    });
  }

  private collectObservedModels(adapterId: string): string[] {
    const out: string[] = [];
    for (const t of this.taskCache.values()) {
      if (t.adapterId !== adapterId) continue;
      if (t.model) out.push(t.model);
      if (t.preferredModel) out.push(t.preferredModel);
    }
    return out;
  }

  async buildResumeCommand(
    taskId: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): Promise<CommandSpec | undefined> {
    const task = await this.ensureTask(taskId);
    if (!task) return undefined;
    const adapter = this.registry.get(task.adapterId);
    if (!adapter?.buildResumeCommand) return undefined;
    const chosenModel = model || task.preferredModel || this.defaultModels[task.adapterId];
    const opts = { ...(this.sessionOptionOverrides[taskId] ?? {}), ...(sessionOptions ?? {}) };
    return adapter.buildResumeCommand(task, chosenModel, opts);
  }

  async startNewTask(options: StartTaskOptions): Promise<ContinueTaskResult> {
    const mode: 'headless' | 'interactive' =
      options.mode === 'headless' ? 'headless' : 'interactive';
    const adapter = this.registry.get(options.adapterId);
    if (!adapter?.buildNewTaskCommand) {
      return {
        started: false,
        mode,
        error: `Agent "${options.adapterId}" does not support launching new CLI tasks.`,
      };
    }

    const effectiveModel = options.model || this.defaultModels[options.adapterId];
    const targetCwd = options.cwd || this.workspaces[0] || this.homeDir;
    const cmd = adapter.buildNewTaskCommand(
      options.prompt,
      targetCwd,
      effectiveModel,
      options.sessionOptions,
    );
    if (!cmd) {
      return {
        started: false,
        mode,
        error: `${adapter.name} could not build a launch command.`,
      };
    }

    if (mode === 'headless') {
      const tempTaskId = `new:${options.adapterId}:${Date.now()}`;
      return this.spawnManagedCommand(tempTaskId, cmd);
    }

    return { started: true, mode: 'interactive', command: cmd };
  }

  async continueTask(
    taskId: string,
    options: ContinueTaskOptions,
  ): Promise<ContinueTaskResult> {
    const task = await this.ensureTask(taskId);
    if (!task) {
      return { started: false, mode: options.mode ?? 'headless', error: 'Task not found' };
    }
    const adapter = this.registry.get(task.adapterId);
    if (!adapter) {
      return { started: false, mode: options.mode ?? 'headless', error: 'Adapter not found' };
    }

    const effectiveModel = options.model || task.preferredModel || this.defaultModels[task.adapterId];
    const effectiveOptions = {
      ...(this.sessionOptionOverrides[taskId] ?? {}),
      ...(options.sessionOptions ?? {}),
    };
    if (options.model) {
      this.modelOverrides[taskId] = options.model;
      task.preferredModel = options.model;
    }
    if (options.sessionOptions) {
      this.sessionOptionOverrides[taskId] = effectiveOptions;
      task.sessionOptions = effectiveOptions;
    }

    if (options.mode === 'interactive') {
      const cmd = adapter.buildResumeCommand?.(task, effectiveModel, effectiveOptions);
      if (!cmd) {
        return {
          started: false,
          mode: 'interactive',
          error: `${adapter.name} does not support interactive CLI resume. Use Takeover/Handoff to continue in a CLI agent.`,
        };
      }
      return { started: true, mode: 'interactive', command: cmd };
    }

    const cmd = adapter.buildContinueCommand?.(task, options.prompt, effectiveModel, effectiveOptions);
    if (!cmd) {
      return {
        started: false,
        mode: 'headless',
        error: `${adapter.name} does not support headless continuation. Use Takeover/Handoff instead.`,
      };
    }

    this.appendLiveLog(taskId, {
      id: `live-user-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: 'user',
      role: 'user',
      content: options.prompt,
      model: effectiveModel,
    });

    return this.spawnManagedCommand(taskId, cmd);
  }

  async takeoverTask(
    taskId: string,
    options: TakeoverOptions,
  ): Promise<ContinueTaskResult> {
    const detail = await this.getTaskDetail(taskId);
    if (!detail) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Source task not found' };
    }
    const sourceTask = detail.task;

    if (options.stopSource && sourceTask.pid) {
      await this.stopTask(taskId);
    }

    const targetAdapterId = options.targetAdapterId || sourceTask.adapterId;
    const targetAdapter = this.registry.get(targetAdapterId);
    if (!targetAdapter) {
      return {
        started: false,
        mode: options.mode ?? 'interactive',
        error: `Target adapter "${targetAdapterId}" not found`,
      };
    }

    const mode = options.mode ?? 'interactive';
    const targetModel = options.targetModel || this.defaultModels[targetAdapterId];
    const targetCwd = options.targetCwd || sourceTask.cwd || this.workspaces[0] || this.homeDir;

    // Same-agent interactive takeover without extra handoff prompt -> direct native resume!
    if (
      targetAdapterId === sourceTask.adapterId &&
      mode === 'interactive' &&
      !options.additionalInstruction &&
      targetAdapter.buildResumeCommand
    ) {
      const cmd = targetAdapter.buildResumeCommand(sourceTask, targetModel, options.sessionOptions);
      if (cmd) {
        return { started: true, mode: 'interactive', command: cmd };
      }
    }

    const bundle = buildHandoffBundle(sourceTask, detail.logs, options.additionalInstruction);
    const handoffFile = await writeHandoffFile(bundle);
    const singleLineSummary = bundle.compactPrompt.replace(/\s+/g, ' ').trim();
    const conciseBundle = {
      ...bundle,
      markdownPrompt: `Please read the full task handoff context at ${handoffFile} and continue the task. Summary: ${singleLineSummary}`,
    };

    const cmd =
      targetAdapter.buildHandoffCommand?.(
        conciseBundle,
        targetCwd,
        targetModel,
        mode,
        options.sessionOptions,
      ) ??
      targetAdapter.buildNewTaskCommand?.(
        conciseBundle.markdownPrompt,
        targetCwd,
        targetModel,
        options.sessionOptions,
      );

    if (!cmd) {
      return {
        started: false,
        mode,
        error: `${targetAdapter.name} cannot receive CLI handoff commands.`,
      };
    }

    if (mode === 'interactive') {
      return { started: true, mode: 'interactive', command: cmd };
    }

    this.appendLiveLog(taskId, {
      id: `live-handoff-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: 'system',
      role: 'system',
      content: `Handed off task to ${targetAdapter.name}${targetModel ? ` (${targetModel})` : ''}. Handoff context: ${handoffFile}`,
    });

    return this.spawnManagedCommand(taskId, cmd);
  }

  async switchModel(
    taskId: string,
    newModel: string,
    sessionOptions?: Record<string, string>,
  ): Promise<SwitchModelResult> {
    const task = await this.ensureTask(taskId);
    if (!task) {
      return {
        success: false,
        taskId,
        newModel,
        message: 'Task not found',
      };
    }
    const previousModel = task.preferredModel ?? task.model;
    if (newModel) {
      this.modelOverrides[taskId] = newModel;
      task.preferredModel = newModel;
    }
    if (sessionOptions) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(sessionOptions)) {
        if (v) cleaned[k] = v;
      }
      this.sessionOptionOverrides[taskId] = cleaned;
      task.sessionOptions = cleaned;
    }
    this.taskCache.set(taskId, task);

    const optSummary = task.sessionOptions && Object.keys(task.sessionOptions).length > 0
      ? ` (${Object.entries(task.sessionOptions).map(([k, v]) => `${k}=${v}`).join(', ')})`
      : '';

    this.appendLiveLog(taskId, {
      id: `live-model-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: 'status',
      role: 'system',
      content: `Switched model from ${previousModel ?? 'default'} to ${newModel || previousModel || 'default'}${optSummary}`,
      model: newModel || previousModel,
    });

    this.emit({
      type: 'tasks_updated',
      hostId: this.id,
      tasks: Array.from(this.taskCache.values()),
      timestamp: new Date().toISOString(),
    });

    const adapter = this.registry.get(task.adapterId);
    const requiresHandoff = adapter ? !adapter.capabilities.canResumeInteractive : false;

    return {
      success: true,
      taskId,
      previousModel,
      newModel,
      requiresHandoff,
      message: requiresHandoff
        ? `Model preference set to ${newModel}. Use Takeover/Handoff to launch a CLI agent with this model.`
        : `Switched model to ${newModel}. Next Resume or Continue will apply it.`,
    };
  }

  async stopTask(taskId: string): Promise<boolean> {
    await this.reattachedPromise;
    const active = this.activeRuns.get(taskId);
    if (active) {
      const ok = killDetachedProcessGroup(active.record.pid, 'SIGTERM');
      active.tailer.stop();
      this.activeRuns.delete(taskId);
      await this.runStore.removeRecord(taskId, active.record.pid);
      const cached = this.taskCache.get(taskId);
      if (cached) {
        cached.status = 'idle';
        cached.pid = undefined;
      }
      this.emit({
        type: 'task_status',
        taskId,
        status: 'idle',
        message: `Stopped detached agent process (PID ${active.record.pid})`,
      });
      return ok;
    }

    const task = this.taskCache.get(taskId);
    if (task?.pid) {
      const ok = killDetachedProcessGroup(task.pid, 'SIGTERM') || stopProcess(task.pid, 'SIGTERM');
      if (ok) {
        const prevPid = task.pid;
        task.status = 'idle';
        task.pid = undefined;
        this.emit({
          type: 'task_status',
          taskId,
          status: 'idle',
          message: `Sent SIGTERM to PID ${prevPid}`,
        });
      }
      return ok;
    }
    return false;
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  /**
   * Detaches local tailers & listeners without killing running detached agent processes,
   * so VS Code "Reload Window" never interrupts active tasks.
   */
  dispose(): void {
    for (const active of this.activeRuns.values()) {
      active.tailer.stop();
    }
    this.activeRuns.clear();
    this.emitter.removeAllListeners();
  }

  private async reattachPersistedRuns(): Promise<void> {
    try {
      const { alive } = await this.runStore.loadAliveRecords();
      for (const record of alive) {
        this.attachRunTailer(record, true);
      }
    } catch {
      // ignore
    }
  }

  private attachRunTailer(record: DetachedRunRecord, isReattach = false): void {
    const existing = this.activeRuns.get(record.taskId);
    if (existing) {
      existing.tailer.stop();
    }

    if (isReattach) {
      this.appendLiveLog(record.taskId, {
        id: `reattach-${record.runId}`,
        timestamp: new Date().toISOString(),
        kind: 'status',
        role: 'system',
        content: `Re-attached to running background task (PID ${record.pid}) after reload.`,
      });
    }

    const tailer = attachDetachedRunTailer(record, {
      onChunk: (text) => {
        this.appendLiveLog(record.taskId, {
          id: `live-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: new Date().toISOString(),
          kind: 'assistant',
          role: 'assistant',
          content: text,
        });
      },
      onExit: () => {
        this.activeRuns.delete(record.taskId);
        void this.runStore.removeRecord(record.taskId, record.pid);
        const cached = this.taskCache.get(record.taskId);
        if (cached) {
          cached.status = 'completed';
          cached.pid = undefined;
          cached.updatedAt = new Date().toISOString();
        }
        this.emit({
          type: 'task_status',
          taskId: record.taskId,
          status: 'completed',
          message: `Background process (PID ${record.pid}) finished.`,
        });
      },
    });

    this.activeRuns.set(record.taskId, { record, tailer });
  }

  private async ensureTask(taskId: string): Promise<AgentTask | undefined> {
    let task = this.taskCache.get(taskId);
    if (!task) {
      await this.listTasks();
      task = this.taskCache.get(taskId);
    }
    return task;
  }

  private async buildScanContext(): Promise<ScanContext> {
    const runningProcesses = await listRunningProcesses();
    return {
      homeDir: this.homeDir,
      workspaces: this.workspaces,
      maxTasksPerAdapter: this.maxTasksPerAdapter,
      runningProcesses,
      modelOverrides: this.modelOverrides,
    };
  }

  private async spawnManagedCommand(
    taskId: string,
    cmd: CommandSpec,
  ): Promise<ContinueTaskResult> {
    try {
      const fallbackCwd = this.workspaces[0] || this.homeDir;
      const record = await this.runStore.spawnDetached(taskId, cmd, fallbackCwd);
      this.attachRunTailer(record, false);

      const task = this.taskCache.get(taskId);
      if (task) {
        task.status = 'running';
        task.pid = record.pid;
      }

      this.emit({
        type: 'task_status',
        taskId,
        status: 'running',
        pid: record.pid,
        message: `Started detached: ${cmd.displayCommand}`,
      });

      return {
        started: true,
        mode: 'headless',
        command: cmd,
        pid: record.pid,
      };
    } catch (err) {
      return {
        started: false,
        mode: 'headless',
        command: cmd,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private appendLiveLog(taskId: string, entry: WorkLogEntry): void {
    const arr = this.liveLogs.get(taskId) ?? [];
    arr.push(entry);
    if (arr.length > 300) arr.shift();
    this.liveLogs.set(taskId, arr);
    this.emit({ type: 'log_chunk', taskId, entry });
  }

  private emit(event: DaemonEvent): void {
    this.emitter.emit('event', event);
  }
}
