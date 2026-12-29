import * as os from 'node:os';
import * as path from 'node:path';
import { findMatchingProcess } from '../processMonitor.js';
import {
  makeTaskId,
  type AgentAdapter,
  type AgentOptionDefinition,
  type AgentTask,
  type CommandSpec,
  type HandoffBundle,
  type ModelInfo,
  type NativeAgentConfig,
  type NativeConfigWriteResult,
  type ScanContext,
  type TokenUsage,
  type WorkLogEntry,
} from '../types.js';
import {
  addTokenUsage,
  buildCommandSpec,
  deriveTitle,
  detectCliCommand,
  extractFilePathsFromUnknown,
  findRecentFiles,
  inferStatusFromActivity,
  isInternalHelperText,
  parseJsonl,
  pathExists,
  safeReadJson,
  safeReadText,
  writeJsonKey,
} from './base.js';

interface ClaudeContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeRow {
  type?: string;
  sessionId?: string;
  agentId?: string;
  isSidechain?: boolean;
  cwd?: string;
  timestamp?: string;
  uuid?: string;
  summary?: string;
  message?: {
    role?: string;
    model?: string;
    content?: string | ClaudeContentBlock[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = 'claude-code';
  readonly name = 'Claude Code';
  readonly category = 'cli' as const;
  readonly cliCommand = 'claude';
  readonly description = 'Anthropic Claude Code CLI (~/.claude/projects)';

  readonly availableModels: ModelInfo[] = [
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', provider: 'Anthropic', tier: 'flagship' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'Anthropic', tier: 'balanced' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', provider: 'Anthropic', tier: 'fast' },
    { id: 'opus', label: 'Opus (latest alias)', provider: 'Anthropic', tier: 'flagship' },
    { id: 'sonnet', label: 'Sonnet (latest alias)', provider: 'Anthropic', tier: 'balanced' },
    { id: 'haiku', label: 'Haiku (latest alias)', provider: 'Anthropic', tier: 'fast' },
  ];

  readonly optionDefinitions: AgentOptionDefinition[] = [
    {
      key: 'effort',
      label: 'Effort',
      choices: [
        { value: '', label: 'Default' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    },
    {
      key: 'mode',
      label: 'Permission',
      choices: [
        { value: '', label: 'Default' },
        { value: 'acceptEdits', label: 'Accept Edits' },
        { value: 'plan', label: 'Plan' },
      ],
    },
  ];

  readonly capabilities = {
    canResumeInteractive: true,
    canContinueHeadless: true,
    canSwitchModel: true,
    canStopProcess: true,
    canReceiveHandoff: true,
  };

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    return detectCliCommand('claude', ['--version']);
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const cfgPath = path.join(homeDir, '.claude', 'settings.json');
    if (!(await pathExists(cfgPath))) return {};
    const data = await safeReadJson<{ model?: string }>(cfgPath);
    return { model: data?.model, configPath: cfgPath };
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.claude', 'settings.json');
    try {
      await writeJsonKey(cfgPath, ['model'], modelId);
      return { updated: true, configPath: cfgPath, message: `Synced default model to ${cfgPath}` };
    } catch (err) {
      return { updated: false, configPath: cfgPath, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const projectsDir = path.join(ctx.homeDir, '.claude', 'projects');
    if (!(await pathExists(projectsDir))) return [];

    const files = await findRecentFiles(
      projectsDir,
      (f) => f.endsWith('.jsonl'),
      { maxDepth: 4, limit: Math.max(ctx.maxTasksPerAdapter * 3, 120) },
    );

    const tasks: AgentTask[] = [];
    for (const file of files) {
      const text = await safeReadText(file.filePath).catch(() => '');
      if (!text) continue;
      const rows = parseJsonl<ClaudeRow>(text);
      if (rows.length === 0) continue;

      const parsed = this.parseRows(rows, file.filePath);
      if (isInternalHelperText(parsed.firstUserText)) continue;
      const baseName = path.basename(file.filePath, '.jsonl');
      const isSidechainFile =
        baseName.startsWith('agent-') ||
        file.filePath.includes(`${path.sep}subagents${path.sep}`) ||
        parsed.isSidechain;
      const sessionId = isSidechainFile
        ? parsed.agentId || baseName
        : parsed.sessionId || baseName;
      const parentSessionId =
        isSidechainFile && parsed.sessionId && parsed.sessionId !== sessionId
          ? parsed.sessionId
          : undefined;
      const proc = findMatchingProcess(
        ctx.runningProcesses,
        [/\bclaude\b/i],
        sessionId,
        parsed.cwd,
      );
      const taskId = makeTaskId('local', this.id, sessionId);
      const preferredModel = ctx.modelOverrides[taskId];

      tasks.push({
        id: taskId,
        sessionId,
        adapterId: this.id,
        agentName: this.name,
        agentCategory: this.category,
        hostId: 'local',
        hostName: 'Local Machine',
        hostKind: 'local',
        title: parsed.summary || deriveTitle(parsed.firstUserText, `Claude ${sessionId.slice(0, 8)}`),
        summary: parsed.summary,
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: file.mtimeMs,
          lastLog: parsed.logs.at(-1),
        }),
        cwd: parsed.cwd,
        model: parsed.lastModel,
        preferredModel,
        pid: proc?.pid,
        sourcePath: file.filePath,
        createdAt: parsed.createdAt || new Date(file.birthtimeMs).toISOString(),
        updatedAt: parsed.updatedAt || new Date(file.mtimeMs).toISOString(),
        messageCount: parsed.logs.length,
        usage: parsed.usage,
        modifiedFiles: parsed.files,
        isSubagent: isSidechainFile || undefined,
        parentSessionId,
        parentTaskId: parentSessionId
          ? makeTaskId('local', this.id, parentSessionId)
          : undefined,
        subagentRole: isSidechainFile ? 'Sub-Agent' : undefined,
        capabilities: this.capabilities,
      });
    }

    return tasks;
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    const text = await safeReadText(task.sourcePath).catch(() => '');
    if (!text) return [];
    const rows = parseJsonl<ClaudeRow>(text);
    return this.parseRows(rows, task.sourcePath).logs;
  }

  buildResumeCommand(
    task: AgentTask,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args = ['--resume', task.sessionId];
    const effectiveModel = model || task.preferredModel;
    const opts = { ...(task.sessionOptions ?? {}), ...(sessionOptions ?? {}) };
    if (effectiveModel) args.push('--model', effectiveModel);
    if (opts.effort) args.push('--effort', opts.effort);
    if (opts.mode) args.push('--permission-mode', opts.mode);
    return buildCommandSpec('claude', args, task.cwd);
  }

  buildContinueCommand(
    task: AgentTask,
    prompt: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args = ['--resume', task.sessionId, '-p', prompt];
    const effectiveModel = model || task.preferredModel;
    const opts = { ...(task.sessionOptions ?? {}), ...(sessionOptions ?? {}) };
    if (effectiveModel) args.push('--model', effectiveModel);
    if (opts.effort) args.push('--effort', opts.effort);
    if (opts.mode) args.push('--permission-mode', opts.mode);
    return buildCommandSpec('claude', args, task.cwd);
  }

  buildNewTaskCommand(
    prompt: string,
    cwd: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('--model', model);
    if (sessionOptions?.effort) args.push('--effort', sessionOptions.effort);
    if (sessionOptions?.mode) args.push('--permission-mode', sessionOptions.mode);
    if (prompt.trim()) args.push(prompt);
    return buildCommandSpec('claude', args, cwd);
  }

  buildHandoffCommand(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
    mode: 'interactive' | 'headless' = 'interactive',
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('--model', model);
    if (sessionOptions?.effort) args.push('--effort', sessionOptions.effort);
    if (sessionOptions?.mode) args.push('--permission-mode', sessionOptions.mode);
    if (mode === 'headless') {
      args.push('-p', bundle.markdownPrompt);
    } else {
      args.push(bundle.markdownPrompt);
    }
    return buildCommandSpec('claude', args, cwd);
  }

  private parseRows(rows: ClaudeRow[], sourcePath: string): {
    sessionId?: string;
    agentId?: string;
    isSidechain: boolean;
    cwd?: string;
    summary?: string;
    firstUserText?: string;
    lastModel?: string;
    createdAt?: string;
    updatedAt?: string;
    usage?: TokenUsage;
    files: string[];
    logs: WorkLogEntry[];
  } {
    let sessionId: string | undefined;
    let agentId: string | undefined;
    let isSidechain = false;
    let cwd: string | undefined;
    let summary: string | undefined;
    let firstUserText: string | undefined;
    let lastModel: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let totalUsage: TokenUsage | undefined;
    const files = new Set<string>();
    const logs: WorkLogEntry[] = [];

    let idx = 0;
    for (const row of rows) {
      if (row.sessionId && !sessionId) sessionId = row.sessionId;
      if (row.agentId && !agentId) agentId = row.agentId;
      if (row.isSidechain) isSidechain = true;
      if (row.cwd && !cwd) cwd = row.cwd;
      if (row.type === 'summary' && row.summary) summary = row.summary;
      if (row.timestamp) {
        if (!createdAt) createdAt = row.timestamp;
        updatedAt = row.timestamp;
      }

      const ts = row.timestamp || new Date().toISOString();
      const msg = row.message;
      if (!msg) continue;

      if (msg.model) lastModel = msg.model;
      let rowUsage: TokenUsage | undefined;
      if (msg.usage) {
        rowUsage = {
          inputTokens: msg.usage.input_tokens,
          outputTokens: msg.usage.output_tokens,
          cacheReadTokens: msg.usage.cache_read_input_tokens,
          totalTokens: (msg.usage.input_tokens ?? 0) + (msg.usage.output_tokens ?? 0),
        };
        totalUsage = addTokenUsage(totalUsage, rowUsage);
      }

      const content = msg.content;
      if (typeof content === 'string') {
        const kind = msg.role === 'user' ? 'user' : 'assistant';
        if (kind === 'user' && !firstUserText && content.trim()) {
          firstUserText = content;
        }
        logs.push({
          id: row.uuid || `${path.basename(sourcePath)}-${idx++}`,
          timestamp: ts,
          kind,
          role: kind,
          content,
          model: msg.model,
          usage: rowUsage,
          rawType: row.type,
        });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const entryId = `${row.uuid || 'row'}-${idx++}`;
          if (block.type === 'text' && block.text) {
            const kind = msg.role === 'user' ? 'user' : 'assistant';
            if (kind === 'user' && !firstUserText && block.text.trim()) {
              firstUserText = block.text;
            }
            logs.push({
              id: entryId,
              timestamp: ts,
              kind,
              role: kind,
              content: block.text,
              model: msg.model,
              usage: rowUsage,
              rawType: block.type,
            });
          } else if (block.type === 'thinking' && block.thinking) {
            logs.push({
              id: entryId,
              timestamp: ts,
              kind: 'thinking',
              role: 'assistant',
              content: block.thinking,
              model: msg.model,
              rawType: block.type,
            });
          } else if (block.type === 'tool_use') {
            const touched = extractFilePathsFromUnknown(block.input);
            touched.forEach((f) => files.add(f));
            logs.push({
              id: entryId,
              timestamp: ts,
              kind: 'tool_call',
              role: 'assistant',
              toolName: block.name || 'tool',
              content: `Called ${block.name || 'tool'}`,
              toolInput:
                typeof block.input === 'string'
                  ? block.input
                  : JSON.stringify(block.input ?? {}, null, 2),
              files: touched,
              model: msg.model,
              rawType: block.type,
            });
          } else if (block.type === 'tool_result') {
            const outText =
              typeof block.content === 'string'
                ? block.content
                : JSON.stringify(block.content ?? '', null, 2);
            logs.push({
              id: entryId,
              timestamp: ts,
              kind: block.is_error ? 'error' : 'tool_result',
              role: 'tool',
              content: block.is_error ? outText : '',
              toolOutput: outText,
              rawType: block.type,
            });
          }
        }
      }
    }

    return {
      sessionId,
      agentId,
      isSidechain,
      cwd,
      summary,
      firstUserText,
      lastModel,
      createdAt,
      updatedAt,
      usage: totalUsage,
      files: Array.from(files),
      logs,
    };
  }
}
