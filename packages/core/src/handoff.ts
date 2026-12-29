import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentTask, HandoffBundle, WorkLogEntry } from './types.js';

export function buildHandoffBundle(
  task: AgentTask,
  logs: WorkLogEntry[],
  additionalInstruction?: string,
  maxEntries = 18,
): HandoffBundle {
  const relevantLogs = logs.filter(
    (entry) =>
      entry.kind === 'user' ||
      entry.kind === 'assistant' ||
      entry.kind === 'tool_call' ||
      entry.kind === 'error',
  );
  const recent = relevantLogs.slice(-maxEntries);

  const fileSet = new Set<string>(task.modifiedFiles ?? []);
  for (const entry of logs) {
    for (const f of entry.files ?? []) {
      fileSet.add(f);
    }
  }
  const modifiedFiles = Array.from(fileSet).slice(0, 40);

  const lines: string[] = [
    `# Agent Task Handoff`,
    ``,
    `You are taking over an existing engineering task from **${task.agentName}** (${task.hostName}).`,
    ``,
    `## Task Context`,
    `- **Title**: ${task.title}`,
    `- **Original Session ID**: \`${task.sessionId}\``,
    `- **Source Agent**: ${task.agentName} (${task.adapterId})`,
    `- **Previous Model**: ${task.model ?? 'unknown'}`,
    `- **Working Directory**: ${task.cwd ?? '(unspecified)'}`,
    `- **Current Status**: ${task.status}`,
    `- **Last Updated**: ${task.updatedAt}`,
  ];

  if (modifiedFiles.length > 0) {
    lines.push(``, `## Touched / Relevant Files`);
    for (const file of modifiedFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  lines.push(``, `## Recent Worklog (${recent.length} entries)`);
  for (const entry of recent) {
    const label =
      entry.kind === 'tool_call'
        ? `TOOL(${entry.toolName ?? 'call'})`
        : entry.kind.toUpperCase();
    const body = truncateText(entry.content || entry.toolInput || '', 900);
    lines.push(``, `### [${entry.timestamp}] ${label}`, body);
  }

  lines.push(``, `## Takeover Instructions`);
  if (additionalInstruction && additionalInstruction.trim().length > 0) {
    lines.push(additionalInstruction.trim());
  } else {
    lines.push(
      `Inspect the current workspace state, verify what has already been completed from the worklog above, and continue executing the remaining work cleanly without redoing finished steps.`,
    );
  }

  const markdownPrompt = lines.join('\n');
  const compactPrompt = [
    `Take over task "${task.title}" from ${task.agentName} (session ${task.sessionId}).`,
    task.cwd ? `Workspace: ${task.cwd}.` : '',
    modifiedFiles.length > 0 ? `Files: ${modifiedFiles.slice(0, 10).join(', ')}.` : '',
    additionalInstruction
      ? `Next instruction: ${additionalInstruction}`
      : `Continue from the latest progress shown in the handoff file.`,
  ]
    .filter(Boolean)
    .join(' ');

  return {
    sourceTask: task,
    generatedAt: new Date().toISOString(),
    markdownPrompt,
    compactPrompt,
    recentEntryCount: recent.length,
    modifiedFiles,
  };
}

/**
 * Persists a handoff markdown file to a temp/workspace location so CLI agents
 * with short argv limits can read the complete structured context cleanly.
 */
export async function writeHandoffFile(bundle: HandoffBundle): Promise<string> {
  const dir = path.join(os.tmpdir(), 'agent-task-manager-handoffs');
  await fs.mkdir(dir, { recursive: true });
  const safeId = bundle.sourceTask.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const filePath = path.join(dir, `handoff-${safeId}-${Date.now()}.md`);
  await fs.writeFile(filePath, bundle.markdownPrompt, 'utf8');
  return filePath;
}

export function exportTaskToMarkdown(task: AgentTask, logs: WorkLogEntry[]): string {
  const lines: string[] = [
    `# ${task.title}`,
    ``,
    `| Field | Value |`,
    `| --- | --- |`,
    `| Agent | ${task.agentName} (\`${task.adapterId}\`) |`,
    `| Host | ${task.hostName} (\`${task.hostKind}\`) |`,
    `| Session ID | \`${task.sessionId}\` |`,
    `| Status | ${task.status} |`,
    `| Model | ${task.preferredModel ?? task.model ?? '-'} |`,
    `| Workspace | ${task.cwd ?? '-'} |`,
    `| Updated | ${task.updatedAt} |`,
    ``,
    `## Worklog`,
  ];

  for (const entry of logs) {
    lines.push(``);
    const titlePart = entry.toolName ? ` (${entry.toolName})` : entry.title ? ` - ${entry.title}` : '';
    lines.push(`### ${entry.kind.toUpperCase()}${titlePart} — ${entry.timestamp}`);
    if (entry.content) {
      lines.push(``, entry.content);
    }
    if (entry.toolInput) {
      lines.push(``, '```json', entry.toolInput, '```');
    }
    if (entry.toolOutput) {
      lines.push(``, '<details><summary>Tool Output</summary>', '', '```', entry.toolOutput, '```', '</details>');
    }
  }
  return lines.join('\n');
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}\n... [truncated ${clean.length - maxLen} chars]`;
}
