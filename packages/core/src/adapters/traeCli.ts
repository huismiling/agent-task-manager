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
  safeReadJson,
  safeReadText,
  writeTomlScalar,
} from './base.js';

interface TraeRow {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

interface TraeSessionIndexRow {
  id?: string;
  thread_name?: string;
  updated_at?: string;
}

interface TraeModelCacheEntry {
  slug?: string;
  visibility?: string;
  default_reasoning_level?: string;
  supported_reasoning_levels?: Array<{ effort?: string } | string>;
  business_metadata?: {
    variants?: {
      standard_key?: string | null;
      max_key?: string | null;
    };
  };
}

interface TraeModelsCacheFile {
  models?: TraeModelCacheEntry[];
}

export class TraeCliAdapter implements AgentAdapter {
  readonly id = 'traecli';
  readonly name = 'TRAE CLI';
  readonly category = 'cli' as const;
  readonly cliCommand = 'traecli';
  readonly description = 'TRAE CLI (~/.trae/cli/sessions & ~/.trae/traecli.toml)';

  readonly availableModels: ModelInfo[] = [
    { id: 'Kuka-T', label: 'Kuka-T', provider: 'TRAE', tier: 'flagship', supportedEfforts: [], supportedVariants: ['standard', 'max'] },
    { id: 'Seed-2.1-Pro-0915', label: 'Seed-2.1-Pro-0915', provider: 'Seed', tier: 'flagship', supportedEfforts: ['low', 'high'], supportedVariants: ['standard', 'max'] },
    { id: 'Seed-2.1-Turbo', label: 'Seed-2.1-Turbo', provider: 'Seed', tier: 'fast', supportedEfforts: ['low', 'high'], supportedVariants: ['standard'] },
    { id: 'Seed-Code', label: 'Seed-Code', provider: 'Seed', tier: 'balanced', supportedEfforts: ['low', 'high'], supportedVariants: ['standard'] },
    { id: 'Seed-Evolving', label: 'Seed-Evolving', provider: 'Seed', tier: 'flagship', supportedEfforts: [], supportedVariants: ['standard', 'max'] },
    { id: 'GLM-5.4', label: 'GLM-5.4', provider: 'Zhipu', tier: 'flagship', supportedEfforts: ['low', 'high', 'xhigh'], supportedVariants: ['standard', 'max'] },
    { id: 'DeepSeek-V4-Pro', label: 'DeepSeek-V4-Pro', provider: 'DeepSeek', tier: 'flagship', supportedEfforts: ['low', 'high', 'xhigh'], supportedVariants: ['standard', 'max'] },
    { id: 'Qwen4-Max', label: 'Qwen4-Max', provider: 'Qwen', tier: 'flagship', supportedEfforts: ['low', 'high', 'xhigh'], supportedVariants: ['standard', 'max'] },
  ];

  readonly optionDefinitions: AgentOptionDefinition[] = [
    {
      key: 'sandbox',
      label: 'Sandbox',
      choices: [
        { value: '', label: 'Default' },
        { value: 'workspace-write', label: 'Workspace Write' },
        { value: 'read-only', label: 'Read Only' },
        { value: 'danger-full-access', label: 'Full Access' },
      ],
    },
    {
      key: 'mode',
      label: 'Approval',
      choices: [
        { value: '', label: 'Default' },
        { value: 'on-request', label: 'On Request' },
        { value: 'never', label: 'Never (Auto)' },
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
    const primary = await detectCliCommand('traecli', ['--version']);
    if (primary.installed) return primary;
    return detectCliCommand('trae-cli', ['--version']);
  }

  async discoverModels(homeDir = os.homedir()): Promise<ModelInfo[]> {
    const cachePath = path.join(homeDir, '.trae', 'cli', 'models_cache.json');
    const cache = await safeReadJson<TraeModelsCacheFile>(cachePath);
    if (!cache || !Array.isArray(cache.models) || cache.models.length === 0) {
      return this.availableModels;
    }

    const models: ModelInfo[] = [];
    for (const entry of cache.models) {
      if (!entry.slug || entry.visibility === 'hide') continue;
      const efforts = (entry.supported_reasoning_levels ?? [])
        .map((lvl) => (typeof lvl === 'string' ? lvl : lvl.effort ?? ''))
        .filter(Boolean);

      const variants: string[] = [];
      const v = entry.business_metadata?.variants;
      if (v?.standard_key) variants.push('standard');
      if (v?.max_key) variants.push('max');

      models.push({
        id: entry.slug,
        label: entry.slug,
        provider: inferTraeProvider(entry.slug),
        tier: /flash|turbo/i.test(entry.slug)
          ? 'fast'
          : /max|pro|kuka|evolving/i.test(entry.slug)
            ? 'flagship'
            : 'balanced',
        supportedEfforts: efforts,
        supportedVariants: variants.length > 0 ? variants : undefined,
      });
    }

    return models.length > 0 ? models : this.availableModels;
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const cfgPath = path.join(homeDir, '.trae', 'traecli.toml');
    if (!(await pathExists(cfgPath))) return {};
    const model = await readTomlScalar(cfgPath, 'model');
    return { model, configPath: cfgPath };
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.trae', 'traecli.toml');
    try {
      await writeTomlScalar(cfgPath, 'model', modelId);
      return {
        updated: true,
        configPath: cfgPath,
        message: `Synced default model to ${cfgPath}`,
      };
    } catch (err) {
      return {
        updated: false,
        configPath: cfgPath,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const cliDir = path.join(ctx.homeDir, '.trae', 'cli');
    const sessionsDir = path.join(cliDir, 'sessions');
    if (!(await pathExists(sessionsDir))) return [];

    // Load thread titles from session_index.jsonl (latest entry per id wins)
    const threadTitles = new Map<string, string>();
    const indexPath = path.join(cliDir, 'session_index.jsonl');
    if (await pathExists(indexPath)) {
      const idxText = await safeReadText(indexPath).catch(() => '');
      for (const row of parseJsonl<TraeSessionIndexRow>(idxText)) {
        if (row.id && row.thread_name) {
          threadTitles.set(row.id, row.thread_name);
        }
      }
    }

    const files = await findRecentFiles(
      sessionsDir,
      (f) => f.endsWith('.jsonl') && !f.includes('.artifacts'),
      { maxDepth: 5, limit: Math.max(ctx.maxTasksPerAdapter * 3, 120) },
    );

    // Group rollout files that belong to the same sessionId (so resumed/split rollouts merge cleanly)
    const groupedFiles = new Map<
      string,
      Array<{
        file: (typeof files)[number];
        parsed: ReturnType<TraeCliAdapter['parseRows']>;
      }>
    >();

    for (const file of files) {
      const text = await safeReadText(file.filePath).catch(() => '');
      if (!text) continue;
      const rows = parseJsonl<TraeRow>(text);
      if (rows.length === 0) continue;

      const parsed = this.parseRows(rows);
      if (isInternalHelperText(parsed.firstUserText)) continue;
      const sessionId =
        parsed.sessionId ||
        path.basename(file.filePath, '.jsonl').replace(/^rollout-/, '');

      const bucket = groupedFiles.get(sessionId) ?? [];
      bucket.push({ file, parsed });
      groupedFiles.set(sessionId, bucket);
    }

    const tasks: AgentTask[] = [];
    for (const [sessionId, entries] of groupedFiles.entries()) {
      // Chronological order (oldest -> newest) for merging logs & metadata
      entries.sort((a, b) => a.file.mtimeMs - b.file.mtimeMs);
      const latestFile = entries[entries.length - 1].file;
      const earliestFile = entries[0].file;

      const mergedLogs: WorkLogEntry[] = [];
      let cwd: string | undefined;
      let model: string | undefined;
      let firstUserText: string | undefined;
      let createdAt: string | undefined;
      let updatedAt: string | undefined;
      let usage: TokenUsage | undefined;
      let isSubagent = false;
      let parentSessionId: string | undefined;
      const fileSet = new Set<string>();

      for (const { parsed } of entries) {
        if (parsed.cwd) cwd = parsed.cwd;
        if (parsed.model) model = parsed.model;
        if (!firstUserText && parsed.firstUserText) firstUserText = parsed.firstUserText;
        if (!createdAt && parsed.createdAt) createdAt = parsed.createdAt;
        if (parsed.updatedAt) updatedAt = parsed.updatedAt;
        if (parsed.usage) usage = addTokenUsage(usage, parsed.usage);
        if (parsed.isSubagent) isSubagent = true;
        if (parsed.parentSessionId) parentSessionId = parsed.parentSessionId;
        for (const f of parsed.files) fileSet.add(f);
        mergedLogs.push(...parsed.logs);
      }

      const proc = findMatchingProcess(
        ctx.runningProcesses,
        [/\btraecli\b/i, /\btrae-cli\b/i, /\btrae-agent\b/i],
        sessionId,
        cwd,
      );
      const taskId = makeTaskId('local', this.id, sessionId);
      const indexedTitle = threadTitles.get(sessionId);

      tasks.push({
        id: taskId,
        sessionId,
        adapterId: this.id,
        agentName: this.name,
        agentCategory: this.category,
        hostId: 'local',
        hostName: 'Local Machine',
        hostKind: 'local',
        title: indexedTitle || deriveTitle(firstUserText, `TRAE ${sessionId.slice(0, 10)}`),
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: latestFile.mtimeMs,
          lastLog: mergedLogs.at(-1),
        }),
        cwd,
        model,
        preferredModel: ctx.modelOverrides[taskId],
        pid: proc?.pid,
        sourcePath: latestFile.filePath,
        createdAt: createdAt || new Date(earliestFile.birthtimeMs).toISOString(),
        updatedAt: updatedAt || new Date(latestFile.mtimeMs).toISOString(),
        messageCount: mergedLogs.length,
        usage,
        modifiedFiles: Array.from(fileSet),
        isSubagent: isSubagent || undefined,
        parentSessionId,
        parentTaskId: parentSessionId
          ? makeTaskId('local', this.id, parentSessionId)
          : undefined,
        subagentRole: isSubagent ? 'Sub-Agent' : undefined,
        capabilities: this.capabilities,
        metadata: {
          rolloutPaths: entries.map((e) => e.file.filePath),
        },
      });
    }

    return tasks
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, ctx.maxTasksPerAdapter);
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    const paths = Array.isArray(task.metadata?.rolloutPaths)
      ? (task.metadata.rolloutPaths as string[])
      : task.sourcePath
        ? [task.sourcePath]
        : [];
    const allLogs: WorkLogEntry[] = [];
    for (const fp of paths) {
      const text = await safeReadText(fp).catch(() => '');
      if (!text) continue;
      allLogs.push(...this.parseRows(parseJsonl<TraeRow>(text)).logs);
    }
    return allLogs;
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
    appendTraeOptionArgs(args, opts, true);
    return buildCommandSpec('traecli', args, task.cwd);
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
    appendTraeOptionArgs(args, opts, false);
    args.push(prompt);
    return buildCommandSpec('traecli', args, task.cwd);
  }

  buildNewTaskCommand(
    prompt: string,
    cwd: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('-m', model);
    appendTraeOptionArgs(args, sessionOptions ?? {}, true);
    if (prompt.trim()) args.push(prompt);
    return buildCommandSpec('traecli', args, cwd);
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
    appendTraeOptionArgs(args, sessionOptions ?? {}, mode !== 'headless');
    args.push(bundle.markdownPrompt);
    return buildCommandSpec('traecli', args, cwd);
  }

  private parseRows(rows: TraeRow[]) {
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
          const sub = (payload.source as Record<string, unknown>).subagent as
            | Record<string, unknown>
            | undefined;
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
            id: `trae-${idx++}`,
            timestamp: ts,
            kind: 'user',
            role: 'user',
            content: payload.message,
            rawType: evType,
          });
        } else if (evType === 'agent_message' && typeof payload.message === 'string') {
          logs.push({
            id: `trae-${idx++}`,
            timestamp: ts,
            kind: 'assistant',
            role: 'assistant',
            content: payload.message,
            model,
            rawType: evType,
          });
        } else if (evType === 'agent_reasoning' && typeof payload.text === 'string') {
          logs.push({
            id: `trae-${idx++}`,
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
              id: `trae-${idx++}`,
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
            id: `trae-${idx++}`,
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
            id: `trae-${idx++}`,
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

function appendTraeOptionArgs(
  args: string[],
  opts: Record<string, string>,
  includeApprovalFlag: boolean,
): void {
  if (opts.effort) args.push('-c', `model_reasoning_effort="${opts.effort}"`);
  if (opts.variant) args.push('-c', `model_backend_variant="${opts.variant}"`);
  if (opts.sandbox) args.push('-s', opts.sandbox);
  if (includeApprovalFlag && opts.mode) args.push('-a', opts.mode);
}

function inferTraeProvider(slug: string): string {
  if (/^kuka/i.test(slug)) return 'TRAE';
  if (/^seed/i.test(slug)) return 'Seed';
  if (/^glm/i.test(slug)) return 'Zhipu';
  if (/^deepseek/i.test(slug)) return 'DeepSeek';
  if (/^kimi/i.test(slug)) return 'Moonshot';
  if (/^qwen/i.test(slug)) return 'Qwen';
  if (/^minimax/i.test(slug)) return 'MiniMax';
  if (/^mimo/i.test(slug)) return 'Xiaomi';
  if (/^step/i.test(slug)) return 'StepFun';
  return 'TRAE';
}
