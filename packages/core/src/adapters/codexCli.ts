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
  readTomlScalar,
  safeReadText,
  writeTomlScalar,
} from './base.js';

interface CodexRow {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

export class CodexCliAdapter implements AgentAdapter {
  readonly id = 'codex-cli';
  readonly name = 'Codex CLI';
  readonly category = 'cli' as const;
  readonly cliCommand = 'codex';
  readonly description = 'OpenAI Codex CLI (~/.codex/sessions)';

  readonly availableModels: ModelInfo[] = [
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', provider: 'OpenAI', tier: 'flagship' },
    { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', provider: 'OpenAI', tier: 'balanced' },
    { id: 'o3', label: 'OpenAI o3', provider: 'OpenAI', tier: 'reasoning' },
    { id: 'o4-mini', label: 'OpenAI o4-mini', provider: 'OpenAI', tier: 'fast' },
    { id: 'gpt-4.1', label: 'GPT-4.1', provider: 'OpenAI', tier: 'balanced' },
  ];

  readonly optionDefinitions: AgentOptionDefinition[] = [
    {
      key: 'effort',
      label: 'Reasoning',
      choices: [
        { value: '', label: 'Default' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'xhigh', label: 'XHigh' },
      ],
    },
    {
      key: 'mode',
      label: 'Approval',
      choices: [
        { value: '', label: 'Default' },
        { value: 'on-request', label: 'On Request' },
        { value: 'never', label: 'Never (Auto)' },
        { value: 'untrusted', label: 'Untrusted' },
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
    return detectCliCommand('codex', ['--version']);
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const cfgPath = path.join(homeDir, '.codex', 'config.toml');
    if (!(await pathExists(cfgPath))) return {};
    const model = await readTomlScalar(cfgPath, 'model');
    return { model, configPath: cfgPath };
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.codex', 'config.toml');
    try {
      await writeTomlScalar(cfgPath, 'model', modelId);
      return { updated: true, configPath: cfgPath, message: `Synced default model to ${cfgPath}` };
    } catch (err) {
      return { updated: false, configPath: cfgPath, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const sessionsDir = path.join(ctx.homeDir, '.codex', 'sessions');
    if (!(await pathExists(sessionsDir))) return [];

    const files = await findRecentFiles(
      sessionsDir,
      (f) => f.endsWith('.jsonl'),
      { maxDepth: 5, limit: ctx.maxTasksPerAdapter },
    );

    const tasks: AgentTask[] = [];
    for (const file of files) {
      const text = await safeReadText(file.filePath).catch(() => '');
      if (!text) continue;
      const rows = parseJsonl<CodexRow>(text);
      if (rows.length === 0) continue;

      const parsed = this.parseRows(rows);
      if (isInternalHelperText(parsed.firstUserText)) continue;
      const sessionId =
        parsed.sessionId ||
        path.basename(file.filePath, '.jsonl').replace(/^rollout-/, '');
      const proc = findMatchingProcess(
        ctx.runningProcesses,
        [/\bcodex\b/i],
        sessionId,
        parsed.cwd,
      );
      const taskId = makeTaskId('local', this.id, sessionId);

      tasks.push({
        id: taskId,
        sessionId,
        adapterId: this.id,
        agentName: this.name,
        agentCategory: this.category,
        hostId: 'local',
        hostName: 'Local Machine',
        hostKind: 'local',
        title: deriveTitle(parsed.firstUserText, `Codex ${sessionId.slice(0, 10)}`),
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: file.mtimeMs,
          lastLog: parsed.logs.at(-1),
        }),
        cwd: parsed.cwd,
        model: parsed.model,
        preferredModel: ctx.modelOverrides[taskId],
        pid: proc?.pid,
        sourcePath: file.filePath,
        createdAt: parsed.createdAt || new Date(file.birthtimeMs).toISOString(),
        updatedAt: parsed.updatedAt || new Date(file.mtimeMs).toISOString(),
        messageCount: parsed.logs.length,
        usage: parsed.usage,
        modifiedFiles: parsed.files,
        isSubagent: parsed.isSubagent || undefined,
        parentSessionId: parsed.parentSessionId,
        parentTaskId: parsed.parentSessionId
          ? makeTaskId('local', this.id, parsed.parentSessionId)
          : undefined,
        subagentRole: parsed.isSubagent ? 'Sub-Agent' : undefined,
        capabilities: this.capabilities,
      });
    }

    return tasks;
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    const text = await safeReadText(task.sourcePath).catch(() => '');
    if (!text) return [];
    return this.parseRows(parseJsonl<CodexRow>(text)).logs;
  }

  buildResumeCommand(
    task: AgentTask,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args = ['resume', task.sessionId];
    const effectiveModel = model || task.preferredModel;
    const opts = { ...(task.sessionOptions ?? {}), ...(sessionOptions ?? {}) };
    if (effectiveModel) args.push('-m', effectiveModel);
    if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort}"`);
    if (opts.mode) args.push('-a', opts.mode);
    return buildCommandSpec('codex', args, task.cwd);
  }

  buildContinueCommand(
    task: AgentTask,
    prompt: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args = ['exec', 'resume', task.sessionId];
    const effectiveModel = model || task.preferredModel;
    const opts = { ...(task.sessionOptions ?? {}), ...(sessionOptions ?? {}) };
    if (effectiveModel) args.push('-m', effectiveModel);
    if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort}"`);
    args.push(prompt);
    return buildCommandSpec('codex', args, task.cwd);
  }

  buildNewTaskCommand(
    prompt: string,
    cwd: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('-m', model);
    if (sessionOptions?.effort) args.push('-c', `model_reasoning_effort="${sessionOptions.effort}"`);
    if (sessionOptions?.mode) args.push('-a', sessionOptions.mode);
    if (prompt.trim()) args.push(prompt);
    return buildCommandSpec('codex', args, cwd);
  }

  buildHandoffCommand(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
    mode: 'interactive' | 'headless' = 'interactive',
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args: string[] = mode === 'headless' ? ['exec'] : [];
    if (model) args.push('-m', model);
    if (sessionOptions?.effort) args.push('-c', `model_reasoning_effort="${sessionOptions.effort}"`);
    if (mode !== 'headless' && sessionOptions?.mode) args.push('-a', sessionOptions.mode);
    args.push(bundle.markdownPrompt);
    return buildCommandSpec('codex', args, cwd);
  }

  private parseRows(rows: CodexRow[]) {
    let sessionId: string | undefined;
    let parentSessionId: string | undefined;
    let isSubagent = false;
    let cwd: string | undefined;
    let model: string | undefined;
    let firstUserText: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let usage: TokenUsage | undefined;
    const files = new Set<string>();
    const logs: WorkLogEntry[] = [];

    let idx = 0;
    for (const row of rows) {
      const ts = row.timestamp || new Date().toISOString();
      if (row.timestamp) {
        if (!createdAt) createdAt = row.timestamp;
        updatedAt = row.timestamp;
      }
      const payload = row.payload ?? {};

      if (row.type === 'session_meta') {
        if (typeof payload.id === 'string') sessionId = payload.id;
        if (typeof payload.cwd === 'string') cwd = payload.cwd;
        if (typeof payload.model === 'string') model = payload.model;
        if (typeof payload.parent_session_id === 'string') {
          parentSessionId = payload.parent_session_id;
          isSubagent = true;
        }
        if (payload.source && typeof payload.source === 'object' && 'subagent' in payload.source) {
          isSubagent = true;
          const sub = (payload.source as Record<string, unknown>).subagent as Record<string, unknown> | undefined;
          if (sub && typeof sub.parent_thread_id === 'string') {
            parentSessionId = sub.parent_thread_id;
          }
        }
        continue;
      }

      if (row.type === 'turn_context') {
        if (typeof payload.model === 'string') model = payload.model;
        if (typeof payload.cwd === 'string' && !cwd) cwd = payload.cwd;
        continue;
      }

      if (row.type === 'event_msg') {
        const evType = String(payload.type ?? '');
        if (evType === 'user_message' && typeof payload.message === 'string') {
          if (!firstUserText) firstUserText = payload.message;
          logs.push({
            id: `codex-${idx++}`,
            timestamp: ts,
            kind: 'user',
            role: 'user',
            content: payload.message,
            rawType: evType,
          });
        } else if (evType === 'agent_message' && typeof payload.message === 'string') {
          logs.push({
            id: `codex-${idx++}`,
            timestamp: ts,
            kind: 'assistant',
            role: 'assistant',
            content: payload.message,
            model,
            rawType: evType,
          });
        } else if (evType === 'agent_reasoning' && typeof payload.text === 'string') {
          logs.push({
            id: `codex-${idx++}`,
            timestamp: ts,
            kind: 'thinking',
            role: 'assistant',
            content: payload.text,
            model,
            rawType: evType,
          });
        } else if (evType === 'token_count' && payload.info && typeof payload.info === 'object') {
          const info = payload.info as Record<string, unknown>;
          const total = info.total_token_usage as Record<string, number> | undefined;
          if (total) {
            usage = addTokenUsage(undefined, {
              inputTokens: total.input_tokens,
              outputTokens: total.output_tokens,
              cacheReadTokens: total.cached_input_tokens,
            });
          }
        }
        continue;
      }

      if (row.type === 'response_item') {
        const itemType = String(payload.type ?? '');
        if (itemType === 'message') {
          const role = payload.role === 'user' ? 'user' : 'assistant';
          const contentArr = Array.isArray(payload.content) ? payload.content : [];
          const text = contentArr
            .map((c) => {
              if (typeof c === 'string') return c;
              if (c && typeof c === 'object' && 'text' in c) {
                return String((c as Record<string, unknown>).text ?? '');
              }
              return '';
            })
            .filter(Boolean)
            .join('\n');
          if (text) {
            if (role === 'user' && !firstUserText) firstUserText = text;
            logs.push({
              id: `codex-${idx++}`,
              timestamp: ts,
              kind: role,
              role,
              content: text,
              model,
              rawType: itemType,
            });
          }
        } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
          const toolName = String(payload.name ?? 'tool');
          const rawArgs = payload.arguments ?? payload.input ?? '';
          const toolInput =
            typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs, null, 2);
          const touched = extractFilePathsFromUnknown(rawArgs);
          touched.forEach((f) => files.add(f));
          logs.push({
            id: `codex-${idx++}`,
            timestamp: ts,
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            content: `Called ${toolName}`,
            toolInput,
            files: touched,
            model,
            rawType: itemType,
          });
        } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
          const output =
            typeof payload.output === 'string'
              ? payload.output
              : JSON.stringify(payload.output ?? '', null, 2);
          logs.push({
            id: `codex-${idx++}`,
            timestamp: ts,
            kind: 'tool_result',
            role: 'tool',
            content: '',
            toolOutput: output,
            rawType: itemType,
          });
        }
      }
    }

    return {
      sessionId,
      parentSessionId,
      isSubagent,
      cwd,
      model,
      firstUserText,
      createdAt,
      updatedAt,
      usage,
      files: Array.from(files),
      logs,
    };
  }
}
