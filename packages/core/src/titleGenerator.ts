import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  getAugmentedEnv,
  isInternalHelperText,
  TITLE_GEN_MARKER,
} from './adapters/base.js';
import type { AgentTask, WorkLogEntry } from './types.js';

const execFileAsync = promisify(execFile);

export type TitleGeneratorBackend =
  | 'auto'
  | 'agy'
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'traecli'
  | 'openai-api';

export interface TitleGeneratorConfig {
  enabled?: boolean;
  backend?: TitleGeneratorBackend;
  model?: string;
  apiBaseUrl?: string;
  apiKey?: string;
}

export interface TitleGenerationInput {
  rawTitle: string;
  agentName?: string;
  cwd?: string;
  firstUserMessage?: string;
  recentMessages?: string[];
}

export function needsSmartTitle(task: AgentTask): boolean {
  if (task.isSubagent) return false;
  const title = (task.title || '').trim();
  if (isInternalHelperText(title)) return false;
  if (!title) return true;
  if (/^please read the full task handoff/i.test(title)) return true;
  if (/^take over (?:remote )?task/i.test(title)) return true;
  if (/^(?:untitled agent task|antigravity |claude |codex |trae |gemini |opencode |cursor |copilot )/i.test(title)) {
    return true;
  }
  if (/https?:\/\/|\/Users\/|\/var\/|\/tmp\/|\/home\//i.test(title)) return true;
  if (title.length > 26) return true;
  return false;
}

export function buildTitlePrompt(input: TitleGenerationInput): string {
  const contextLines: string[] = [];
  if (input.firstUserMessage) {
    contextLines.push(`Initial request: ${input.firstUserMessage.slice(0, 500)}`);
  } else if (input.rawTitle) {
    contextLines.push(`Raw title: ${input.rawTitle.slice(0, 300)}`);
  }
  if (input.recentMessages && input.recentMessages.length > 0) {
    contextLines.push(
      `Recent activity: ${input.recentMessages.slice(0, 3).join(' | ').slice(0, 400)}`,
    );
  }
  if (input.cwd) {
    const folder = input.cwd.split(/[\\/]/).filter(Boolean).pop();
    if (folder) contextLines.push(`Project folder: ${folder}`);
  }

  return `${TITLE_GEN_MARKER} Summarize this coding/agent task into one concise, clear title (max 16 Chinese characters or 6 English words, use the same language as the user's request, plain text only, no quotes, no prefix, no trailing punctuation).\n${contextLines.join('\n')}`;
}

export function sanitizeGeneratedTitle(raw: string): string | null {
  if (!raw) return null;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      if (/^(?:error|failed|warn|info|debug|usage|fetching|traceback)\b/i.test(l)) return false;
      if (/^\d{4}-\d{2}-\d{2}T/.test(l)) return false;
      return true;
    });

  const candidate = lines.at(-1);
  if (!candidate) return null;

  let clean = candidate
    .replace(/^(?:title|标题|任务标题)\s*[:：]\s*/i, '')
    .replace(/^[*#>`"'“”‘’《》【】\-\s]+/, '')
    .replace(/[*`"'“”‘’《》【】。！!?.，,\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean || clean.length < 2) return null;
  if (/failed to|unauthorized|expired|not found|command failed/i.test(clean)) return null;
  if (clean.length > 42) clean = `${clean.slice(0, 40)}…`;
  return clean;
}

export async function generateSmartTitle(
  input: TitleGenerationInput,
  config: TitleGeneratorConfig = {},
): Promise<string | null> {
  if (config.enabled === false) return null;

  const prompt = buildTitlePrompt(input);
  const backend = config.backend ?? 'auto';

  if (backend === 'openai-api' || (backend === 'auto' && config.apiBaseUrl && config.apiKey)) {
    const apiTitle = await tryOpenAiCompatibleApi(prompt, config);
    if (apiTitle) return apiTitle;
    if (backend === 'openai-api') return null;
  }

  // Prefer ephemeral / no-session-persistence CLIs first so title generation leaves no session clutter
  const order: Array<Exclude<TitleGeneratorBackend, 'auto' | 'openai-api'>> =
    backend === 'auto'
      ? ['claude', 'codex', 'traecli', 'gemini', 'agy']
      : [backend];

  for (const tool of order) {
    const raw = await invokeSmallCliModel(tool, prompt, config.model);
    const cleaned = raw ? sanitizeGeneratedTitle(raw) : null;
    if (cleaned) return cleaned;
  }

  return null;
}

export function buildTitleInputFromTaskAndLogs(
  task: AgentTask,
  logs: WorkLogEntry[] = [],
): TitleGenerationInput {
  const userMsgs = logs
    .filter((l) => l.kind === 'user' && l.content.trim().length > 0)
    .map((l) => l.content.trim());
  const assistantMsgs = logs
    .filter((l) => l.kind === 'assistant' && l.content.trim().length > 0)
    .slice(-2)
    .map((l) => l.content.trim().slice(0, 180));

  return {
    rawTitle: task.title,
    agentName: task.agentName,
    cwd: task.cwd,
    firstUserMessage: userMsgs[0],
    recentMessages: [...userMsgs.slice(-2), ...assistantMsgs].slice(0, 3),
  };
}

async function tryOpenAiCompatibleApi(
  prompt: string,
  config: TitleGeneratorConfig,
): Promise<string | null> {
  if (!config.apiBaseUrl || !config.apiKey) return null;
  try {
    const url = `${config.apiBaseUrl.replace(/\/+$/, '')}/chat/completions`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        temperature: 0.2,
        max_tokens: 40,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content;
    return text ? sanitizeGeneratedTitle(text) : null;
  } catch {
    return null;
  }
}

async function invokeSmallCliModel(
  tool: 'agy' | 'claude' | 'codex' | 'gemini' | 'traecli',
  prompt: string,
  modelOverride?: string,
): Promise<string | null> {
  const env = getAugmentedEnv();
  const specs: Record<typeof tool, { cmd: string; args: string[]; timeout: number }> = {
    claude: {
      cmd: 'claude',
      args: ['--no-session-persistence', '--model', modelOverride || 'claude-haiku-4-5', '-p', prompt],
      timeout: 15_000,
    },
    codex: {
      cmd: 'codex',
      args: ['exec', '--ephemeral', '-m', modelOverride || 'o4-mini', prompt],
      timeout: 15_000,
    },
    gemini: {
      cmd: 'gemini',
      args: ['-m', modelOverride || 'gemini-2.5-flash', '-p', prompt],
      timeout: 15_000,
    },
    agy: {
      cmd: 'agy',
      args: [
        '--disable-slash-commands',
        '--model',
        modelOverride || 'gemini-4-carbon-low',
        '--output-format',
        'text',
        '--print-timeout',
        '15s',
        '-p',
        prompt,
      ],
      timeout: 20_000,
    },
    traecli: {
      cmd: 'traecli',
      args: [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '-m',
        modelOverride || 'Seed-2.1-Turbo',
        '-c',
        'model_reasoning_effort="low"',
        prompt,
      ],
      timeout: 15_000,
    },
  };

  const spec = specs[tool];
  const brainDir =
    tool === 'agy' ? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain') : undefined;
  let beforeDirs: Set<string> | undefined;
  if (brainDir) {
    try {
      beforeDirs = new Set(await fs.readdir(brainDir));
    } catch {
      beforeDirs = undefined;
    }
  }

  try {
    const { stdout } = await execFileAsync(spec.cmd, spec.args, {
      timeout: spec.timeout,
      maxBuffer: 512 * 1024,
      env,
    });
    return stdout?.trim() || null;
  } catch {
    return null;
  } finally {
    if (brainDir && beforeDirs) {
      await cleanupEphemeralAgyTitleSession(brainDir, beforeDirs).catch(() => {});
    }
  }
}

async function cleanupEphemeralAgyTitleSession(
  brainDir: string,
  beforeDirs: Set<string>,
): Promise<void> {
  const after = await fs.readdir(brainDir).catch(() => [] as string[]);
  for (const name of after) {
    if (beforeDirs.has(name)) continue;
    const convDir = path.join(brainDir, name);
    const tp = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const head = await fs.readFile(tp, 'utf8');
      if (head.includes(TITLE_GEN_MARKER)) {
        await fs.rm(convDir, { recursive: true, force: true });
      }
    } catch {
      // ignore non-matching or already deleted dir
    }
  }
}
