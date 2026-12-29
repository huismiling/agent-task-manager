import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  makeTaskId,
  type AgentAdapter,
  type AgentTask,
  type ModelInfo,
  type ScanContext,
  type WorkLogEntry,
} from '../types.js';
import {
  deriveTitle,
  getEditorUserDataDirs,
  inferStatusFromActivity,
  pathExists,
  safeReadJson,
} from './base.js';

interface ClineUiMessage {
  ts?: number;
  type?: 'say' | 'ask';
  say?: string;
  ask?: string;
  text?: string;
}

interface ClineApiMessage {
  role?: string;
  content?: string | Array<{ type?: string; text?: string; name?: string; input?: unknown }>;
}

const CLINE_EXTENSION_IDS = [
  { extId: 'saoudrizwan.claude-dev', label: 'Cline' },
  { extId: 'rooveterinaryinc.roo-cline', label: 'Roo Code' },
  { extId: 'kilocode.kilo-code', label: 'Kilo Code' },
];

export class ClineRooAdapter implements AgentAdapter {
  readonly id = 'cline-roo';
  readonly name = 'Cline / Roo Code';
  readonly category = 'ide' as const;
  readonly description = 'VS Code / Cursor IDE extensions (Cline, Roo Code, Kilo Code)';

  readonly availableModels: ModelInfo[] = [
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'Anthropic', tier: 'balanced' },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', provider: 'Anthropic', tier: 'flagship' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', provider: 'OpenAI', tier: 'flagship' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'Google', tier: 'balanced' },
  ];

  readonly capabilities = {
    canResumeInteractive: false,
    canContinueHeadless: false,
    canSwitchModel: true,
    canStopProcess: false,
    canReceiveHandoff: false,
  };

  async detectInstalled(): Promise<{ installed: boolean; version?: string }> {
    const dirs = getEditorUserDataDirs();
    for (const userDir of [...dirs.vscode, ...dirs.cursor]) {
      for (const ext of CLINE_EXTENSION_IDS) {
        if (await pathExists(path.join(userDir, 'globalStorage', ext.extId))) {
          return { installed: true, version: ext.label };
        }
      }
    }
    return { installed: false };
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const dirs = getEditorUserDataDirs(ctx.homeDir);
    const allUserDirs = [...dirs.vscode, ...dirs.cursor];
    const tasks: AgentTask[] = [];

    for (const userDir of allUserDirs) {
      for (const ext of CLINE_EXTENSION_IDS) {
        const tasksDir = path.join(userDir, 'globalStorage', ext.extId, 'tasks');
        if (!(await pathExists(tasksDir))) continue;

        let entries;
        try {
          entries = await fs.readdir(tasksDir, { withFileTypes: true });
        } catch {
          continue;
        }

        const taskDirs: Array<{ id: string; dir: string; mtimeMs: number; birthtimeMs: number }> = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const full = path.join(tasksDir, entry.name);
          const uiFile = path.join(full, 'ui_messages.json');
          const apiFile = path.join(full, 'api_conversation_history.json');
          const probe = (await pathExists(uiFile)) ? uiFile : apiFile;
          try {
            const st = await fs.stat(probe);
            taskDirs.push({
              id: entry.name,
              dir: full,
              mtimeMs: st.mtimeMs,
              birthtimeMs: st.birthtimeMs || st.ctimeMs,
            });
          } catch {
            // skip
          }
        }

        taskDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const td of taskDirs.slice(0, ctx.maxTasksPerAdapter)) {
          const logs = await this.readTaskDirLogs(td.dir);
          if (logs.length === 0) continue;

          const firstUser = logs.find((l) => l.kind === 'user')?.content;
          const sessionId = `${ext.label.toLowerCase().replace(/\s+/g, '-')}:${td.id}`;
          const taskId = makeTaskId('local', this.id, sessionId);

          tasks.push({
            id: taskId,
            sessionId,
            adapterId: this.id,
            agentName: ext.label,
            agentCategory: this.category,
            hostId: 'local',
            hostName: 'Local Machine',
            hostKind: 'local',
            title: deriveTitle(firstUser, `${ext.label} Task ${td.id}`),
            status: inferStatusFromActivity({
              mtimeMs: td.mtimeMs,
              lastLog: logs.at(-1),
            }),
            preferredModel: ctx.modelOverrides[taskId],
            sourcePath: td.dir,
            createdAt: new Date(Number(td.id) || td.birthtimeMs).toISOString(),
            updatedAt: new Date(td.mtimeMs).toISOString(),
            messageCount: logs.length,
            capabilities: this.capabilities,
            metadata: { extensionId: ext.extId },
          });
        }
      }
    }

    tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return tasks.slice(0, ctx.maxTasksPerAdapter);
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    return this.readTaskDirLogs(task.sourcePath);
  }

  private async readTaskDirLogs(taskDir: string): Promise<WorkLogEntry[]> {
    const uiMessages = await safeReadJson<ClineUiMessage[]>(path.join(taskDir, 'ui_messages.json'));
    if (Array.isArray(uiMessages) && uiMessages.length > 0) {
      return uiMessages
        .filter((m) => m.text && m.text.trim().length > 0)
        .map((m, idx) => {
          const ts = new Date(m.ts ?? Date.now()).toISOString();
          if (m.say === 'task' || m.say === 'user_feedback') {
            return {
              id: `cline-ui-${idx}`,
              timestamp: ts,
              kind: 'user' as const,
              role: 'user' as const,
              content: m.text || '',
              rawType: m.say,
            };
          }
          if (m.say === 'reasoning') {
            return {
              id: `cline-ui-${idx}`,
              timestamp: ts,
              kind: 'thinking' as const,
              role: 'assistant' as const,
              content: m.text || '',
              rawType: m.say,
            };
          }
          if (m.say === 'error') {
            return {
              id: `cline-ui-${idx}`,
              timestamp: ts,
              kind: 'error' as const,
              role: 'system' as const,
              content: m.text || '',
              rawType: m.say,
            };
          }
          if (m.say === 'tool' || m.say === 'command' || m.ask === 'command' || m.ask === 'tool') {
            return {
              id: `cline-ui-${idx}`,
              timestamp: ts,
              kind: 'tool_call' as const,
              role: 'assistant' as const,
              toolName: m.say || m.ask || 'tool',
              content: m.text || '',
              rawType: m.say || m.ask,
            };
          }
          return {
            id: `cline-ui-${idx}`,
            timestamp: ts,
            kind: 'assistant' as const,
            role: 'assistant' as const,
            content: m.text || '',
            rawType: m.say || m.ask,
          };
        });
    }

    const apiMessages = await safeReadJson<ClineApiMessage[]>(
      path.join(taskDir, 'api_conversation_history.json'),
    );
    if (!Array.isArray(apiMessages)) return [];

    const logs: WorkLogEntry[] = [];
    let idx = 0;
    for (const msg of apiMessages) {
      const ts = new Date().toISOString();
      const role = msg.role === 'user' ? 'user' : 'assistant';
      if (typeof msg.content === 'string') {
        logs.push({
          id: `cline-api-${idx++}`,
          timestamp: ts,
          kind: role,
          role,
          content: msg.content,
        });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            logs.push({
              id: `cline-api-${idx++}`,
              timestamp: ts,
              kind: role,
              role,
              content: block.text,
            });
          } else if (block.type === 'tool_use') {
            logs.push({
              id: `cline-api-${idx++}`,
              timestamp: ts,
              kind: 'tool_call',
              role: 'assistant',
              toolName: block.name || 'tool',
              content: `Called ${block.name || 'tool'}`,
              toolInput: JSON.stringify(block.input ?? {}, null, 2),
            });
          }
        }
      }
    }
    return logs;
  }
}
