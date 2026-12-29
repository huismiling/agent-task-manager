import * as path from 'node:path';
import { findMatchingProcess } from '../processMonitor.js';
import {
  makeTaskId,
  type AgentAdapter,
  type AgentTask,
  type CommandSpec,
  type CustomAgentConfig,
  type HandoffBundle,
  type ModelInfo,
  type ScanContext,
  type WorkLogEntry,
} from '../types.js';
import {
  buildCommandSpec,
  deriveTitle,
  detectCliCommand,
  expandHome,
  findRecentFiles,
  inferStatusFromActivity,
  parseJsonl,
  pathExists,
  safeReadJson,
  safeReadText,
} from './base.js';

export class CustomCliAdapter implements AgentAdapter {
  readonly id: string;
  readonly name: string;
  readonly category = 'custom' as const;
  readonly cliCommand: string;
  readonly description: string;
  readonly availableModels: ModelInfo[];
  readonly capabilities = {
    canResumeInteractive: true,
    canContinueHeadless: true,
    canSwitchModel: true,
    canStopProcess: true,
    canReceiveHandoff: true,
  };

  constructor(private readonly config: CustomAgentConfig) {
    this.id = config.id;
    this.name = config.name;
    this.cliCommand = config.cliCommand;
    this.description = `Custom CLI (${config.cliCommand} @ ${config.sessionsDir})`;
    this.availableModels = (config.models ?? []).map((m) => ({
      id: m,
      label: m,
      provider: config.name,
    }));
  }

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    return detectCliCommand(this.cliCommand, ['--version']);
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const dir = expandHome(this.config.sessionsDir, ctx.homeDir);
    if (!(await pathExists(dir))) return [];
    const ext = this.config.fileExtension || '.jsonl';

    const files = await findRecentFiles(
      dir,
      (f) => f.endsWith(ext),
      { maxDepth: 3, limit: ctx.maxTasksPerAdapter },
    );

    const tasks: AgentTask[] = [];
    for (const file of files) {
      const logs = await this.parseFile(file.filePath, file.mtimeMs);
      const sessionId = path.basename(file.filePath, ext);
      const proc = findMatchingProcess(
        ctx.runningProcesses,
        [new RegExp(`\\b${escapeRegex(this.cliCommand)}\\b`, 'i')],
        sessionId,
      );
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
        title: deriveTitle(firstUser, `${this.name} ${sessionId.slice(0, 10)}`),
        status: inferStatusFromActivity({
          pid: proc?.pid,
          mtimeMs: file.mtimeMs,
          lastLog: logs.at(-1),
        }),
        model: logs.map((l) => l.model).filter(Boolean).at(-1),
        preferredModel: ctx.modelOverrides[taskId],
        pid: proc?.pid,
        sourcePath: file.filePath,
        createdAt: new Date(file.birthtimeMs).toISOString(),
        updatedAt: new Date(file.mtimeMs).toISOString(),
        messageCount: logs.length,
        capabilities: this.capabilities,
      });
    }

    return tasks;
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    return this.parseFile(task.sourcePath, Date.now());
  }

  buildResumeCommand(task: AgentTask, model?: string): CommandSpec {
    const template = this.config.resumeArgsTemplate || '--resume {{sessionId}}';
    const effectiveModel = model || task.preferredModel;
    const args = expandTemplateArgs(template, {
      sessionId: task.sessionId,
      model: effectiveModel ?? '',
      cwd: task.cwd ?? '',
      prompt: '',
    });
    if (effectiveModel && !template.includes('{{model}}')) {
      args.push(this.config.modelFlag || '--model', effectiveModel);
    }
    return buildCommandSpec(this.cliCommand, args, task.cwd);
  }

  buildContinueCommand(task: AgentTask, prompt: string, model?: string): CommandSpec {
    const template = this.config.continueArgsTemplate || '--resume {{sessionId}} -p {{prompt}}';
    const effectiveModel = model || task.preferredModel;
    const args = expandTemplateArgs(template, {
      sessionId: task.sessionId,
      model: effectiveModel ?? '',
      cwd: task.cwd ?? '',
      prompt,
    });
    if (effectiveModel && !template.includes('{{model}}')) {
      args.push(this.config.modelFlag || '--model', effectiveModel);
    }
    return buildCommandSpec(this.cliCommand, args, task.cwd);
  }

  buildNewTaskCommand(prompt: string, cwd: string, model?: string): CommandSpec {
    const args: string[] = [];
    if (model) args.push(this.config.modelFlag || '--model', model);
    if (prompt.trim()) args.push(prompt);
    return buildCommandSpec(this.cliCommand, args, cwd);
  }

  buildHandoffCommand(
    bundle: HandoffBundle,
    cwd: string,
    model?: string,
  ): CommandSpec {
    const args: string[] = [];
    if (model) args.push(this.config.modelFlag || '--model', model);
    args.push(bundle.markdownPrompt);
    return buildCommandSpec(this.cliCommand, args, cwd);
  }

  private async parseFile(filePath: string, mtimeMs: number): Promise<WorkLogEntry[]> {
    const format = this.config.format || 'jsonl';
    const fallbackTs = new Date(mtimeMs).toISOString();

    if (format === 'jsonl') {
      const text = await safeReadText(filePath).catch(() => '');
      const rows = parseJsonl<Record<string, unknown>>(text);
      return rows.map((row, idx) => {
        const roleRaw = String(row.role ?? row.type ?? 'assistant').toLowerCase();
        const kind =
          roleRaw.includes('user')
            ? 'user'
            : roleRaw.includes('error')
              ? 'error'
              : roleRaw.includes('tool')
                ? 'tool_call'
                : 'assistant';
        const content =
          typeof row.content === 'string'
            ? row.content
            : typeof row.message === 'string'
              ? row.message
              : typeof row.text === 'string'
                ? row.text
                : JSON.stringify(row);
        return {
          id: `custom-${idx}`,
          timestamp: typeof row.timestamp === 'string' ? row.timestamp : fallbackTs,
          kind,
          role: kind === 'user' ? 'user' : 'assistant',
          content,
          model: typeof row.model === 'string' ? row.model : undefined,
        };
      });
    }

    if (format === 'json') {
      const data = await safeReadJson<unknown>(filePath);
      const list = Array.isArray(data)
        ? data
        : data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).messages)
          ? ((data as Record<string, unknown>).messages as unknown[])
          : [];
      return list.map((item, idx) => {
        const obj = (item && typeof item === 'object' ? item : { content: String(item) }) as Record<
          string,
          unknown
        >;
        const role = String(obj.role ?? 'assistant').toLowerCase() === 'user' ? 'user' : 'assistant';
        return {
          id: `custom-json-${idx}`,
          timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : fallbackTs,
          kind: role,
          role,
          content: String(obj.content ?? obj.text ?? JSON.stringify(obj)),
          model: typeof obj.model === 'string' ? obj.model : undefined,
        };
      });
    }

    const text = await safeReadText(filePath).catch(() => '');
    if (!text.trim()) return [];
    return [
      {
        id: 'custom-text-0',
        timestamp: fallbackTs,
        kind: 'assistant',
        role: 'assistant',
        content: text,
      },
    ];
  }
}

function expandTemplateArgs(template: string, vars: Record<string, string>): string[] {
  const tokens = template.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  return tokens
    .map((tok) => {
      const unquoted = tok.startsWith('"') && tok.endsWith('"') ? tok.slice(1, -1) : tok;
      return unquoted.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
    })
    .filter((t) => t.length > 0);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
