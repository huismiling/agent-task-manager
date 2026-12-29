import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { shellQuote } from './adapters/base.js';

export interface SshConfigHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  remoteCommand?: string;
  requestTty?: string;
  sourceFile?: string;
}

export interface ContainerExecSpec {
  runtime: 'docker' | 'podman' | 'nerdctl' | 'kubectl';
  extraArgs: string[];
  container: string;
  shell: string;
}

interface RawHostBlock {
  patterns: string[];
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  remoteCommand?: string;
  requestTty?: string;
  sourceFile?: string;
}

/**
 * Parses OpenSSH client config text (`~/.ssh/config`) into concrete host aliases,
 * skipping wildcard-only patterns (e.g. `*`, `*.corp`) and applying `Host *` defaults.
 */
export function parseSshConfigText(
  text: string,
  sourceFile?: string,
): { entries: SshConfigHostEntry[]; includes: string[] } {
  const blocks: RawHostBlock[] = [];
  const includes: string[] = [];
  let current: RawHostBlock | null = null;
  let inMatchBlock = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = stripInlineComment(rawLine).trim();
    if (!trimmed) continue;

    // OpenSSH supports both `Key Value` and `Key=Value`
    const match = trimmed.match(/^([A-Za-z0-9]+)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) continue;

    const key = match[1].toLowerCase();
    const value = match[2].trim();

    if (key === 'include') {
      for (const token of splitTokens(value)) {
        if (token) includes.push(token);
      }
      continue;
    }

    if (key === 'match') {
      inMatchBlock = true;
      current = null;
      continue;
    }

    if (key === 'host') {
      inMatchBlock = false;
      current = {
        patterns: splitTokens(value),
        sourceFile,
      };
      blocks.push(current);
      continue;
    }

    if (inMatchBlock || !current) continue;

    const unquoted = unquote(value);
    switch (key) {
      case 'hostname':
        if (!current.hostName) current.hostName = unquoted;
        break;
      case 'user':
        if (!current.user) current.user = unquoted;
        break;
      case 'port': {
        const p = Number.parseInt(unquoted, 10);
        if (!current.port && Number.isFinite(p) && p > 0 && p <= 65535) {
          current.port = p;
        }
        break;
      }
      case 'identityfile':
        if (!current.identityFile) current.identityFile = unquoted;
        break;
      case 'proxyjump':
        if (!current.proxyJump) current.proxyJump = unquoted;
        break;
      case 'remotecommand':
        if (!current.remoteCommand && unquoted.toLowerCase() !== 'none') {
          current.remoteCommand = unquoted;
        }
        break;
      case 'requesttty':
        if (!current.requestTty) current.requestTty = unquoted;
        break;
    }
  }

  // Gather global defaults from `Host *` blocks
  const globalDefaults: Partial<RawHostBlock> = {};
  for (const block of blocks) {
    if (block.patterns.includes('*')) {
      if (!globalDefaults.user && block.user) globalDefaults.user = block.user;
      if (!globalDefaults.port && block.port) globalDefaults.port = block.port;
      if (!globalDefaults.identityFile && block.identityFile) {
        globalDefaults.identityFile = block.identityFile;
      }
      if (!globalDefaults.proxyJump && block.proxyJump) {
        globalDefaults.proxyJump = block.proxyJump;
      }
      if (!globalDefaults.remoteCommand && block.remoteCommand) {
        globalDefaults.remoteCommand = block.remoteCommand;
      }
      if (!globalDefaults.requestTty && block.requestTty) {
        globalDefaults.requestTty = block.requestTty;
      }
    }
  }

  const byAlias = new Map<string, SshConfigHostEntry>();
  for (const block of blocks) {
    for (const pattern of block.patterns) {
      if (!isConcreteAlias(pattern)) continue;
      const existing = byAlias.get(pattern);
      if (existing) {
        if (!existing.hostName && block.hostName) existing.hostName = block.hostName;
        if (!existing.user && block.user) existing.user = block.user;
        if (!existing.port && block.port) existing.port = block.port;
        if (!existing.identityFile && block.identityFile) {
          existing.identityFile = block.identityFile;
        }
        if (!existing.proxyJump && block.proxyJump) existing.proxyJump = block.proxyJump;
        if (!existing.remoteCommand && block.remoteCommand) {
          existing.remoteCommand = block.remoteCommand;
        }
        if (!existing.requestTty && block.requestTty) existing.requestTty = block.requestTty;
      } else {
        byAlias.set(pattern, {
          alias: pattern,
          hostName: block.hostName,
          user: block.user,
          port: block.port,
          identityFile: block.identityFile,
          proxyJump: block.proxyJump,
          remoteCommand: block.remoteCommand,
          requestTty: block.requestTty,
          sourceFile: block.sourceFile,
        });
      }
    }
  }

  const entries = Array.from(byAlias.values()).map((entry) => ({
    ...entry,
    user: entry.user ?? globalDefaults.user,
    port: entry.port ?? globalDefaults.port,
    identityFile: entry.identityFile ?? globalDefaults.identityFile,
    proxyJump: entry.proxyJump ?? globalDefaults.proxyJump,
    remoteCommand: entry.remoteCommand ?? globalDefaults.remoteCommand,
    requestTty: entry.requestTty ?? globalDefaults.requestTty,
  }));

  return { entries, includes };
}

/**
 * Reads `~/.ssh/config` (and recursively resolves any `Include` files)
 * to return all concrete SSH host entries available on this machine.
 */
export async function readLocalSshConfigHosts(
  configPath?: string,
  homeDir = os.homedir(),
): Promise<SshConfigHostEntry[]> {
  const sshDir = path.join(homeDir, '.ssh');
  const rootPath = configPath ?? path.join(sshDir, 'config');
  const visited = new Set<string>();
  const merged = new Map<string, SshConfigHostEntry>();

  async function processFile(filePath: string, depth: number): Promise<void> {
    if (depth > 4) return;
    const resolved = path.resolve(filePath);
    if (visited.has(resolved)) return;
    visited.add(resolved);

    let text: string;
    try {
      text = await fs.readFile(resolved, 'utf8');
    } catch {
      return;
    }

    const { entries, includes } = parseSshConfigText(text, resolved);
    for (const entry of entries) {
      if (!merged.has(entry.alias)) {
        merged.set(entry.alias, entry);
      }
    }

    for (const inc of includes) {
      const incTargets = await resolveIncludePattern(inc, sshDir, homeDir);
      for (const target of incTargets) {
        await processFile(target, depth + 1);
      }
    }
  }

  await processFile(rootPath, 0);
  return Array.from(merged.values());
}

/**
 * Synchronous lookup of a single host alias from `~/.ssh/config` (and its `Include` files).
 */
export function lookupLocalSshConfigHostSync(
  alias: string,
  configPath?: string,
  homeDir = os.homedir(),
): SshConfigHostEntry | undefined {
  const sshDir = path.join(homeDir, '.ssh');
  const rootPath = configPath ?? path.join(sshDir, 'config');
  const visited = new Set<string>();

  function processFileSync(filePath: string, depth: number): SshConfigHostEntry | undefined {
    if (depth > 4) return undefined;
    const resolved = path.resolve(filePath);
    if (visited.has(resolved)) return undefined;
    visited.add(resolved);

    let text: string;
    try {
      text = fsSync.readFileSync(resolved, 'utf8');
    } catch {
      return undefined;
    }

    const { entries, includes } = parseSshConfigText(text, resolved);
    const hit = entries.find((e) => e.alias === alias);
    if (hit) return hit;

    for (const inc of includes) {
      const targets = resolveIncludePatternSync(inc, sshDir, homeDir);
      for (const target of targets) {
        const sub = processFileSync(target, depth + 1);
        if (sub) return sub;
      }
    }
    return undefined;
  }

  return processFileSync(rootPath, 0);
}

function resolveIncludePatternSync(
  pattern: string,
  sshDir: string,
  homeDir: string,
): string[] {
  let expanded = pattern;
  if (expanded === '~') expanded = homeDir;
  else if (expanded.startsWith('~/')) expanded = path.join(homeDir, expanded.slice(2));
  else if (!path.isAbsolute(expanded)) expanded = path.join(sshDir, expanded);

  if (!expanded.includes('*') && !expanded.includes('?')) {
    return [expanded];
  }

  const dir = path.dirname(expanded);
  const filePattern = path.basename(expanded);
  const regex = new RegExp(
    `^${filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
  );
  try {
    const dirents = fsSync.readdirSync(dir, { withFileTypes: true });
    return dirents
      .filter((d) => d.isFile() && regex.test(d.name))
      .map((d) => path.join(dir, d.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Parses a `RemoteCommand` like `docker exec -it zx_ub2404 bash` or `podman exec -u dev -it ctr zsh`
 * into a structured container exec specification so commands can run inside the target container
 * without triggering OpenSSH's "Cannot execute command-line and remote command." error.
 */
export function parseContainerExecCommand(remoteCommand?: string): ContainerExecSpec | null {
  if (!remoteCommand?.trim()) return null;
  const tokens = splitTokens(remoteCommand.trim());
  if (tokens.length < 3) return null;

  const runtimeRaw = path.basename(tokens[0]).toLowerCase();
  if (
    runtimeRaw !== 'docker' &&
    runtimeRaw !== 'podman' &&
    runtimeRaw !== 'nerdctl' &&
    runtimeRaw !== 'kubectl'
  ) {
    return null;
  }
  if (tokens[1] !== 'exec') return null;

  const valueFlags = new Set([
    '-u', '--user',
    '-w', '--workdir',
    '-e', '--env',
    '--env-file',
    '--detach-keys',
    '-n', '--namespace',
    '-c', '--container',
    '--context',
    '--kubeconfig',
  ]);
  const skipBoolFlags = new Set([
    '-i', '-t', '-it', '-ti', '-d',
    '--interactive', '--tty', '--detach',
  ]);

  const extraArgs: string[] = [];
  let container: string | undefined;
  let shell = 'bash';

  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!container) {
      if (tok === '--') continue;
      if (skipBoolFlags.has(tok)) continue;
      if (tok.startsWith('-') && !tok.startsWith('--') && /^[itd]+$/.test(tok.slice(1))) {
        continue;
      }
      if (valueFlags.has(tok) && i + 1 < tokens.length) {
        extraArgs.push(tok, tokens[++i]);
        continue;
      }
      if (tok.startsWith('--') && tok.includes('=')) {
        const flagName = tok.slice(0, tok.indexOf('='));
        if (valueFlags.has(flagName)) {
          extraArgs.push(tok);
          continue;
        }
      }
      if (tok.startsWith('-')) {
        extraArgs.push(tok);
        continue;
      }
      container = tok;
    } else {
      if (tok === '--') continue;
      const base = path.basename(tok);
      if (['bash', 'sh', 'zsh', 'ash', 'dash', 'fish'].includes(base)) {
        shell = tok;
      }
      break;
    }
  }

  if (!container) return null;
  return {
    runtime: runtimeRaw,
    extraArgs,
    container,
    shell,
  };
}

export function wrapCommandForContainerExec(
  spec: ContainerExecSpec,
  command: string,
  interactive: boolean,
): string {
  const modeFlag = interactive ? '-it' : '-i';
  const quotedExtras = spec.extraArgs.map((a) => shellQuote(a));
  const execShell = interactive ? spec.shell : spec.shell === 'fish' ? 'sh' : spec.shell;
  if (spec.runtime === 'kubectl') {
    return [
      'kubectl',
      'exec',
      modeFlag,
      ...quotedExtras,
      shellQuote(spec.container),
      '--',
      shellQuote(execShell),
      '-lc',
      shellQuote(command),
    ].join(' ');
  }
  return [
    spec.runtime,
    'exec',
    modeFlag,
    ...quotedExtras,
    shellQuote(spec.container),
    shellQuote(execShell),
    '-lc',
    shellQuote(command),
  ].join(' ');
}

async function resolveIncludePattern(
  pattern: string,
  sshDir: string,
  homeDir: string,
): Promise<string[]> {
  let expanded = pattern;
  if (expanded === '~') expanded = homeDir;
  else if (expanded.startsWith('~/')) expanded = path.join(homeDir, expanded.slice(2));
  else if (!path.isAbsolute(expanded)) expanded = path.join(sshDir, expanded);

  if (!expanded.includes('*') && !expanded.includes('?')) {
    return [expanded];
  }

  // Simple single-level wildcard expansion (e.g. ~/.ssh/config.d/* or ~/.ssh/conf.d/*.conf)
  const dir = path.dirname(expanded);
  const filePattern = path.basename(expanded);
  const regex = new RegExp(
    `^${filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
  );
  try {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    return dirents
      .filter((d) => d.isFile() && regex.test(d.name))
      .map((d) => path.join(dir, d.name))
      .sort();
  } catch {
    return [];
  }
}

function isConcreteAlias(pattern: string): boolean {
  if (!pattern) return false;
  if (pattern.startsWith('!')) return false;
  if (pattern.includes('*') || pattern.includes('?')) return false;
  return true;
}

function stripInlineComment(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === '#' && !inQuotes) return line.slice(0, i);
  }
  return line;
}

function splitTokens(value: string): string[] {
  const matches = value.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  return matches.map(unquote).filter(Boolean);
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1);
  }
  return t;
}
