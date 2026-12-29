export type AgentCategory = 'cli' | 'ide' | 'custom';

export type TaskStatus =
  | 'running'
  | 'waiting_input'
  | 'idle'
  | 'completed'
  | 'error'
  | 'unknown';

export type HostKind = 'local' | 'remote-daemon' | 'ssh';

export interface ModelInfo {
  id: string;
  label: string;
  provider?: string;
  tier?: 'flagship' | 'balanced' | 'fast' | 'reasoning';
  familyId?: string;
  familyLabel?: string;
  effort?: string;
  /** Supported reasoning effort options for this model (passed via sessionOptions.effort) */
  supportedEfforts?: string[];
  /** Supported backend/context variants for this model (e.g. ['standard', 'max']) */
  supportedVariants?: string[];
}

export interface AgentOptionChoice {
  value: string;
  label: string;
}

export interface AgentOptionDefinition {
  key: string;
  label: string;
  choices: AgentOptionChoice[];
  defaultValue?: string;
}

export interface AgentCapabilities {
  canResumeInteractive: boolean;
  canContinueHeadless: boolean;
  canSwitchModel: boolean;
  canStopProcess: boolean;
  canReceiveHandoff: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  category: AgentCategory;
  installed: boolean;
  cliCommand?: string;
  version?: string;
  defaultModel?: string;
  configuredModel?: string;
  configPath?: string;
  availableModels: ModelInfo[];
  optionDefinitions?: AgentOptionDefinition[];
  capabilities: AgentCapabilities;
  description: string;
}

export type AgentModelOptionInput =
  | string
  | {
      id: string;
      label?: string;
      provider?: string;
      tier?: ModelInfo['tier'];
    };

export interface NativeAgentConfig {
  model?: string;
  configPath?: string;
}

export interface NativeConfigWriteResult {
  updated: boolean;
  configPath?: string;
  message?: string;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}

export type WorkLogKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'system'
  | 'error'
  | 'status';

export interface WorkLogEntry {
  id: string;
  timestamp: string;
  kind: WorkLogKind;
  role?: 'user' | 'assistant' | 'system' | 'tool';
  title?: string;
  content: string;
  toolName?: string;
  toolInput?: string;
  toolOutput?: string;
  model?: string;
  usage?: TokenUsage;
  files?: string[];
  rawType?: string;
}

export interface RemoteBackgroundSession {
  runId: string;
  mux: 'tmux' | 'screen' | 'pty';
  sessionName: string;
  alive: boolean;
  logPath?: string;
  inboxPath?: string;
}

export interface AgentTask {
  /** Unique composite ID across hosts: `${hostId}::${adapterId}::${sessionId}` */
  id: string;
  sessionId: string;
  adapterId: string;
  agentName: string;
  agentCategory: AgentCategory;
  hostId: string;
  hostName: string;
  hostKind: HostKind;
  title: string;
  summary?: string;
  status: TaskStatus;
  cwd?: string;
  model?: string;
  preferredModel?: string;
  sessionOptions?: Record<string, string>;
  pid?: number;
  sourcePath?: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  usage?: TokenUsage;
  modifiedFiles?: string[];
  isSubagent?: boolean;
  parentSessionId?: string;
  parentTaskId?: string;
  subagentRole?: string;
  subagentType?: string;
  remoteSession?: RemoteBackgroundSession;
  capabilities: AgentCapabilities;
  metadata?: Record<string, unknown>;
}

export interface TaskDetail {
  task: AgentTask;
  logs: WorkLogEntry[];
  availableModels: ModelInfo[];
  optionDefinitions?: AgentOptionDefinition[];
  subagents?: AgentTask[];
  parentTask?: AgentTask;
}

export interface CommandSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  displayCommand: string;
}

export interface ContinueTaskOptions {
  prompt: string;
  model?: string;
  sessionOptions?: Record<string, string>;
  mode?: 'headless' | 'interactive';
}

export interface StartTaskOptions {
  adapterId: string;
  prompt: string;
  cwd: string;
  model?: string;
  sessionOptions?: Record<string, string>;
  mode?: 'headless' | 'interactive' | 'background';
}

export interface AgentUsageRecord {
  count: number;
  lastUsedAt?: number;
}

export interface ReadFileResult {
  ok: boolean;
  resolvedPath?: string;
  contentBase64?: string;
  size?: number;
  isDirectory?: boolean;
  error?: string;
}

export interface DownloadFileResult {
  ok: boolean;
  resolvedPath?: string;
  localPath?: string;
  size?: number;
  mtimeMs?: number;
  cached?: boolean;
  isDirectory?: boolean;
  error?: string;
}

export interface ContinueTaskResult {
  started: boolean;
  mode: 'headless' | 'interactive';
  taskId?: string;
  remoteSession?: RemoteBackgroundSession;
  command?: CommandSpec;
  pid?: number;
  output?: string;
  error?: string;
}

export interface TakeoverOptions {
  targetAdapterId?: string;
  targetModel?: string;
  sessionOptions?: Record<string, string>;
  targetCwd?: string;
  stopSource?: boolean;
  additionalInstruction?: string;
  mode?: 'interactive' | 'headless';
}

export interface HandoffBundle {
  sourceTask: AgentTask;
  generatedAt: string;
  markdownPrompt: string;
  compactPrompt: string;
  recentEntryCount: number;
  modifiedFiles: string[];
}

export interface SwitchModelResult {
  success: boolean;
  taskId: string;
  previousModel?: string;
  newModel: string;
  requiresHandoff?: boolean;
  message: string;
}

export interface RemoteDaemonConfig {
  id: string;
  name: string;
  url: string;
  token?: string;
  enabled?: boolean;
}

export interface SshHostConfig {
  id: string;
  name: string;
  host: string;
  port?: number;
  identityFile?: string;
  remoteCommand?: string;
  remoteWorkspaces?: string[];
  enabled?: boolean;
}

export interface CustomAgentConfig {
  id: string;
  name: string;
  sessionsDir: string;
  fileExtension?: string;
  format?: 'jsonl' | 'json' | 'markdown' | 'text';
  cliCommand: string;
  resumeArgsTemplate?: string;
  continueArgsTemplate?: string;
  modelFlag?: string;
  models?: string[];
}

export type GpuVendor =
  | 'nvidia'
  | 'amd'
  | 'cambricon'
  | 'ascend'
  | 'intel'
  | 'apple'
  | 'mthreads'
  | 'metax'
  | 'hygon'
  | 'biren'
  | 'enflame'
  | 'other';

export interface GpuProcessInfo {
  pid: number;
  name?: string;
  memoryUsedMB?: number;
}

export interface GpuDeviceMetrics {
  index: number;
  vendor: GpuVendor;
  vendorLabel: string;
  name: string;
  utilizationPercent?: number;
  memoryUsedMB?: number;
  memoryTotalMB?: number;
  memoryPercent?: number;
  temperatureC?: number;
  powerDrawW?: number;
  powerLimitW?: number;
  fanPercent?: number;
  driverVersion?: string;
  pcieBusId?: string;
  coreCount?: number;
  unifiedMemory?: boolean;
  processes?: GpuProcessInfo[];
}

export interface CpuMetrics {
  model: string;
  cores: number;
  usagePercent: number;
  loadAvg1m?: number;
  loadAvg5m?: number;
  loadAvg15m?: number;
  speedMHz?: number;
}

export interface MemoryMetrics {
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  usagePercent: number;
  swapUsedBytes?: number;
  swapTotalBytes?: number;
}

export interface DiskMetrics {
  mount: string;
  filesystem?: string;
  usedBytes: number;
  totalBytes: number;
  availableBytes: number;
  usagePercent: number;
}

export interface HostMetrics {
  hostId: string;
  hostName: string;
  hostname: string;
  platform: string;
  arch: string;
  kernel?: string;
  uptimeSeconds: number;
  collectedAt: string;
  cpu: CpuMetrics;
  memory: MemoryMetrics;
  disks: DiskMetrics[];
  gpus: GpuDeviceMetrics[];
  gpuVendorsDetected: GpuVendor[];
  gpuProbeNote?: string;
}

export interface HostStatus {
  id: string;
  name: string;
  kind: HostKind;
  connected: boolean;
  endpoint?: string;
  taskCount: number;
  runningCount: number;
  lastSyncAt?: string;
  error?: string;
  metrics?: HostMetrics;
}

export interface ScanContext {
  homeDir: string;
  workspaces: string[];
  maxTasksPerAdapter: number;
  runningProcesses: RunningProcessInfo[];
  modelOverrides: Record<string, string>;
}

export interface RunningProcessInfo {
  pid: number;
  command: string;
  args: string;
  cwd?: string;
}

export interface AgentAdapter {
  readonly id: string;
  readonly name: string;
  readonly category: AgentCategory;
  readonly cliCommand?: string;
  readonly description: string;
  readonly availableModels: ModelInfo[];
  readonly optionDefinitions?: AgentOptionDefinition[];
  readonly capabilities: AgentCapabilities;

  detectInstalled(): Promise<{ installed: boolean; version?: string }>;
  discoverModels?(homeDir?: string): Promise<ModelInfo[]>;
  readNativeConfig?(homeDir?: string): Promise<NativeAgentConfig>;
  writeNativeDefaultModel?(
    modelId: string,
    homeDir?: string,
  ): Promise<NativeConfigWriteResult>;
  listTasks(ctx: ScanContext): Promise<AgentTask[]>;
  getTaskLogs(task: AgentTask, ctx: ScanContext): Promise<WorkLogEntry[]>;
  buildResumeCommand?(
    task: AgentTask,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec | undefined;
  buildContinueCommand?(
    task: AgentTask,
    prompt: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec | undefined;
  buildNewTaskCommand?(
    prompt: string,
    cwd: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec | undefined;
  buildHandoffCommand?(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
    mode?: 'interactive' | 'headless',
    sessionOptions?: Record<string, string>,
  ): CommandSpec | undefined;
}

export type DaemonEvent =
  | { type: 'tasks_updated'; hostId: string; tasks: AgentTask[]; timestamp: string }
  | { type: 'log_chunk'; taskId: string; entry: WorkLogEntry }
  | { type: 'task_status'; taskId: string; status: TaskStatus; pid?: number; message?: string }
  | { type: 'host_metrics'; hostId: string; metrics: HostMetrics }
  | { type: 'hello'; hostId: string; hostName: string; version: string };

export function makeTaskId(hostId: string, adapterId: string, sessionId: string): string {
  return `${hostId}::${adapterId}::${sessionId}`;
}

export function parseTaskId(taskId: string): {
  hostId: string;
  adapterId: string;
  sessionId: string;
} | null {
  const parts = taskId.split('::');
  if (parts.length < 3) {
    return null;
  }
  return {
    hostId: parts[0],
    adapterId: parts[1],
    sessionId: parts.slice(2).join('::'),
  };
}
