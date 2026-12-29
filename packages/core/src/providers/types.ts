import type {
  AgentInfo,
  AgentTask,
  CommandSpec,
  ContinueTaskOptions,
  ContinueTaskResult,
  DaemonEvent,
  DownloadFileResult,
  HostKind,
  HostMetrics,
  HostStatus,
  ReadFileResult,
  StartTaskOptions,
  SwitchModelResult,
  TakeoverOptions,
  TaskDetail,
} from '../types.js';

export interface TaskHostProvider {
  readonly id: string;
  readonly name: string;
  readonly kind: HostKind;

  getStatus(): HostStatus;
  getMetrics(): Promise<HostMetrics | null>;
  listTasks(): Promise<AgentTask[]>;
  getTaskDetail(taskId: string): Promise<TaskDetail | null>;
  readFile?(filePath: string, cwd?: string): Promise<ReadFileResult>;
  downloadFile?(
    filePath: string,
    localCacheRoot: string,
    cwd?: string,
  ): Promise<DownloadFileResult>;
  listAgents(): Promise<AgentInfo[]>;
  buildResumeCommand(
    taskId: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): Promise<CommandSpec | undefined>;
  startNewTask(options: StartTaskOptions): Promise<ContinueTaskResult>;
  continueTask(taskId: string, options: ContinueTaskOptions): Promise<ContinueTaskResult>;
  takeoverTask(taskId: string, options: TakeoverOptions): Promise<ContinueTaskResult>;
  switchModel(
    taskId: string,
    newModel: string,
    sessionOptions?: Record<string, string>,
  ): Promise<SwitchModelResult>;
  stopTask(taskId: string): Promise<boolean>;
  onEvent(listener: (event: DaemonEvent) => void): () => void;
  dispose(): void;
}
