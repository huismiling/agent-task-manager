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
  findRecentFiles,
  getEditorUserDataDirs,
  inferStatusFromActivity,
  pathExists,
  safeReadJson,
} from './base.js';

interface CopilotChatSession {
  sessionId?: string;
  customTitle?: string;
  creationDate?: number;
  lastMessageDate?: number;
  requests?: Array<{
    requestId?: string;
    timestamp?: number;
    modelId?: string;
    message?: { text?: string };
    response?: Array<{
      value?: string;
      kind?: string;
      invocationMessage?: string | { value?: string };
    }>;
  }>;
}

export class CopilotChatAdapter implements AgentAdapter {
  readonly id = 'copilot';
  readonly name = 'GitHub Copilot';
  readonly category = 'ide' as const;
  readonly description = 'VS Code GitHub Copilot Chat & Agent sessions';

  readonly availableModels: ModelInfo[] = [
    { id: 'copilot/claude-sonnet-4.6', label: 'Claude Sonnet 4.6', provider: 'Copilot', tier: 'balanced' },
    { id: 'copilot/gpt-5.3-codex', label: 'GPT-5.3 Codex', provider: 'Copilot', tier: 'flagship' },
    { id: 'copilot/gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'Copilot', tier: 'balanced' },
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
    for (const userDir of dirs.vscode) {
      if (await pathExists(path.join(userDir, 'workspaceStorage'))) {
        return { installed: true, version: 'VS Code' };
      }
    }
    return { installed: false };
  }

  async listTasks(ctx: ScanContext): Promise<AgentTask[]> {
    const dirs = getEditorUserDataDirs(ctx.homeDir);
    const tasks: AgentTask[] = [];

    for (const userDir of dirs.vscode) {
      const wsStorage = path.join(userDir, 'workspaceStorage');
      if (!(await pathExists(wsStorage))) continue;

      const files = await findRecentFiles(
        wsStorage,
        (f) => f.includes(`${path.sep}chatSessions${path.sep}`) && f.endsWith('.json'),
        { maxDepth: 3, limit: ctx.maxTasksPerAdapter },
      );

      for (const file of files) {
        const session = await safeReadJson<CopilotChatSession>(file.filePath);
        if (!session || !Array.isArray(session.requests) || session.requests.length === 0) {
          continue;
        }
        const logs = this.parseSession(session);
        const sessionId = session.sessionId || path.basename(file.filePath, '.json');
        const taskId = makeTaskId('local', this.id, sessionId);
        const lastModel = session.requests
          .map((r) => r.modelId)
          .filter(Boolean)
          .at(-1);

        // Try reading workspace.json in sibling folder to recover cwd
        const wsJson = await safeReadJson<{ folder?: string }>(
          path.join(path.dirname(path.dirname(file.filePath)), 'workspace.json'),
        );
        const cwd = wsJson?.folder?.startsWith('file://')
          ? decodeURIComponent(wsJson.folder.replace(/^file:\/\//, ''))
          : undefined;

        tasks.push({
          id: taskId,
          sessionId,
          adapterId: this.id,
          agentName: this.name,
          agentCategory: this.category,
          hostId: 'local',
          hostName: 'Local Machine',
          hostKind: 'local',
          title:
            session.customTitle ||
            deriveTitle(session.requests[0]?.message?.text, `Copilot ${sessionId.slice(0, 8)}`),
          status: inferStatusFromActivity({
            mtimeMs: session.lastMessageDate ?? file.mtimeMs,
            lastLog: logs.at(-1),
          }),
          cwd,
          model: lastModel,
          preferredModel: ctx.modelOverrides[taskId],
          sourcePath: file.filePath,
          createdAt: new Date(session.creationDate ?? file.birthtimeMs).toISOString(),
          updatedAt: new Date(session.lastMessageDate ?? file.mtimeMs).toISOString(),
          messageCount: logs.length,
          capabilities: this.capabilities,
        });
      }
    }

    tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return tasks.slice(0, ctx.maxTasksPerAdapter);
  }

  async getTaskLogs(task: AgentTask): Promise<WorkLogEntry[]> {
    if (!task.sourcePath) return [];
    const session = await safeReadJson<CopilotChatSession>(task.sourcePath);
    if (!session) return [];
    return this.parseSession(session);
  }

  private parseSession(session: CopilotChatSession): WorkLogEntry[] {
    const logs: WorkLogEntry[] = [];
    let idx = 0;

    for (const req of session.requests ?? []) {
      const ts = new Date(req.timestamp ?? session.lastMessageDate ?? Date.now()).toISOString();
      if (req.message?.text) {
        logs.push({
          id: req.requestId || `cop-u-${idx++}`,
          timestamp: ts,
          kind: 'user',
          role: 'user',
          content: req.message.text,
        });
      }

      const responseTextParts: string[] = [];
      for (const part of req.response ?? []) {
        if (part.kind === 'toolInvocationSerialized' || part.invocationMessage) {
          const msg =
            typeof part.invocationMessage === 'string'
              ? part.invocationMessage
              : part.invocationMessage?.value ?? 'Tool call';
          logs.push({
            id: `cop-t-${idx++}`,
            timestamp: ts,
            kind: 'tool_call',
            role: 'assistant',
            toolName: 'copilot_tool',
            content: msg,
            model: req.modelId,
          });
        } else if (typeof part.value === 'string' && part.value) {
          responseTextParts.push(part.value);
        }
      }

      if (responseTextParts.length > 0) {
        logs.push({
          id: `cop-a-${idx++}`,
          timestamp: ts,
          kind: 'assistant',
          role: 'assistant',
          content: responseTextParts.join(''),
          model: req.modelId,
        });
      }
    }

    return logs;
  }
}
