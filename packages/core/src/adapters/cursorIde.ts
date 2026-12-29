import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  makeTaskId,
  type AgentAdapter,
  type AgentTask,
  type CommandSpec,
  type ModelInfo,
  type ScanContext,
  type WorkLogEntry,
} from '../types.js';
import {
  buildCommandSpec,
  deriveTitle,
  detectCliCommand,
  findRecentFiles,
  getEditorUserDataDirs,
  inferStatusFromActivity,
  parseJsonl,
  pathExists,
  safeReadText,
} from './base.js';

const execFileAsync = promisify(execFile);

interface CursorTranscriptRow {
  role?: string;
  type?: string;
  text?: string;
  content?: string | Array<{ type?: string; text?: string }>;
  timestamp?: string;
  model?: string;
}

export class CursorIdeAdapter implements AgentAdapter {
  readonly id = 'cursor';
  readonly name = 'Cursor Agent';
  readonly category = 'ide' as const;
  readonly cliCommand = 'cursor';
  readonly description = 'Cursor IDE Agent transcripts (~/.cursor/projects & globalStorage)';

  readonly availableModels: ModelInfo[] = [
    { id: 'claude-4.6-sonnet', label: 'Claude 4.6 Sonnet', provider: 'Anthropic', tier: 'balanced' },
    { id: 'claude-4.6-opus', label: 'Claude 4.6 Opus', provider: 'Anthropic', tier: 'flagship' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', provider: 'OpenAI', tier: 'flagship' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'Google', tier: 'balanced' },
  ];

  readonly capabilities = {
    canResumeInteractive: true,
    canContinueHeadless: false,
    canSwitchModel: true,
    canStopProcess: false,
    canReceiveHandoff: false,
  };

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    const cli = await detectCliCommand('cursor', ['--version']);
    if (cli.installed) return cli;
    const dirs = getEditorUserDataDirs();
    for (const d of dirs.cursor) {
      if (await pathExists(d)) return { installed: true, version: 'IDE' };
    }
    return { installed: false };
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const tasks: AgentTask[] = [];
    const seen = new Set<string>();

    // 1. Scan ~/.cursor/projects/*/agent-transcripts/*
    const projectsRoot = path.join(ctx.homeDir, '.cursor', 'projects');
    if (await pathExists(projectsRoot)) {
      const files = await findRecentFiles(
        projectsRoot,
        (f) =>
          f.includes('agent-transcripts') &&
          (f.endsWith('.jsonl') || f.endsWith('.txt') || f.endsWith('.md')),
        { maxDepth: 4, limit: ctx.maxTasksPerAdapter },
      );

      for (const file of files) {
        const text = await safeReadText(file.filePath).catch(() => '');
        if (!text.trim()) continue;
        const logs = this.parseTranscript(text, file.filePath, file.mtimeMs);
        const sessionId = path.basename(file.filePath, path.extname(file.filePath));
        if (seen.has(sessionId)) continue;
        seen.add(sessionId);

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
          title: deriveTitle(firstUser, `Cursor ${sessionId.slice(0, 8)}`),
          status: inferStatusFromActivity({
            mtimeMs: file.mtimeMs,
            lastLog: logs.at(-1),
          }),
          preferredModel: ctx.modelOverrides[taskId],
          sourcePath: file.filePath,
          createdAt: new Date(file.birthtimeMs).toISOString(),
          updatedAt: new Date(file.mtimeMs).toISOString(),
          messageCount: logs.length,
          capabilities: this.capabilities,
        });
      }
    }

    // 2. Optionally inspect Cursor globalStorage state.vscdb via readonly sqlite3 CLI
    const dirs = getEditorUserDataDirs(ctx.homeDir);
    for (const cursorDir of dirs.cursor) {
      const vscdb = path.join(cursorDir, 'globalStorage', 'state.vscdb');
      if (!(await pathExists(vscdb))) continue;
      const dbTasks = await this.readComposerTasksFromSqlite(vscdb, ctx, seen);
      tasks.push(...dbTasks);
    }

    tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return tasks.slice(0, ctx.maxTasksPerAdapter);
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    if (task.sourcePath.endsWith('.vscdb')) {
      return this.readComposerLogsFromSqlite(task.sourcePath, task.sessionId);
    }
    const text = await safeReadText(task.sourcePath).catch(() => '');
    if (!text) return [];
    return this.parseTranscript(text, task.sourcePath, Date.now());
  }

  buildResumeCommand(task: AgentTask): CommandSpec | undefined {
    if (!task.cwd) return undefined;
    return buildCommandSpec('cursor', [task.cwd], task.cwd);
  }

  private parseTranscript(text: string, filePath: string, mtimeMs: number): WorkLogEntry[] {
    if (filePath.endsWith('.jsonl')) {
      const rows = parseJsonl<CursorTranscriptRow>(text);
      return rows.map((row, idx) => {
        const role = row.role === 'user' || row.type === 'user' ? 'user' : 'assistant';
        const content =
          typeof row.content === 'string'
            ? row.content
            : Array.isArray(row.content)
              ? row.content.map((c) => c.text ?? '').join('\n')
              : row.text ?? '';
        return {
          id: `cursor-${idx}`,
          timestamp: row.timestamp || new Date(mtimeMs).toISOString(),
          kind: role,
          role,
          content,
          model: row.model,
        };
      });
    }

    // Plain text / markdown transcript format (`user:` / `assistant:` sections)
    const logs: WorkLogEntry[] = [];
    const blocks = text.split(/\n(?=(?:user|assistant|system):)/i);
    let idx = 0;
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(user|assistant|system):\s*([\s\S]*)$/i);
      const role = match ? (match[1].toLowerCase() as 'user' | 'assistant' | 'system') : 'assistant';
      const content = match ? match[2].trim() : trimmed;
      logs.push({
        id: `cursor-txt-${idx++}`,
        timestamp: new Date(mtimeMs).toISOString(),
        kind: role === 'system' ? 'system' : role,
        role,
        content,
      });
    }
    return logs;
  }

  private async readComposerTasksFromSqlite(
    dbPath: string,
    ctx: ScanContext,
    seen: Set<string>,
  ): Promise<AgentTask[]> {
    try {
      const { stdout } = await execFileAsync(
        'sqlite3',
        [
          '-readonly',
          dbPath,
          "SELECT key, substr(value, 1, 2000) FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT 30;",
        ],
        { timeout: 2500, maxBuffer: 2 * 1024 * 1024 },
      );
      const tasks: AgentTask[] = [];
      for (const line of stdout.split('\n')) {
        const sep = line.indexOf('|');
        if (sep < 0) continue;
        const key = line.slice(0, sep).trim();
        const raw = line.slice(sep + 1).trim();
        const sessionId = key.replace(/^composerData:/, '');
        if (!sessionId || seen.has(sessionId)) continue;
        seen.add(sessionId);

        let title = `Cursor Composer ${sessionId.slice(0, 8)}`;
        let createdAt = new Date().toISOString();
        let updatedAt = createdAt;
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (typeof parsed.name === 'string' && parsed.name) title = parsed.name;
          if (typeof parsed.createdAt === 'number') createdAt = new Date(parsed.createdAt).toISOString();
          if (typeof parsed.lastUpdatedAt === 'number') updatedAt = new Date(parsed.lastUpdatedAt).toISOString();
        } catch {
          const nameMatch = raw.match(/"name"\s*:\s*"([^"]+)"/);
          if (nameMatch) title = nameMatch[1];
        }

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
          title,
          status: 'idle',
          preferredModel: ctx.modelOverrides[taskId],
          sourcePath: dbPath,
          createdAt,
          updatedAt,
          capabilities: this.capabilities,
        });
      }
      return tasks;
    } catch {
      return [];
    }
  }

  private async readComposerLogsFromSqlite(
    dbPath: string,
    sessionId: string,
  ): Promise<WorkLogEntry[]> {
    const safeSessionId = sessionId.replace(/'/g, "''");
    try {
      const { stdout } = await execFileAsync(
        'sqlite3',
        [
          '-readonly',
          dbPath,
          `SELECT value FROM cursorDiskKV WHERE key = 'composerData:${safeSessionId}' LIMIT 1;`,
        ],
        { timeout: 3000, maxBuffer: 6 * 1024 * 1024 },
      );
      const data = JSON.parse(stdout.trim()) as {
        conversation?: Array<{ type?: number; text?: string; createdAt?: number }>;
      };
      return (data.conversation ?? [])
        .filter((m) => m.text)
        .map((m, idx) => ({
          id: `cursor-db-${idx}`,
          timestamp: new Date(m.createdAt ?? Date.now()).toISOString(),
          kind: m.type === 1 ? 'user' : 'assistant',
          role: m.type === 1 ? 'user' : 'assistant',
          content: m.text || '',
        }));
    } catch {
      return [];
    }
  }
}
