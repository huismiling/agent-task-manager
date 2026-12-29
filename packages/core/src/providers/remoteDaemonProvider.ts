import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  makeTaskId,
  parseTaskId,
  type AgentInfo,
  type AgentTask,
  type CommandSpec,
  type ContinueTaskOptions,
  type ContinueTaskResult,
  type DaemonEvent,
  type HostMetrics,
  type HostStatus,
  type ReadFileResult,
  type RemoteDaemonConfig,
  type StartTaskOptions,
  type SwitchModelResult,
  type TakeoverOptions,
  type TaskDetail,
} from '../types.js';
import type { TaskHostProvider } from './types.js';

export class RemoteDaemonProvider implements TaskHostProvider {
  readonly id: string;
  readonly name: string;
  readonly kind = 'remote-daemon' as const;

  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly emitter = new EventEmitter();
  private ws?: WebSocket;
  private reconnectTimer?: NodeJS.Timeout;
  private disposed = false;
  private connected = false;
  private lastError?: string;
  private lastSyncAt?: string;
  private taskCache = new Map<string, AgentTask>();
  private lastMetrics?: HostMetrics;
  private remoteIdMap = new Map<string, string>(); // composite local taskId -> remote taskId

  constructor(config: RemoteDaemonConfig) {
    this.id = config.id;
    this.name = config.name;
    this.baseUrl = config.url.replace(/\/+$/, '');
    this.token = config.token;
    this.connectWebSocket();
  }

  getStatus(): HostStatus {
    const tasks = Array.from(this.taskCache.values());
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      connected: this.connected,
      endpoint: this.baseUrl,
      taskCount: tasks.length,
      runningCount: tasks.filter((t) => t.status === 'running').length,
      lastSyncAt: this.lastSyncAt,
      error: this.lastError,
      metrics: this.lastMetrics,
    };
  }

  async getMetrics(): Promise<HostMetrics | null> {
    try {
      const data = await this.requestJson<{ metrics: HostMetrics }>('/api/metrics');
      if (data.metrics) {
        this.lastMetrics = {
          ...data.metrics,
          hostId: this.id,
          hostName: this.name,
        };
        return this.lastMetrics;
      }
      return this.lastMetrics ?? null;
    } catch {
      return this.lastMetrics ?? null;
    }
  }

  async listTasks(): Promise<AgentTask[]> {
    try {
      const data = await this.requestJson<{ tasks: AgentTask[] }>('/api/tasks');
      this.connected = true;
      this.lastError = undefined;
      this.lastSyncAt = new Date().toISOString();

      const nextCache = new Map<string, AgentTask>();
      const nextMap = new Map<string, string>();
      const normalized = (data.tasks ?? []).map((t) => {
        const localId = makeTaskId(this.id, t.adapterId, t.sessionId);
        nextMap.set(localId, t.id);
        const mapped: AgentTask = {
          ...t,
          id: localId,
          hostId: this.id,
          hostName: this.name,
          hostKind: this.kind,
          parentTaskId: t.parentSessionId
            ? makeTaskId(this.id, t.adapterId, t.parentSessionId)
            : undefined,
        };
        nextCache.set(localId, mapped);
        return mapped;
      });

      this.taskCache = nextCache;
      this.remoteIdMap = nextMap;
      return normalized;
    } catch (err) {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      return [];
    }
  }

  async getTaskDetail(taskId: string): Promise<TaskDetail | null> {
    const remoteId = this.toRemoteTaskId(taskId);
    try {
      const detail = await this.requestJson<TaskDetail>(
        `/api/tasks/${encodeURIComponent(remoteId)}`,
      );
      const remappedTask: AgentTask = {
        ...detail.task,
        id: taskId,
        hostId: this.id,
        hostName: this.name,
        hostKind: this.kind,
        parentTaskId: detail.task.parentSessionId
          ? makeTaskId(this.id, detail.task.adapterId, detail.task.parentSessionId)
          : undefined,
      };
      const subagents = Array.from(this.taskCache.values())
        .filter((t) => t.parentTaskId === taskId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const parentTask = remappedTask.parentTaskId
        ? this.taskCache.get(remappedTask.parentTaskId)
        : undefined;
      return {
        ...detail,
        task: remappedTask,
        subagents,
        parentTask,
      };
    } catch {
      return null;
    }
  }

  async readFile(filePath: string, cwd?: string): Promise<ReadFileResult> {
    try {
      const params = new URLSearchParams({ path: filePath });
      if (cwd) params.set('cwd', cwd);
      return await this.requestJson<ReadFileResult>(`/api/files?${params.toString()}`);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listAgents(): Promise<AgentInfo[]> {
    try {
      const data = await this.requestJson<{ agents: AgentInfo[] }>('/api/agents');
      return data.agents ?? [];
    } catch {
      return [];
    }
  }

  async buildResumeCommand(taskId: string, model?: string): Promise<CommandSpec | undefined> {
    const remoteId = this.toRemoteTaskId(taskId);
    try {
      const data = await this.requestJson<{ command?: CommandSpec }>(
        `/api/tasks/${encodeURIComponent(remoteId)}/resume-command${model ? `?model=${encodeURIComponent(model)}` : ''}`,
      );
      return data.command;
    } catch {
      return undefined;
    }
  }

  async startNewTask(options: StartTaskOptions): Promise<ContinueTaskResult> {
    return this.requestJson<ContinueTaskResult>('/api/tasks/start', {
      method: 'POST',
      body: JSON.stringify({
        ...options,
        mode: options.mode ?? 'headless',
      }),
    });
  }

  async continueTask(
    taskId: string,
    options: ContinueTaskOptions,
  ): Promise<ContinueTaskResult> {
    const remoteId = this.toRemoteTaskId(taskId);
    return this.requestJson<ContinueTaskResult>(
      `/api/tasks/${encodeURIComponent(remoteId)}/continue`,
      {
        method: 'POST',
        body: JSON.stringify(options),
      },
    );
  }

  async takeoverTask(
    taskId: string,
    options: TakeoverOptions,
  ): Promise<ContinueTaskResult> {
    const remoteId = this.toRemoteTaskId(taskId);
    return this.requestJson<ContinueTaskResult>(
      `/api/tasks/${encodeURIComponent(remoteId)}/takeover`,
      {
        method: 'POST',
        body: JSON.stringify(options),
      },
    );
  }

  async switchModel(
    taskId: string,
    newModel: string,
    sessionOptions?: Record<string, string>,
  ): Promise<SwitchModelResult> {
    const remoteId = this.toRemoteTaskId(taskId);
    const res = await this.requestJson<SwitchModelResult>(
      `/api/tasks/${encodeURIComponent(remoteId)}/model`,
      {
        method: 'POST',
        body: JSON.stringify({ model: newModel, sessionOptions }),
      },
    );
    const cached = this.taskCache.get(taskId);
    if (cached && res.success) {
      if (newModel) cached.preferredModel = newModel;
      if (sessionOptions) cached.sessionOptions = sessionOptions;
    }
    return { ...res, taskId };
  }

  async stopTask(taskId: string): Promise<boolean> {
    const remoteId = this.toRemoteTaskId(taskId);
    try {
      const res = await this.requestJson<{ stopped: boolean }>(
        `/api/tasks/${encodeURIComponent(remoteId)}/stop`,
        { method: 'POST' },
      );
      return Boolean(res.stopped);
    } catch {
      return false;
    }
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = undefined;
    }
    this.emitter.removeAllListeners();
  }

  private toRemoteTaskId(localCompositeId: string): string {
    const mapped = this.remoteIdMap.get(localCompositeId);
    if (mapped) return mapped;
    const parsed = parseTaskId(localCompositeId);
    if (!parsed) return localCompositeId;
    return makeTaskId('local', parsed.adapterId, parsed.sessionId);
  }

  private toLocalTaskId(remoteTaskId: string): string {
    for (const [localId, remId] of this.remoteIdMap.entries()) {
      if (remId === remoteTaskId) return localId;
    }
    const parsed = parseTaskId(remoteTaskId);
    if (!parsed) return remoteTaskId;
    return makeTaskId(this.id, parsed.adapterId, parsed.sessionId);
  }

  private async requestJson<T>(endpoint: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Daemon HTTP ${res.status}: ${text || res.statusText}`);
    }
    return (await res.json()) as T;
  }

  private connectWebSocket(): void {
    if (this.disposed) return;
    const wsUrl = this.baseUrl.replace(/^http/i, 'ws') + '/ws';
    const headers: Record<string, string> = this.token
      ? { Authorization: `Bearer ${this.token}` }
      : {};

    try {
      const ws = new WebSocket(wsUrl, { headers });
      this.ws = ws;

      ws.on('open', () => {
        this.connected = true;
        this.lastError = undefined;
      });

      ws.on('message', (raw) => {
        try {
          const event = JSON.parse(raw.toString('utf8')) as DaemonEvent;
          if (event.type === 'tasks_updated') {
            const remapped = event.tasks.map((t) => {
              const localId = makeTaskId(this.id, t.adapterId, t.sessionId);
              this.remoteIdMap.set(localId, t.id);
              const mapped: AgentTask = {
                ...t,
                id: localId,
                hostId: this.id,
                hostName: this.name,
                hostKind: this.kind,
              };
              this.taskCache.set(localId, mapped);
              return mapped;
            });
            this.emitter.emit('event', {
              ...event,
              hostId: this.id,
              tasks: remapped,
            });
          } else if (event.type === 'log_chunk') {
            this.emitter.emit('event', {
              ...event,
              taskId: this.toLocalTaskId(event.taskId),
            });
          } else if (event.type === 'host_metrics') {
            this.lastMetrics = {
              ...event.metrics,
              hostId: this.id,
              hostName: this.name,
            };
            this.emitter.emit('event', {
              ...event,
              hostId: this.id,
              metrics: this.lastMetrics,
            });
          } else if (event.type === 'task_status') {
            const localId = this.toLocalTaskId(event.taskId);
            const cached = this.taskCache.get(localId);
            if (cached) {
              cached.status = event.status;
              cached.pid = event.pid;
            }
            this.emitter.emit('event', {
              ...event,
              taskId: localId,
            });
          }
        } catch {
          // ignore malformed event
        }
      });

      ws.on('error', (err) => {
        this.connected = false;
        this.lastError = err.message;
      });

      ws.on('close', () => {
        this.connected = false;
        if (!this.disposed) {
          this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 5000);
        }
      });
    } catch (err) {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }
}
