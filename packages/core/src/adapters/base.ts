import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentModelOptionInput,
  CommandSpec,
  ModelInfo,
  TaskStatus,
  TokenUsage,
  WorkLogEntry,
} from '../types.js';

const execFileAsync = promisify(execFile);

export const TITLE_GEN_MARKER = '[AGENT_HUB_TITLE_GEN]';

export function isInternalHelperText(text?: string): boolean {
  return Boolean(text && text.includes(TITLE_GEN_MARKER));
}

export function expandHome(inputPath: string, homeDir = os.homedir()): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/')) return path.join(homeDir, inputPath.slice(2));
  return inputPath;
}

export function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildCommandSpec(
  command: string,
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
): CommandSpec {
  const displayCommand = [command, ...args.map(shellQuote)].join(' ');
  return { command, args, cwd, env, displayCommand };
}

export function getAugmentedEnv(
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const home = os.homedir();
  const extraPaths =
    process.platform === 'win32'
      ? []
      : [
          path.join(home, '.local', 'bin'),
          path.join(home, '.npm-global', 'bin'),
          path.join(home, '.cargo', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/local/sbin',
          '/usr/sbin',
          '/usr/local/nvidia/bin',
          '/usr/local/neuware/bin',
          '/usr/local/Ascend/driver/tools',
          '/opt/rocm/bin',
          '/opt/hyhal/bin',
          '/opt/dtk/bin',
          '/opt/mxdriver/bin',
          '/opt/maca/bin',
          '/usr/local/musa/bin',
          '/usr/local/biren/bin',
          '/usr/local/enflame/bin',
        ];
  const currentPath = process.env.PATH ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const parts = currentPath.split(sep).filter(Boolean);
  for (const p of extraPaths) {
    if (!parts.includes(p)) parts.push(p);
  }
  return {
    ...process.env,
    PATH: parts.join(sep),
    ...(extraEnv ?? {}),
  };
}

export async function detectCliCommand(
  cliCommand: string,
  versionArgs: string[] = ['--version'],
): Promise<{ installed: boolean; version?: string }> {
  const locator = process.platform === 'win32' ? 'where' : 'which';
  const env = getAugmentedEnv();
  try {
    await execFileAsync(locator, [cliCommand], { timeout: 2000, env });
  } catch {
    return { installed: false };
  }
  try {
    const { stdout } = await execFileAsync(cliCommand, versionArgs, { timeout: 2500, env });
    const firstLine = stdout.trim().split('\n')[0]?.slice(0, 80);
    return { installed: true, version: firstLine || undefined };
  } catch {
    return { installed: true };
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function safeReadText(filePath: string, maxBytes = 8 * 1024 * 1024): Promise<string> {
  const stat = await fs.stat(filePath);
  if (stat.size <= maxBytes) {
    return fs.readFile(filePath, 'utf8');
  }
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const startOffset = Math.max(0, stat.size - maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, startOffset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

export async function safeReadJson<T = unknown>(filePath: string): Promise<T | null> {
  try {
    const text = await safeReadText(filePath);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function parseJsonl<T = Record<string, unknown>>(text: string): T[] {
  const rows: T[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      // Ignore partial/truncated lines when files are actively being written
    }
  }
  return rows;
}

export interface FileEntry {
  filePath: string;
  mtimeMs: number;
  birthtimeMs: number;
  size: number;
}

export async function findRecentFiles(
  rootDir: string,
  matcher: (filePath: string) => boolean,
  options: { maxDepth?: number; limit?: number } = {},
): Promise<FileEntry[]> {
  const maxDepth = options.maxDepth ?? 4;
  const limit = options.limit ?? 50;
  const collected: FileEntry[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        await walk(full, depth + 1);
      } else if (entry.isFile() && matcher(full)) {
        try {
          const st = await fs.stat(full);
          collected.push({
            filePath: full,
            mtimeMs: st.mtimeMs,
            birthtimeMs: st.birthtimeMs || st.ctimeMs,
            size: st.size,
          });
        } catch {
          // ignore disappeared file
        }
      }
    }
  }

  await walk(rootDir, 0);
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return collected.slice(0, limit);
}

export function inferStatusFromActivity(params: {
  pid?: number;
  mtimeMs: number;
  lastLog?: WorkLogEntry;
}): TaskStatus {
  if (params.pid) {
    return 'running';
  }
  const ageMs = Date.now() - params.mtimeMs;
  if (ageMs < 15_000) {
    return 'running';
  }
  if (params.lastLog?.kind === 'error') {
    return 'error';
  }
  if (params.lastLog?.kind === 'user') {
    return ageMs < 120_000 ? 'running' : 'waiting_input';
  }
  if (ageMs < 10 * 60_000) {
    return 'idle';
  }
  return 'completed';
}

export function deriveTitle(firstUserMessage?: string, fallback?: string): string {
  let raw = (firstUserMessage ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return fallback || 'Untitled Agent Task';

  // Clean handoff boilerplate prompts so continued/taken-over tasks immediately get a readable title
  const handoffTaskMatch = raw.match(
    /Take over task\s+"([^"]+)"\s+from\s+[^.]+\.(?:[\s\S]*?Next instruction:\s*(.+))?/i,
  );
  if (handoffTaskMatch) {
    const origTitle = handoffTaskMatch[1].trim();
    const nextInst = handoffTaskMatch[2]?.trim();
    raw = nextInst ? `${origTitle} — ${nextInst}` : origTitle;
  } else if (/^Please read the full task handoff context at /i.test(raw)) {
    const summaryIdx = raw.indexOf('Summary:');
    if (summaryIdx >= 0) {
      raw = raw.slice(summaryIdx + 'Summary:'.length).trim();
    }
  }

  if (raw.length <= 90) return raw;
  return `${raw.slice(0, 87)}...`;
}

export function addTokenUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage | undefined {
  if (!a && !b) return undefined;
  const inputTokens = (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0);
  const outputTokens = (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0);
  const cacheReadTokens = (a?.cacheReadTokens ?? 0) + (b?.cacheReadTokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

export function extractFilePathsFromUnknown(value: unknown): string[] {
  const found = new Set<string>();
  const inspect = (v: unknown, depth: number) => {
    if (depth > 4 || v == null) return;
    if (typeof v === 'string') {
      if (
        (v.startsWith('/') || v.startsWith('./') || v.includes('/')) &&
        v.length < 260 &&
        !v.includes('\n') &&
        /\.[a-zA-Z0-9]{1,8}$/.test(v)
      ) {
        found.add(v);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v.slice(0, 20)) inspect(item, depth + 1);
      return;
    }
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      for (const key of ['file_path', 'path', 'Path', 'TargetFile', 'filePath', 'filename', 'target_file']) {
        if (typeof obj[key] === 'string' && obj[key]) {
          found.add(obj[key] as string);
        }
      }
      for (const val of Object.values(obj).slice(0, 15)) {
        inspect(val, depth + 1);
      }
    }
  };
  inspect(value, 0);
  return Array.from(found);
}

export function getEditorUserDataDirs(homeDir = os.homedir()): {
  vscode: string[];
  cursor: string[];
} {
  if (process.platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    return {
      vscode: [
        path.join(appSupport, 'Code', 'User'),
        path.join(appSupport, 'Code - Insiders', 'User'),
        path.join(appSupport, 'Windsurf', 'User'),
      ],
      cursor: [path.join(appSupport, 'Cursor', 'User')],
    };
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return {
      vscode: [
        path.join(appData, 'Code', 'User'),
        path.join(appData, 'Code - Insiders', 'User'),
      ],
      cursor: [path.join(appData, 'Cursor', 'User')],
    };
  }
  const configDir = path.join(homeDir, '.config');
  return {
    vscode: [
      path.join(configDir, 'Code', 'User'),
      path.join(configDir, 'Code - Insiders', 'User'),
      path.join(configDir, 'Windsurf', 'User'),
    ],
    cursor: [path.join(configDir, 'Cursor', 'User')],
  };
}

export function stripAnsi(text: string): string {
  // Strip CSI/OSC ANSI escape sequences and carriage-return spinner frames
  return text
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\r[^\n]*\r/g, '\r');
}

export function normalizeModelInputs(
  inputs: AgentModelOptionInput[] | undefined,
  defaultProvider?: string,
): ModelInfo[] {
  if (!Array.isArray(inputs)) return [];
  const out: ModelInfo[] = [];
  for (const item of inputs) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      out.push({ id, label: id, provider: defaultProvider });
    } else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
      const id = item.id.trim();
      out.push({
        id,
        label: item.label?.trim() || id,
        provider: item.provider?.trim() || defaultProvider,
        tier: item.tier,
      });
    }
  }
  return out;
}

export function mergeModelCatalogs(...lists: Array<ModelInfo[] | undefined>): ModelInfo[] {
  const map = new Map<string, ModelInfo>();
  for (const list of lists) {
    if (!list) continue;
    for (const m of list) {
      if (!m?.id) continue;
      const existing = map.get(m.id);
      if (!existing) {
        map.set(m.id, { ...m });
      } else {
        // Prefer richer label/provider/tier/family metadata when merging
        map.set(m.id, {
          id: m.id,
          label:
            existing.label && existing.label !== existing.id
              ? existing.label
              : m.label || existing.label,
          provider: existing.provider || m.provider,
          tier: existing.tier || m.tier,
          familyId: existing.familyId || m.familyId,
          familyLabel: existing.familyLabel || m.familyLabel,
          effort: existing.effort || m.effort,
          supportedEfforts: existing.supportedEfforts ?? m.supportedEfforts,
          supportedVariants: existing.supportedVariants ?? m.supportedVariants,
        });
      }
    }
  }
  return Array.from(map.values());
}

export function extractEffortVariant(
  id: string,
  label: string,
): { familyId: string; familyLabel: string; effort?: string } {
  const idMatch = id.match(/^(.+?)-(none|low|medium|high|xhigh|max)$/i);
  if (!idMatch) {
    return { familyId: id, familyLabel: label };
  }
  const effort = idMatch[2].toLowerCase();
  const familyId = idMatch[1];
  const familyLabel = label
    .replace(/\s*\((None|Low|Medium|High|XHigh|Max)\)\s*$/i, '')
    .trim();
  return {
    familyId,
    familyLabel: familyLabel || familyId,
    effort,
  };
}

export function resolveModelIdFromCatalog(
  rawModel: string | undefined,
  catalog: ModelInfo[],
): string | undefined {
  if (!rawModel?.trim()) return undefined;
  const trimmed = rawModel.trim();
  const exact = catalog.find((m) => m.id === trimmed);
  if (exact) return exact.id;
  const byLabel = catalog.find(
    (m) => m.label.toLowerCase() === trimmed.toLowerCase(),
  );
  if (byLabel) return byLabel.id;
  return trimmed;
}

export async function writeJsonKey(
  filePath: string,
  keyPath: string[],
  value: unknown,
): Promise<void> {
  let obj: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
  }

  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const k = keyPath[i];
    if (!cursor[k] || typeof cursor[k] !== 'object' || Array.isArray(cursor[k])) {
      cursor[k] = {};
    }
    cursor = cursor[k] as Record<string, unknown>;
  }
  cursor[keyPath[keyPath.length - 1]] = value;
  await fs.writeFile(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

export async function readTomlScalar(filePath: string, key: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm');
    return raw.match(re)?.[1];
  } catch {
    return undefined;
  }
}

export async function writeTomlScalar(
  filePath: string,
  key: string,
  value: string,
): Promise<void> {
  let raw = '';
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
  }
  const escaped = value.replace(/"/g, '\\"');
  const re = new RegExp(`^(\\s*${key}\\s*=\\s*)["'][^"']*["']`, 'm');
  if (re.test(raw)) {
    raw = raw.replace(re, `$1"${escaped}"`);
  } else {
    const prefix = `${key} = "${escaped}"\n`;
    raw = raw ? `${prefix}${raw}` : prefix;
  }
  await fs.writeFile(filePath, raw, 'utf8');
}

export async function readYamlScalar(filePath: string, key: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const re = new RegExp(`^\\s*${key}\\s*:\\s*["']?([^"'\\n#]+)["']?`, 'm');
    return raw.match(re)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

export async function writeYamlScalar(
  filePath: string,
  key: string,
  value: string,
): Promise<void> {
  let raw = '';
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
  }
  const re = new RegExp(`^(\\s*${key}\\s*:\\s*).*$`, 'm');
  if (re.test(raw)) {
    raw = raw.replace(re, `$1${value}`);
  } else {
    raw = raw ? `${raw.trimEnd()}\n${key}: ${value}\n` : `${key}: ${value}\n`;
  }
  await fs.writeFile(filePath, raw, 'utf8');
}

/**
 * Strips internal CLI/IDE XML wrapper tags and injected metadata blocks
 * (e.g. `<USER_REQUEST>`, `<ADDITIONAL_METADATA>`, `<CONTEXT_SUMMARY>`, `<system-reminder>`,
 * `<environment_context>`, `<ide_opened_file>`) from user prompts so transcripts display cleanly.
 */
export function cleanUserPromptContent(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n/g, '\n');

  const userReqMatches = Array.from(
    text.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi),
  )
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (userReqMatches.length > 0) {
    text = userReqMatches.join('\n\n');
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, '')
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
      .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
      .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
      .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, '')
      .replace(/<\/?USER_REQUEST>/gi, '');
  }

  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
