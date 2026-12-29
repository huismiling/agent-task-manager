import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { findMatchingProcess } from '../processMonitor.js';
import {
  makeTaskId,
  type AgentAdapter,
  type AgentTask,
  type CommandSpec,
  type HandoffBundle,
  type ModelInfo,
  type NativeAgentConfig,
  type NativeConfigWriteResult,
  type ScanContext,
  type WorkLogEntry,
} from '../types.js';
import {
  buildCommandSpec,
  deriveTitle,
  detectCliCommand,
  findRecentFiles,
  getAugmentedEnv,
  inferStatusFromActivity,
  pathExists,
  safeReadJson,
  stripAnsi,
  writeJsonKey,
} from './base.js';

const execFileAsync = promisify(execFile);

interface OpenCodeSession {
  id?: string;
  parentID?: string;
  title?: string;
  directory?: string;
  time?: { created?: number; updated?: number };
}

interface OpenCodeMessage {
  id?: string;
  sessionID?: string;
  role?: string;
  modelID?: string;
  providerID?: string;
  time?: { created?: number };
}

interface OpenCodePart {
  id?: string;
  type?: string;
  text?: string;
  tool?: string;
  state?: { input?: unknown; output?: unknown; status?: string };
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly category = 'cli' as const;
  readonly cliCommand = 'opencode';
  readonly description = 'OpenCode CLI (~/.local/share/opencode/storage)';

  readonly availableModels: ModelInfo[] = [
    { id: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'Anthropic', tier: 'balanced' },
    { id: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6', provider: 'Anthropic', tier: 'flagship' },
    { id: 'openai/gpt-5.3-codex', label: 'GPT-5.3 Codex', provider: 'OpenAI', tier: 'flagship' },
    { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'Google', tier: 'balanced' },
  ];

  readonly capabilities = {
    canResumeInteractive: true,
    canContinueHeadless: true,
    canSwitchModel: true,
    canStopProcess: true,
    canReceiveHandoff: true,
  };

  private cachedModels?: { models: ModelInfo[]; expiresAt: number };

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    return detectCliCommand('opencode', ['--version']);
  }

  async discoverModels(): Promise<ModelInfo[]> {
    const now = Date.now();
    if (this.cachedModels && this.cachedModels.expiresAt > now) {
      return this.cachedModels.models;
    }
    try {
      const { stdout } = await execFileAsync('opencode', ['models'], {
        timeout: 6000,
        env: getAugmentedEnv(),
      });
      const lines = stripAnsi(stdout)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && l.includes('/') && !l.includes(' '));
      if (lines.length > 0) {
        const models: ModelInfo[] = lines.slice(0, 60).map((id) => ({
          id,
          label: id,
          provider: id.split('/')[0],
        }));
        this.cachedModels = { models, expiresAt: now + 5 * 60_000 };
        return models;
      }
    } catch {
      // ignore if opencode is not installed
    }
    return this.availableModels;
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const cfgPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
    if (!(await pathExists(cfgPath))) return {};
    const data = await safeReadJson<{ model?: string }>(cfgPath);
    return { model: data?.model, configPath: cfgPath };
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
    try {
      await writeJsonKey(cfgPath, ['model'], modelId);
      return { updated: true, configPath: cfgPath, message: `Synced default model to ${cfgPath}` };
    } catch (err) {
      return { updated: false, configPath: cfgPath, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const storageRoot = path.join(ctx.homeDir, '.local', 'share', 'opencode', 'storage');
    const sessionRoot = path.join(storageRoot, 'session');
    if (!(await pathExists(sessionRoot))) return [];

    const files = await findRecentFiles(
      sessionRoot,
      (f) => f.endsWith('.json'),
      { maxDepth: 3, limit: ctx.maxTasksPerAdapter },
    );

    const tasks: AgentTask[] = [];
    for (const file of files) {
      const session = await safeReadJson<OpenCodeSession>(file.filePath);
      if (!session?.id) continue;

      const sessionId = session.id;
      const proc = findMatchingProcess(
        ctx.runningProcesses,
        [/\bopencode\b/i],
        sessionId,
        session.directory,
      );
      const taskId = makeTaskId('local', this.id, sessionId);
      const { logs, lastModel } = await this.readSessionMessages(storageRoot, sessionId);

      tasks.push({
        id: taskId,
        sessionId,
        adapterId: this.id,
        agentName: this.name,
        agentCategory: this.category,
        hostId: 'local',
        hostName: 'Local Machine',
        hostKind: 'local',
        title: session.title || deriveTitle(logs.find((l) => l.kind === 'user')?.content, `OpenCode ${sessionId.slice(0, 8)}`),
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: session.time?.updated ?? file.mtimeMs,
          lastLog: logs.at(-1),
        }),
        cwd: session.directory,
        model: lastModel,
        preferredModel: ctx.modelOverrides[taskId],
        pid: proc?.pid,
        sourcePath: file.filePath,
        createdAt: new Date(session.time?.created ?? file.birthtimeMs).toISOString(),
        updatedAt: new Date(session.time?.updated ?? file.mtimeMs).toISOString(),
        messageCount: logs.length,
        isSubagent: Boolean(session.parentID) || undefined,
        parentSessionId: session.parentID || undefined,
        parentTaskId: session.parentID
          ? makeTaskId('local', this.id, session.parentID)
          : undefined,
        subagentRole: session.parentID ? 'Sub-Agent' : undefined,
        capabilities: this.capabilities,
      });
    }

    return tasks;
  }

  async getTaskLogs(task: AgentTask, ctx: ScanContext): Promise<WorkLogEntry[]> {
    const storageRoot = path.join(ctx.homeDir, '.local', 'share', 'opencode', 'storage');
    const { logs } = await this.readSessionMessages(storageRoot, task.sessionId);
    return logs;
  }

  buildResumeCommand(task: AgentTask, model?: string): CommandSpec {
    const args = ['-s', task.sessionId];
    const effectiveModel = model || task.preferredModel;
    if (effectiveModel) args.push('-m', effectiveModel);
    return buildCommandSpec('opencode', args, task.cwd);
  }

  buildContinueCommand(task: AgentTask, prompt: string, model?: string): CommandSpec {
    const args = ['run', '-s', task.sessionId];
    const effectiveModel = model || task.preferredModel;
    if (effectiveModel) args.push('-m', effectiveModel);
    args.push(prompt);
    return buildCommandSpec('opencode', args, task.cwd);
  }

  buildNewTaskCommand(prompt: string, cwd: string, model?: string): CommandSpec {
    const args: string[] = [];
    if (model) args.push('-m', model);
    if (prompt.trim()) args.push('run', prompt);
    return buildCommandSpec('opencode', args, cwd);
  }

  buildHandoffCommand(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
    mode: 'interactive' | 'headless' = 'interactive',
  ): CommandSpec {
    const args: string[] = mode === 'headless' ? ['run'] : [];
    if (model) args.push('-m', model);
    if (mode === 'headless') {
      args.push(bundle.markdownPrompt);
    } else {
      args.push('--prompt', bundle.markdownPrompt);
    }
    return buildCommandSpec('opencode', args, cwd);
  }

  private async readSessionMessages(
    storageRoot: string,
    sessionId: string,
  ): Promise<{ logs: WorkLogEntry[]; lastModel?: string }> {
    const msgDir = path.join(storageRoot, 'message', sessionId);
    if (!(await pathExists(msgDir))) return { logs: [] };

    let files: string[] = [];
    try {
      files = (await fs.readdir(msgDir)).filter((f) => f.endsWith('.json'));
    } catch {
      return { logs: [] };
    }

    const messages: OpenCodeMessage[] = [];
    for (const file of files) {
      const msg = await safeReadJson<OpenCodeMessage>(path.join(msgDir, file));
      if (msg) messages.push(msg);
    }
    messages.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));

    const logs: WorkLogEntry[] = [];
    let lastModel: string | undefined;

    for (const msg of messages) {
      const ts = new Date(msg.time?.created ?? Date.now()).toISOString();
      const model = msg.providerID && msg.modelID ? `${msg.providerID}/${msg.modelID}` : msg.modelID;
      if (model) lastModel = model;
      const role = msg.role === 'user' ? 'user' : 'assistant';

      const partDir = msg.id ? path.join(storageRoot, 'part', msg.id) : '';
      let parts: OpenCodePart[] = [];
      if (partDir && (await pathExists(partDir))) {
        const partFiles = (await fs.readdir(partDir).catch(() => [])).filter((f) => f.endsWith('.json')).sort();
        for (const pf of partFiles) {
          const part = await safeReadJson<OpenCodePart>(path.join(partDir, pf));
          if (part) parts.push(part);
        }
      }

      for (const part of parts) {
        if (part.type === 'text' && part.text) {
          logs.push({
            id: part.id || `${msg.id}-text`,
            timestamp: ts,
            kind: role,
            role,
            content: part.text,
            model,
          });
        } else if (part.type === 'reasoning' && part.text) {
          logs.push({
            id: part.id || `${msg.id}-think`,
            timestamp: ts,
            kind: 'thinking',
            role: 'assistant',
            content: part.text,
            model,
          });
        } else if (part.type === 'tool') {
          logs.push({
            id: part.id || `${msg.id}-tool`,
            timestamp: ts,
            kind: part.state?.status === 'error' ? 'error' : 'tool_call',
            role: 'assistant',
            toolName: part.tool || 'tool',
            content: `Called ${part.tool || 'tool'}`,
            toolInput: part.state?.input ? JSON.stringify(part.state.input, null, 2) : undefined,
            toolOutput:
              part.state?.output !== undefined
                ? typeof part.state.output === 'string'
                  ? part.state.output
                  : JSON.stringify(part.state.output, null, 2)
                : undefined,
            model,
          });
        }
      }
    }

    return { logs, lastModel };
  }
}
