import * as fs from 'node:fs/promises';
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
  type WorkLogEntry,
} from '../types.js';
import {
  buildCommandSpec,
  deriveTitle,
  detectCliCommand,
  inferStatusFromActivity,
  pathExists,
  readYamlScalar,
  safeReadText,
  writeYamlScalar,
} from './base.js';

export class AiderAdapter implements AgentAdapter {
  readonly id = 'aider';
  readonly name = 'Aider';
  readonly category = 'cli' as const;
  readonly cliCommand = 'aider';
  readonly description = 'Aider AI Pair Programmer (.aider.chat.history.md)';

  readonly availableModels: ModelInfo[] = [
    { id: 'sonnet', label: 'Claude Sonnet (alias)', provider: 'Anthropic', tier: 'balanced' },
    { id: 'opus', label: 'Claude Opus (alias)', provider: 'Anthropic', tier: 'flagship' },
    { id: 'o3', label: 'OpenAI o3', provider: 'OpenAI', tier: 'reasoning' },
    { id: 'deepseek/deepseek-reasoner', label: 'DeepSeek R1', provider: 'DeepSeek', tier: 'reasoning' },
    { id: 'gemini/gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'Google', tier: 'flagship' },
  ];

  readonly optionDefinitions: AgentOptionDefinition[] = [
    {
      key: 'mode',
      label: 'Edit Format',
      choices: [
        { value: '', label: 'Default' },
        { value: 'diff', label: 'Diff' },
        { value: 'whole', label: 'Whole' },
        { value: 'architect', label: 'Architect' },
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
    return detectCliCommand('aider', ['--version']);
  }

  async readNativeConfig(homeDir = os.homedir()): Promise<NativeAgentConfig> {
    const cfgPath = path.join(homeDir, '.aider.conf.yml');
    if (!(await pathExists(cfgPath))) return {};
    const model = await readYamlScalar(cfgPath, 'model');
    return { model, configPath: cfgPath };
  }

  async writeNativeDefaultModel(
    modelId: string,
    homeDir = os.homedir(),
  ): Promise<NativeConfigWriteResult> {
    const cfgPath = path.join(homeDir, '.aider.conf.yml');
    try {
      await writeYamlScalar(cfgPath, 'model', modelId);
      return { updated: true, configPath: cfgPath, message: `Synced default model to ${cfgPath}` };
    } catch (err) {
      return { updated: false, configPath: cfgPath, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const candidateDirs = new Set<string>(ctx.workspaces);
    candidateDirs.add(ctx.homeDir);

    const tasks: AgentTask[] = [];
    for (const dir of candidateDirs) {
      const historyFile = path.join(dir, '.aider.chat.history.md');
      if (!(await pathExists(historyFile))) continue;

      let st;
      try {
        st = await fs.stat(historyFile);
      } catch {
        continue;
      }
      const text = await safeReadText(historyFile).catch(() => '');
      if (!text.trim()) continue;

      const logs = this.parseHistory(text, st.mtimeMs);
      const sessionId = Buffer.from(dir).toString('base64url').slice(0, 24);
      const proc = findMatchingProcess(ctx.runningProcesses, [/\baider\b/i], undefined, dir);
      const taskId = makeTaskId('local', this.id, sessionId);
      const firstUser = logs.find((l) => l.kind === 'user')?.content;

      tasks.push({
        id: taskId,
        sessionId,
        adapterId: this.id,
        agentName: this.name,
        agentCategory: this.category,
        hostId: 'local',
        hostName: 'Local Machine',
        hostKind: 'local',
        title: deriveTitle(firstUser, `Aider (${path.basename(dir)})`),
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: st.mtimeMs,
          lastLog: logs.at(-1),
        }),
        cwd: dir,
        preferredModel: ctx.modelOverrides[taskId],
        pid: proc?.pid,
        sourcePath: historyFile,
        createdAt: new Date(st.birthtimeMs || st.ctimeMs).toISOString(),
        updatedAt: new Date(st.mtimeMs).toISOString(),
        messageCount: logs.length,
        capabilities: this.capabilities,
      });
    }

    return tasks.slice(0, ctx.maxTasksPerAdapter);
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    const text = await safeReadText(task.sourcePath).catch(() => '');
    if (!text) return [];
    return this.parseHistory(text, Date.now());
  }

  buildResumeCommand(
    task: AgentTask,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args = ['--restore-chat-history'];
    const effectiveModel = model || task.preferredModel;
    const opts = { ...(task.sessionOptions ?? {}), ...(sessionOptions ?? {}) };
    if (effectiveModel) args.push('--model', effectiveModel);
    if (opts.mode) args.push('--edit-format', opts.mode);
    return buildCommandSpec('aider', args, task.cwd);
  }

  buildContinueCommand(
    task: AgentTask,
    prompt: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): CommandSpec {
    const args = ['--restore-chat-history', '--yes-always'];
    const effectiveModel = model || task.preferredModel;
    const opts = { ...(task.sessionOptions ?? {}), ...(sessionOptions ?? {}) };
    if (effectiveModel) args.push('--model', effectiveModel);
    if (opts.mode) args.push('--edit-format', opts.mode);
    args.push('--message', prompt);
    return buildCommandSpec('aider', args, task.cwd);
  }

  buildNewTaskCommand(prompt: string, cwd: string, model?: string): CommandSpec {
    const args: string[] = [];
    if (model) args.push('--model', model);
    if (prompt.trim()) args.push('--message', prompt);
    return buildCommandSpec('aider', args, cwd);
  }

  buildHandoffCommand(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
    mode: 'interactive' | 'headless' = 'interactive',
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push('--model', model);
    if (mode === 'headless') {
      args.push('--yes-always', '--message', bundle.markdownPrompt);
    } else {
      args.push('--message', bundle.markdownPrompt);
    }
    return buildCommandSpec('aider', args, cwd);
  }

  private parseHistory(text: string, fallbackMtimeMs: number): WorkLogEntry[] {
    const logs: WorkLogEntry[] = [];
    const lines = text.split('\n');
    let currentTs = new Date(fallbackMtimeMs).toISOString();
    let buffer: string[] = [];
    let currentKind: 'user' | 'assistant' | null = null;
    let idx = 0;

    const flush = () => {
      if (!currentKind) return;
      const body = buffer.join('\n').trim();
      if (body) {
        logs.push({
          id: `aider-${idx++}`,
          timestamp: currentTs,
          kind: currentKind,
          role: currentKind,
          content: body,
        });
      }
      buffer = [];
    };

    for (const line of lines) {
      const sessionMatch = line.match(/^#\s*aider chat started at\s+(.+)$/i);
      if (sessionMatch) {
        flush();
        const parsed = Date.parse(sessionMatch[1].trim());
        if (!Number.isNaN(parsed)) currentTs = new Date(parsed).toISOString();
        currentKind = null;
        continue;
      }
      if (line.startsWith('#### ')) {
        flush();
        currentKind = 'user';
        buffer.push(line.slice(5));
        continue;
      }
      if (currentKind === 'user' && line.trim() === '') {
        flush();
        currentKind = 'assistant';
        continue;
      }
      if (!currentKind && line.trim()) {
        currentKind = 'assistant';
      }
      buffer.push(line);
    }
    flush();

    return logs;
  }
}
