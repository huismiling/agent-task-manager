import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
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
  cleanUserPromptContent,
  deriveTitle,
  detectCliCommand,
  extractEffortVariant,
  extractFilePathsFromUnknown,
  findRecentFiles,
  getAugmentedEnv,
  inferStatusFromActivity,
  isInternalHelperText,
  parseJsonl,
  pathExists,
  safeReadJson,
  safeReadText,
  stripAnsi,
  writeJsonKey,
} from './base.js';

const execFileAsync = promisify(execFile);

export function parseAgyModelsOutput(raw: string): ModelInfo[] {
  const clean = stripAnsi(raw);
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const rawLine of clean.split(/\r?\n/)) {
    const segments = rawLine.split('\r');
    const line = segments[segments.length - 1]?.trim();
    if (!line || /fetching available models/i.test(line)) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._:-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const provider = id.startsWith('claude')
      ? 'Anthropic'
      : id.startsWith('gemini')
        ? 'Google'
        : undefined;
    const tier: ModelInfo['tier'] = /xhigh|opus|orchestrator/i.test(id)
      ? 'flagship'
      : /low|flash/i.test(id)
        ? 'fast'
        : /high/i.test(id)
          ? 'reasoning'
          : 'balanced';
    const variant = extractEffortVariant(id, label);
    models.push({ id, label, provider, tier, ...variant });
  }
  return models;
}

interface AntigravityRow {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: unknown;
  response?: string;
  thinking?: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  tool_calls?: Array<{
    name?: string;
    arguments?: unknown;
    args?: unknown;
    result?: unknown;
  }>;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';
  readonly name = 'Antigravity (agy)';
  readonly category = 'cli' as const;
  readonly cliCommand = 'agy';
  readonly description = 'Google Antigravity CLI / IDE (~/.gemini/antigravity*/brain)';

  readonly availableModels: ModelInfo[] = (
    [
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', provider: 'Google', tier: 'reasoning' },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)', provider: 'Google', tier: 'flagship' },
      { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)', provider: 'Google', tier: 'balanced' },
      { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)', provider: 'Google', tier: 'fast' },
      { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)', provider: 'Google', tier: 'reasoning' },
      { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)', provider: 'Google', tier: 'balanced' },
      { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)', provider: 'Google', tier: 'fast' },
      { id: 'gemini-helium-high', label: 'Gemini Helium (High)', provider: 'Google', tier: 'reasoning' },
      { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)', provider: 'Google', tier: 'flagship' },
      { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', provider: 'Google', tier: 'balanced' },
      { id: 'gemini-helium-low', label: 'Gemini Helium (Low)', provider: 'Google', tier: 'fast' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)', provider: 'Google', tier: 'reasoning' },
      { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)', provider: 'Google', tier: 'flagship' },
      { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)', provider: 'Google', tier: 'balanced' },
      { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)', provider: 'Google', tier: 'fast' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', provider: 'Google', tier: 'flagship' },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', provider: 'Google', tier: 'flagship' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', provider: 'Anthropic', tier: 'flagship' },
      { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)', provider: 'Anthropic', tier: 'flagship' },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)', provider: 'Anthropic', tier: 'balanced' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', provider: 'Anthropic', tier: 'balanced' },
      { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)', provider: 'Anthropic', tier: 'balanced' },
      { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)', provider: 'Anthropic', tier: 'fast' },
    ] satisfies ModelInfo[]
  ).map((m) => ({ ...m, ...extractEffortVariant(m.id, m.label) }));

  readonly optionDefinitions: AgentOptionDefinition[] = [
    {
      key: 'mode',
      label: 'Mode',
      choices: [
        { value: '', label: 'Default' },
        { value: 'auto', label: 'Auto' },
        { value: 'accept-edits', label: 'Accept Edits' },
        { value: 'plan', label: 'Plan' },
      ],
    },
  ];

  private cachedDiscoveredModels?: { models: ModelInfo[]; expiresAt: number };

  readonly capabilities = {
    canResumeInteractive: true,
    canContinueHeadless: true,
    canSwitchModel: true,
    canStopProcess: true,
    canReceiveHandoff: true,
  };

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    return detectCliCommand('agy', ['--version']);
  }

  async discoverModels(): Promise<ModelInfo[]> {
    const now = Date.now();
    if (this.cachedDiscoveredModels && this.cachedDiscoveredModels.expiresAt > now) {
      return this.cachedDiscoveredModels.models;
    }
    try {
      const { stdout, stderr } = await execFileAsync('agy', ['models'], {
        timeout: 8000,
        maxBuffer: 1024 * 1024,
        env: getAugmentedEnv(),
      });
      const parsed = parseAgyModelsOutput(`${stdout}\n${stderr}`);
      if (parsed.length > 0) {
        this.cachedDiscoveredModels = { models: parsed, expiresAt: now + 5 * 60_000 };
        return parsed;
      }
    } catch {
      // agy not installed or offline; fall back to built-in catalog
    }
    return this.availableModels;
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const candidates = [
      path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
      path.join(homeDir, '.gemini', 'antigravity', 'settings.json'),
    ];
    for (const cfgPath of candidates) {
      if (!(await pathExists(cfgPath))) continue;
      const data = await safeReadJson<{ model?: string }>(cfgPath);
      if (data) {
        return { model: data.model, configPath: cfgPath };
      }
    }
    return {};
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    try {
      const catalog = this.cachedDiscoveredModels?.models ?? this.availableModels;
      const matched = catalog.find(
        (m) => m.id === modelId || m.label.toLowerCase() === modelId.toLowerCase(),
      );
      await writeJsonKey(cfgPath, ['model'], matched?.label ?? modelId);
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
    const candidateRoots = [
      path.join(ctx.homeDir, '.gemini', 'antigravity-cli', 'brain'),
      path.join(ctx.homeDir, '.gemini', 'antigravity', 'brain'),
    ];

    const tasks: AgentTask[] = [];
    for (const root of candidateRoots) {
      if (!(await pathExists(root))) continue;
      let entries;
      try {
        entries = await fs.readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }

      const convFiles: Array<{ convId: string; filePath: string; mtimeMs: number; birthtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const transcriptPath = path.join(
          root,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        try {
          const st = await fs.stat(transcriptPath);
          convFiles.push({
            convId: entry.name,
            filePath: transcriptPath,
            mtimeMs: st.mtimeMs,
            birthtimeMs: st.birthtimeMs || st.ctimeMs,
          });
        } catch {
          // skip conversations without transcript
        }
      }

      convFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      // Read all recent conversations in this root so parent -> child links are resolved accurately
      const scanLimit = Math.max(ctx.maxTasksPerAdapter * 3, 120);
      const parsedEntries: Array<{
        cf: { convId: string; filePath: string; mtimeMs: number; birthtimeMs: number };
        parsed: ReturnType<AntigravityAdapter['parseRows']>;
      }> = [];
      const childMetaBySession = new Map<
        string,
        { parentSessionId: string; role?: string; typeName?: string }
      >();

      for (const cf of convFiles.slice(0, scanLimit)) {
        const text = await safeReadText(cf.filePath).catch(() => '');
        if (!text) continue;
        const rows = parseJsonl<AntigravityRow>(text);
        if (rows.length === 0) continue;

        const parsed = this.parseRows(rows);
        if (isInternalHelperText(parsed.firstUserText)) continue;
        parsedEntries.push({ cf, parsed });
        for (const child of parsed.spawnedSubagents) {
          childMetaBySession.set(child.sessionId, {
            parentSessionId: cf.convId,
            role: child.role,
            typeName: child.typeName,
          });
        }
      }

      for (const { cf, parsed } of parsedEntries) {
        const proc = findMatchingProcess(
          ctx.runningProcesses,
          [/\bagy\b/i, /antigravity/i],
          cf.convId,
        );
        const taskId = makeTaskId('local', this.id, cf.convId);
        // Child's own SYSTEM_MESSAGE `sender=` is ground truth; parent's invoke_subagent provides role/type metadata
        const linkedFromParent = parsed.hasExplicitUserInput
          ? undefined
          : childMetaBySession.get(cf.convId);
        const rawParentId = parsed.hasExplicitUserInput
          ? undefined
          : parsed.inferredParentSessionId || linkedFromParent?.parentSessionId;
        const parentSessionId =
          rawParentId && rawParentId !== cf.convId ? rawParentId : undefined;
        const isSubagent = !parsed.hasExplicitUserInput && Boolean(parentSessionId || parsed.isSubagent);
        const subagentRole =
          linkedFromParent && linkedFromParent.parentSessionId === parentSessionId
            ? linkedFromParent.role
            : undefined;
        const subagentType =
          linkedFromParent && linkedFromParent.parentSessionId === parentSessionId
            ? linkedFromParent.typeName
            : undefined;
        const fallbackTitle = subagentRole
          ? `${subagentRole} (${cf.convId.slice(0, 6)})`
          : `Antigravity ${cf.convId.slice(0, 8)}`;

        tasks.push({
          id: taskId,
          sessionId: cf.convId,
          adapterId: this.id,
          agentName: this.name,
          agentCategory: this.category,
          hostId: 'local',
          hostName: 'Local Machine',
          hostKind: 'local',
          title: deriveTitle(
            subagentRole && parsed.firstUserText
              ? `[${subagentRole}] ${parsed.firstUserText}`
              : parsed.firstUserText,
            fallbackTitle,
          ),
          status: inferStatusFromActivity({
            pid: proc?.pid,
            mtimeMs: cf.mtimeMs,
            lastLog: parsed.logs.at(-1),
          }),
          cwd: parsed.cwd,
          model: parsed.lastModel,
          preferredModel: ctx.modelOverrides[taskId],
          pid: proc?.pid,
          sourcePath: cf.filePath,
          createdAt: parsed.createdAt || new Date(cf.birthtimeMs).toISOString(),
          updatedAt: parsed.updatedAt || new Date(cf.mtimeMs).toISOString(),
          messageCount: parsed.logs.length,
          usage: parsed.usage,
          modifiedFiles: parsed.files,
          isSubagent: isSubagent || undefined,
          parentSessionId: parentSessionId || undefined,
          parentTaskId: parentSessionId
            ? makeTaskId('local', this.id, parentSessionId)
            : undefined,
          subagentRole,
          subagentType,
          capabilities: this.capabilities,
        });
      }
    }

    tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    // Keep up to maxTasksPerAdapter root tasks plus all of their child sub-agents
    const rootIds = new Set(
      tasks
        .filter((t) => !t.isSubagent)
        .slice(0, ctx.maxTasksPerAdapter)
        .map((t) => t.sessionId),
    );
    return tasks.filter(
      (t) =>
        (!t.isSubagent && rootIds.has(t.sessionId)) ||
        (t.isSubagent && (!t.parentSessionId || rootIds.has(t.parentSessionId))),
    );
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    const text = await safeReadText(task.sourcePath).catch(() => '');
    if (!text) return [];
    return this.parseRows(parseJsonl<AntigravityRow>(text)).logs;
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
    if (opts.mode) args.push('--mode', opts.mode);
    return buildCommandSpec('agy', args, task.cwd);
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
    if (opts.mode) args.push('--mode', opts.mode);
    return buildCommandSpec('agy', args, task.cwd);
  }

  buildNewTaskCommand(
    prompt: string,
    cwd: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('--model', model);
    if (sessionOptions?.mode) args.push('--mode', sessionOptions.mode);
    // Use -i (--prompt-interactive) so the session executes the initial prompt and stays
    // open to receive follow-up messages / instructions (especially in remote background tmux).
    if (prompt.trim()) args.push('-i', prompt);
    return buildCommandSpec('agy', args, cwd);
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
    if (sessionOptions?.mode) args.push('--mode', sessionOptions.mode);
    if (mode === 'headless') {
      args.push('-p', bundle.markdownPrompt);
    } else {
      args.push('-i', bundle.markdownPrompt);
    }
    return buildCommandSpec('agy', args, cwd);
  }

  private parseRows(rows: AntigravityRow[]) {
    let firstUserText: string | undefined;
    let lastModel: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let usage: TokenUsage | undefined;
    let cwd: string | undefined;
    let hasExplicitUserInput = false;
    let inferredParentSessionId: string | undefined;
    let isSubagent = false;
    const spawnedSubagents: Array<{ sessionId: string; role?: string; typeName?: string }> = [];
    const pendingInvocations: Array<{ role?: string; typeName?: string }> = [];
    const files = new Set<string>();
    const logs: WorkLogEntry[] = [];

    let idx = 0;
    for (const row of rows) {
      const ts = row.created_at || new Date().toISOString();
      if (row.created_at) {
        if (!createdAt) createdAt = row.created_at;
        updatedAt = row.created_at;
      }
      if (row.model) lastModel = row.model;

      if (row.input_tokens || row.output_tokens) {
        usage = addTokenUsage(usage, {
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
        });
      }

      if (row.type === 'USER_INPUT') {
        hasExplicitUserInput = true;
        const rawText =
          typeof row.content === 'string'
            ? row.content
            : JSON.stringify(row.content ?? '');
        const cleanText = stripUserRequestTags(rawText);
        if (!firstUserText && cleanText.trim()) firstUserText = cleanText;
        logs.push({
          id: `agy-${row.step_index ?? idx++}`,
          timestamp: ts,
          kind: 'user',
          role: 'user',
          content: cleanText,
          rawType: row.type,
        });
      } else if (row.type === 'SYSTEM_MESSAGE') {
        const text = typeof row.content === 'string' ? row.content : '';
        if (!hasExplicitUserInput && text) {
          const senderMatch = text.match(
            /\[Message\][^\n]*\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i,
          );
          if (senderMatch) {
            isSubagent = true;
            if (!inferredParentSessionId) inferredParentSessionId = senderMatch[1];
            const contentMatch = text.match(/\bcontent=([\s\S]+?)(?:\n<\/SYSTEM_MESSAGE>|$)/);
            if (!firstUserText && contentMatch?.[1]?.trim()) {
              firstUserText = contentMatch[1].trim();
            }
          }
        }
        if (text.trim()) {
          logs.push({
            id: `agy-sys-${row.step_index ?? idx++}`,
            timestamp: ts,
            kind: 'system',
            role: 'system',
            content: text,
            rawType: row.type,
          });
        }
      } else if (row.type === 'PLANNER_RESPONSE') {
        if (row.thinking) {
          logs.push({
            id: `agy-think-${row.step_index ?? idx++}`,
            timestamp: ts,
            kind: 'thinking',
            role: 'assistant',
            content: row.thinking,
            model: row.model,
            rawType: row.type,
          });
        }
        const responseText =
          typeof row.response === 'string'
            ? row.response
            : typeof row.content === 'string'
              ? row.content
              : '';
        if (responseText.trim()) {
          logs.push({
            id: `agy-resp-${row.step_index ?? idx++}`,
            timestamp: ts,
            kind: 'assistant',
            role: 'assistant',
            content: responseText,
            model: row.model,
            usage:
              row.input_tokens || row.output_tokens
                ? {
                    inputTokens: row.input_tokens,
                    outputTokens: row.output_tokens,
                    cacheReadTokens: row.cache_read_tokens,
                    totalTokens: (row.input_tokens ?? 0) + (row.output_tokens ?? 0),
                  }
                : undefined,
            rawType: row.type,
          });
        }
        if (Array.isArray(row.tool_calls)) {
          for (const tc of row.tool_calls) {
            const inputObj = tc.arguments ?? tc.args;
            if (tc.name === 'invoke_subagent' && inputObj && typeof inputObj === 'object') {
              const obj = inputObj as Record<string, unknown>;
              const cleanMeta = (v: unknown): string | undefined =>
                typeof v === 'string' ? v.replace(/^"+|"+$/g, '').trim() || undefined : undefined;
              pendingInvocations.push({
                role: cleanMeta(obj.Role),
                typeName: cleanMeta(obj.TypeName),
              });
            }
            const touched = extractFilePathsFromUnknown(inputObj);
            touched.forEach((f) => files.add(f));
            if (!cwd && touched.length > 0 && path.isAbsolute(touched[0])) {
              cwd = path.dirname(touched[0]);
            }
            logs.push({
              id: `agy-tc-${row.step_index ?? idx}-${idx++}`,
              timestamp: ts,
              kind: 'tool_call',
              role: 'assistant',
              toolName: tc.name || 'tool',
              content: `Called ${tc.name || 'tool'}`,
              toolInput:
                typeof inputObj === 'string'
                  ? inputObj
                  : JSON.stringify(inputObj ?? {}, null, 2),
              toolOutput:
                tc.result !== undefined
                  ? typeof tc.result === 'string'
                    ? tc.result
                    : JSON.stringify(tc.result, null, 2)
                  : undefined,
              files: touched,
              model: row.model,
              rawType: 'tool_call',
            });
          }
        }
      } else if (row.content) {
        const text =
          typeof row.content === 'string'
            ? row.content
            : JSON.stringify(row.content, null, 2);
        // Detect subagent creation responses in parent transcript (only following actual invoke_subagent calls)
        if (pendingInvocations.length > 0 && text.includes('Created the following subagent:')) {
          const idMatches = text.matchAll(
            /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi,
          );
          for (const m of idMatches) {
            const meta = pendingInvocations.shift();
            spawnedSubagents.push({
              sessionId: m[1],
              role: meta?.role,
              typeName: meta?.typeName,
            });
          }
        }
        logs.push({
          id: `agy-gen-${row.step_index ?? idx++}`,
          timestamp: ts,
          kind: row.status === 'ERROR' ? 'error' : 'tool_result',
          role: 'tool',
          content: row.status === 'ERROR' ? text : '',
          toolOutput: text,
          rawType: row.type,
        });
      }
    }

    return {
      firstUserText,
      lastModel,
      createdAt,
      updatedAt,
      usage,
      cwd,
      files: Array.from(files),
      logs,
      hasExplicitUserInput,
      isSubagent,
      inferredParentSessionId,
      spawnedSubagents,
    };
  }
}

function stripUserRequestTags(text: string): string {
  return cleanUserPromptContent(text);
}

interface GeminiSessionFile {
  sessionId?: string;
  projectHash?: string;
  startTime?: string;
  lastUpdated?: string;
  messages?: Array<{
    id?: string;
    timestamp?: string;
    type?: string;
    content?: string | Array<{ text?: string }>;
    thoughts?: Array<{ subject?: string; description?: string }>;
    toolCalls?: Array<{
      name?: string;
      args?: unknown;
      result?: unknown;
      status?: string;
    }>;
    model?: string;
    tokens?: { input?: number; output?: number; cached?: number; total?: number };
  }>;
}

export class GeminiCliAdapter implements AgentAdapter {
  readonly id = 'gemini-cli';
  readonly name = 'Gemini CLI';
  readonly category = 'cli' as const;
  readonly cliCommand = 'gemini';
  readonly description = 'Google Gemini CLI (~/.gemini/tmp/*/chats)';

  readonly availableModels: ModelInfo[] = [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'Google', tier: 'flagship' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', provider: 'Google', tier: 'fast' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', provider: 'Google', tier: 'fast' },
    { id: 'gemini-3-pro', label: 'Gemini 3 Pro', provider: 'Google', tier: 'flagship' },
    { id: 'gemini-3-flash', label: 'Gemini 3 Flash', provider: 'Google', tier: 'fast' },
  ];

  readonly capabilities = {
    canResumeInteractive: true,
    canContinueHeadless: true,
    canSwitchModel: true,
    canStopProcess: true,
    canReceiveHandoff: true,
  };

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    return detectCliCommand('gemini', ['--version']);
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const cfgPath = path.join(homeDir, '.gemini', 'settings.json');
    if (!(await pathExists(cfgPath))) return {};
    const data = await safeReadJson<{ model?: string | { name?: string } }>(cfgPath);
    if (!data) return { configPath: cfgPath };
    const model = typeof data.model === 'string' ? data.model : data.model?.name;
    return { model, configPath: cfgPath };
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.gemini', 'settings.json');
    try {
      await writeJsonKey(cfgPath, ['model', 'name'], modelId);
      return { updated: true, configPath: cfgPath, message: `Synced default model to ${cfgPath}` };
    } catch (err) {
      return { updated: false, configPath: cfgPath, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const tmpDir = path.join(ctx.homeDir, '.gemini', 'tmp');
    if (!(await pathExists(tmpDir))) return [];

    const files = await findRecentFiles(
      tmpDir,
      (f) => f.includes(`${path.sep}chats${path.sep}`) && f.endsWith('.json'),
      { maxDepth: 4, limit: ctx.maxTasksPerAdapter },
    );

    const tasks: AgentTask[] = [];
    for (const file of files) {
      const data = await safeReadJson<GeminiSessionFile>(file.filePath);
      if (!data || !Array.isArray(data.messages)) continue;

      const parsed = this.parseSession(data);
      if (isInternalHelperText(parsed.firstUserText)) continue;
      const sessionId = data.sessionId || path.basename(file.filePath, '.json');
      const proc = findMatchingProcess(
        ctx.runningProcesses,
        [/\bgemini\b/i],
        sessionId,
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
        title: deriveTitle(parsed.firstUserText, `Gemini ${sessionId.slice(0, 8)}`),
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: file.mtimeMs,
          lastLog: parsed.logs.at(-1),
        }),
        model: parsed.lastModel,
        preferredModel: ctx.modelOverrides[taskId],
        pid: proc?.pid,
        sourcePath: file.filePath,
        createdAt: data.startTime || new Date(file.birthtimeMs).toISOString(),
        updatedAt: data.lastUpdated || new Date(file.mtimeMs).toISOString(),
        messageCount: parsed.logs.length,
        usage: parsed.usage,
        modifiedFiles: parsed.files,
        capabilities: this.capabilities,
      });
    }
    return tasks;
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    const data = await safeReadJson<GeminiSessionFile>(task.sourcePath);
    if (!data) return [];
    return this.parseSession(data).logs;
  }

  buildResumeCommand(task: AgentTask, model?: string): CommandSpec {
    const args = ['--resume', task.sessionId];
    const effectiveModel = model || task.preferredModel;
    if (effectiveModel) args.push('-m', effectiveModel);
    return buildCommandSpec('gemini', args, task.cwd);
  }

  buildContinueCommand(task: AgentTask, prompt: string, model?: string): CommandSpec {
    const args = ['--resume', task.sessionId, '-p', prompt];
    const effectiveModel = model || task.preferredModel;
    if (effectiveModel) args.push('-m', effectiveModel);
    return buildCommandSpec('gemini', args, task.cwd);
  }

  buildNewTaskCommand(prompt: string, cwd: string, model?: string): CommandSpec {
    const args: string[] = [];
    if (model) args.push('-m', model);
    if (prompt.trim()) args.push('-i', prompt);
    return buildCommandSpec('gemini', args, cwd);
  }

  buildHandoffCommand(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
    mode: 'interactive' | 'headless' = 'interactive',
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('-m', model);
    if (mode === 'headless') {
      args.push('-p', bundle.markdownPrompt);
    } else {
      args.push('-i', bundle.markdownPrompt);
    }
    return buildCommandSpec('gemini', args, cwd);
  }

  private parseSession(data: GeminiSessionFile) {
    let firstUserText: string | undefined;
    let lastModel: string | undefined;
    let usage: TokenUsage | undefined;
    const files = new Set<string>();
    const logs: WorkLogEntry[] = [];

    let idx = 0;
    for (const msg of data.messages ?? []) {
      const ts = msg.timestamp || data.lastUpdated || new Date().toISOString();
      if (msg.model) lastModel = msg.model;
      if (msg.tokens) {
        usage = addTokenUsage(usage, {
          inputTokens: msg.tokens.input,
          outputTokens: msg.tokens.output,
          cacheReadTokens: msg.tokens.cached,
        });
      }

      const contentText =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((p) => p.text ?? '').join('\n')
            : '';

      if (msg.type === 'user') {
        if (!firstUserText && contentText.trim()) firstUserText = contentText;
        logs.push({
          id: msg.id || `gem-${idx++}`,
          timestamp: ts,
          kind: 'user',
          role: 'user',
          content: contentText,
          rawType: msg.type,
        });
      } else {
        for (const t of msg.thoughts ?? []) {
          logs.push({
            id: `gem-think-${idx++}`,
            timestamp: ts,
            kind: 'thinking',
            role: 'assistant',
            title: t.subject,
            content: t.description || t.subject || '',
            model: msg.model,
            rawType: 'thought',
          });
        }
        if (contentText.trim()) {
          logs.push({
            id: msg.id || `gem-${idx++}`,
            timestamp: ts,
            kind: 'assistant',
            role: 'assistant',
            content: contentText,
            model: msg.model,
            rawType: msg.type,
          });
        }
        for (const tc of msg.toolCalls ?? []) {
          const touched = extractFilePathsFromUnknown(tc.args);
          touched.forEach((f) => files.add(f));
          logs.push({
            id: `gem-tc-${idx++}`,
            timestamp: ts,
            kind: tc.status === 'error' ? 'error' : 'tool_call',
            role: 'assistant',
            toolName: tc.name || 'tool',
            content: `Called ${tc.name || 'tool'}`,
            toolInput: JSON.stringify(tc.args ?? {}, null, 2),
            toolOutput:
              tc.result !== undefined
                ? typeof tc.result === 'string'
                  ? tc.result
                  : JSON.stringify(tc.result, null, 2)
                : undefined,
            files: touched,
            model: msg.model,
            rawType: 'toolCall',
          });
        }
      }
    }

    return { firstUserText, lastModel, usage, files: Array.from(files), logs };
  }
}
