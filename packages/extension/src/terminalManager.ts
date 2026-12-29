import { execFile, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import {
  getAugmentedEnv,
  shellQuote,
  type AgentTask,
  type CommandSpec,
} from '@agent-hub/core';

const execFileAsync = promisify(execFile);
const PERSISTED_TERMINALS_KEY = 'agentTaskManager.persistedTerminals';

export type PersistentTerminalMode = 'auto' | 'tmux' | 'screen' | 'none';
type ActiveMuxBackend = 'tmux' | 'screen' | 'none';

export interface PersistedTerminalSession {
  key: string;
  sessionName: string;
  title: string;
  cwd?: string;
  adapterId?: string;
  taskId?: string;
  backend: 'tmux' | 'screen';
  startedAt: string;
}

const SCREENRC_CONTENT = `autodetach on
startup_message off
defscrollback 20000
termcapinfo xterm* ti@:te@
altscreen off
defutf8 on
`;

export class AgentTerminalManager {
  private readonly terminals = new Map<string, vscode.Terminal>();
  private readonly context?: vscode.ExtensionContext;
  private cachedBackend?: ActiveMuxBackend;

  constructor(context?: vscode.ExtensionContext) {
    this.context = context;
  }

  /**
   * Launches an interactive command inside a reload-proof persistent session
   * (`tmux` or macOS/Linux built-in `screen`) so VS Code "Reload Window"
   * detaches instead of sending SIGHUP to running agent tasks.
   */
  runCommandInTerminal(
    key: string,
    title: string,
    spec: CommandSpec,
    meta?: { adapterId?: string; taskId?: string },
  ): void {
    void this.launchOrAttach(key, title, spec, meta);
  }

  async findLiveSessionForTask(
    task: Pick<AgentTask, 'id' | 'adapterId' | 'cwd' | 'createdAt'>,
  ): Promise<PersistedTerminalSession | null> {
    const stored = this.getPersistedSessions();
    if (stored.length === 0) return null;

    const [liveTmux, liveScreen] = await Promise.all([
      listLiveTmuxSessions(),
      listLiveScreenSessions(),
    ]);
    const isAlive = (s: PersistedTerminalSession) =>
      s.backend === 'tmux' ? liveTmux.has(s.sessionName) : liveScreen.has(s.sessionName);

    // 1. Exact taskId or key match
    const exact = stored.find(
      (s) => (s.taskId === task.id || s.key === task.id) && isAlive(s),
    );
    if (exact) return exact;

    // 2. Match a newly started local persistent terminal by adapterId + cwd + recent start time
    const taskCreatedMs = Date.parse(task.createdAt || '');
    const candidates = stored
      .filter((s) => {
        if (!isAlive(s)) return false;
        if (s.adapterId && s.adapterId !== task.adapterId) return false;
        if (s.cwd && task.cwd && path.resolve(s.cwd) !== path.resolve(task.cwd)) return false;
        const startMs = Date.parse(s.startedAt || '');
        if (!Number.isNaN(taskCreatedMs) && !Number.isNaN(startMs)) {
          return Math.abs(taskCreatedMs - startMs) <= 60_000;
        }
        return false;
      })
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    return candidates[0] ?? null;
  }

  async sendInputToLiveSession(
    session: PersistedTerminalSession,
    text: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const env = getAugmentedEnv();
    if (session.backend === 'tmux') {
      const check = spawnSync('tmux', ['has-session', '-t', session.sessionName], { env });
      if (check.status !== 0) {
        return { ok: false, error: 'Persistent tmux session is no longer running.' };
      }
      const bufName = `aghub_in_${Date.now()}`;
      const load = spawnSync('tmux', ['load-buffer', '-b', bufName, '-'], {
        input: Buffer.from(text, 'utf8'),
        env,
      });
      if (load.status !== 0) {
        return { ok: false, error: `tmux load-buffer failed: ${String(load.stderr || '')}` };
      }
      const paste = spawnSync(
        'tmux',
        ['paste-buffer', '-p', '-d', '-b', bufName, '-t', session.sessionName],
        { env },
      );
      if (paste.status !== 0) {
        return { ok: false, error: `tmux paste-buffer failed: ${String(paste.stderr || '')}` };
      }
      await new Promise((r) => setTimeout(r, 150));
      await execFileAsync('tmux', ['send-keys', '-t', session.sessionName, 'Enter'], {
        timeout: 3000,
        env,
      });
      return { ok: true };
    }

    // screen backend
    const liveScreen = await listLiveScreenSessions();
    if (!liveScreen.has(session.sessionName)) {
      return { ok: false, error: 'Persistent screen session is no longer running.' };
    }
    const tmpFile = path.join(os.tmpdir(), `aghub_in_${Date.now()}.txt`);
    await fs.writeFile(tmpFile, text, { mode: 0o600 });
    try {
      await execFileAsync('screen', ['-S', session.sessionName, '-X', 'readbuf', tmpFile], {
        timeout: 3000,
        env,
      });
      await execFileAsync('screen', ['-S', session.sessionName, '-X', 'paste', '.'], {
        timeout: 3000,
        env,
      });
      await new Promise((r) => setTimeout(r, 150));
      await execFileAsync('screen', ['-S', session.sessionName, '-X', 'stuff', '\r'], {
        timeout: 3000,
        env,
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  }

  async restoreSurvivingTerminals(): Promise<number> {
    if (!this.context) return 0;
    const cfg = vscode.workspace.getConfiguration('agentTaskManager');
    if (cfg.get<boolean>('autoReattachTerminalsOnReload', true) === false) {
      return 0;
    }

    const stored = this.getPersistedSessions();
    if (stored.length === 0) return 0;

    const [liveTmux, liveScreen] = await Promise.all([
      listLiveTmuxSessions(),
      listLiveScreenSessions(),
    ]);

    const alive: PersistedTerminalSession[] = [];
    let restoredCount = 0;

    for (const sess of stored) {
      const isAlive =
        sess.backend === 'tmux'
          ? liveTmux.has(sess.sessionName)
          : liveScreen.has(sess.sessionName);
      if (!isAlive) continue;
      alive.push(sess);

      // Avoid duplicating if a VS Code terminal with the same name is already open
      const termName = formatTerminalName(sess.title);
      const alreadyOpen = vscode.window.terminals.find((t) => t.name === termName);
      if (alreadyOpen) {
        this.trackTerminal(sess.key, alreadyOpen);
        continue;
      }

      const attachCmd = await this.buildAttachCommand(sess.backend, sess.sessionName);
      const terminal = vscode.window.createTerminal({
        name: termName,
        cwd: sess.cwd,
      });
      this.trackTerminal(sess.key, terminal);
      terminal.sendText(attachCmd, true);
      restoredCount++;
    }

    if (alive.length !== stored.length) {
      await this.savePersistedSessions(alive);
    }

    return restoredCount;
  }

  async stopPersistentSession(key: string): Promise<boolean> {
    const stored = this.getPersistedSessions();
    const target = stored.find((s) => s.key === key);
    if (!target) return false;

    let killed = false;
    try {
      if (target.backend === 'tmux') {
        await execFileAsync('tmux', ['kill-session', '-t', target.sessionName], {
          timeout: 3000,
          env: getAugmentedEnv(),
        });
        killed = true;
      } else {
        await execFileAsync('screen', ['-S', target.sessionName, '-X', 'quit'], {
          timeout: 3000,
          env: getAugmentedEnv(),
        });
        killed = true;
      }
    } catch {
      // session may have already exited
    }

    await this.savePersistedSessions(stored.filter((s) => s.key !== key));
    return killed;
  }

  private async launchOrAttach(
    key: string,
    title: string,
    spec: CommandSpec,
    meta?: { adapterId?: string; taskId?: string },
  ): Promise<vscode.Terminal> {
    const existing = this.terminals.get(key);
    if (existing && existing.exitStatus === undefined) {
      existing.show(false);
      return existing;
    }

    const backend = await this.resolveBackend();
    const termName = formatTerminalName(title);

    if (backend === 'none' || process.platform === 'win32') {
      const terminal = vscode.window.createTerminal({
        name: termName,
        cwd: spec.cwd,
        env: spec.env,
      });
      this.trackTerminal(key, terminal);
      terminal.show(false);
      terminal.sendText(spec.displayCommand, true);
      return terminal;
    }

    const sessionName = makeMuxSessionName(key);
    const liveSet =
      backend === 'tmux' ? await listLiveTmuxSessions() : await listLiveScreenSessions();

    let commandLine: string;
    if (liveSet.has(sessionName)) {
      // Re-attach to already-running detached session instead of starting a duplicate!
      commandLine = await this.buildAttachCommand(backend, sessionName);
    } else {
      const scriptPath = await writeLaunchScript(sessionName, spec);
      const userShell = resolveDefaultShell();
      if (backend === 'tmux') {
        // Start detached-capable tmux session without altering look & feel
        commandLine = [
          'tmux',
          'new-session',
          '-A',
          '-s',
          shellQuote(sessionName),
          shellQuote(userShell),
          '-l',
          shellQuote(scriptPath),
        ].join(' ');
      } else {
        const screenRc = await ensureScreenRc();
        commandLine = [
          'screen',
          '-c',
          shellQuote(screenRc),
          '-S',
          shellQuote(sessionName),
          shellQuote(userShell),
          '-l',
          shellQuote(scriptPath),
        ].join(' ');
      }

      await this.recordPersistedSession({
        key,
        sessionName,
        title,
        cwd: spec.cwd,
        adapterId: meta?.adapterId,
        taskId: meta?.taskId,
        backend,
        startedAt: new Date().toISOString(),
      });
    }

    const terminal = vscode.window.createTerminal({
      name: termName,
      cwd: spec.cwd,
      env: spec.env,
    });
    this.trackTerminal(key, terminal);
    terminal.show(false);
    terminal.sendText(commandLine, true);
    return terminal;
  }

  private async buildAttachCommand(
    backend: 'tmux' | 'screen',
    sessionName: string,
  ): Promise<string> {
    if (backend === 'tmux') {
      return `tmux attach-session -t ${shellQuote(sessionName)}`;
    }
    const screenRc = await ensureScreenRc();
    return `screen -c ${shellQuote(screenRc)} -d -r ${shellQuote(sessionName)}`;
  }

  private async resolveBackend(): Promise<ActiveMuxBackend> {
    const mode = vscode.workspace
      .getConfiguration('agentTaskManager')
      .get<PersistentTerminalMode>('persistentTerminalMode', 'auto');
    if (mode === 'none' || process.platform === 'win32') return 'none';
    if (mode === 'tmux') return (await hasBin('tmux')) ? 'tmux' : 'none';
    if (mode === 'screen') return (await hasBin('screen')) ? 'screen' : 'none';

    if (this.cachedBackend) return this.cachedBackend;
    if (await hasBin('tmux')) {
      this.cachedBackend = 'tmux';
    } else if (await hasBin('screen')) {
      this.cachedBackend = 'screen';
    } else {
      this.cachedBackend = 'none';
    }
    return this.cachedBackend;
  }

  private trackTerminal(key: string, terminal: vscode.Terminal): void {
    this.terminals.set(key, terminal);
    const sub = vscode.window.onDidCloseTerminal((closed) => {
      if (closed === terminal) {
        this.terminals.delete(key);
        sub.dispose();
      }
    });
  }

  private getPersistedSessions(): PersistedTerminalSession[] {
    if (!this.context) return [];
    return this.context.globalState.get<PersistedTerminalSession[]>(
      PERSISTED_TERMINALS_KEY,
      [],
    );
  }

  private async savePersistedSessions(list: PersistedTerminalSession[]): Promise<void> {
    if (!this.context) return;
    await this.context.globalState.update(PERSISTED_TERMINALS_KEY, list);
  }

  private async recordPersistedSession(entry: PersistedTerminalSession): Promise<void> {
    const list = this.getPersistedSessions().filter(
      (s) => s.key !== entry.key && s.sessionName !== entry.sessionName,
    );
    list.push(entry);
    await this.savePersistedSessions(list.slice(-30));
  }

  /**
   * Do NOT dispose terminals here — let tmux/screen detach cleanly on VS Code reload
   * so running interactive agent tasks stay alive and auto-reattach!
   */
  dispose(): void {
    this.terminals.clear();
  }
}

function formatTerminalName(title: string): string {
  return `Agent: ${title}`.slice(0, 48);
}

function makeMuxSessionName(key: string): string {
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
  return `aghub_${hash}`;
}

async function ensureScreenRc(): Promise<string> {
  const dir = path.join(os.homedir(), '.agent-task-manager');
  await fs.mkdir(dir, { recursive: true });
  const rcPath = path.join(dir, 'screenrc');
  await fs.writeFile(rcPath, SCREENRC_CONTENT, 'utf8');
  return rcPath;
}

function resolveDefaultShell(): string {
  const candidates = [process.env.SHELL, '/bin/bash', '/bin/zsh', '/bin/sh'];
  for (const c of candidates) {
    if (c && fsSync.existsSync(c)) return c;
  }
  return '/bin/sh';
}

async function writeLaunchScript(sessionName: string, spec: CommandSpec): Promise<string> {
  const dir = path.join(os.homedir(), '.agent-task-manager', 'runs');
  await fs.mkdir(dir, { recursive: true });
  const scriptPath = path.join(dir, `term-${sessionName}.sh`);
  const lines: string[] = [
    '#!/bin/sh',
    'export PATH="$HOME/.local/bin:$HOME/bin:$HOME/.npm-global/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"',
  ];
  if (spec.cwd) {
    lines.push(`cd ${shellQuote(spec.cwd)} || exit 1`);
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        lines.push(`export ${k}=${shellQuote(v)}`);
      }
    }
  }
  lines.push(`exec ${spec.displayCommand}`);
  await fs.writeFile(scriptPath, `${lines.join('\n')}\n`, { mode: 0o700 });
  return scriptPath;
}

async function hasBin(bin: string): Promise<boolean> {
  try {
    await execFileAsync('which', [bin], { timeout: 2000, env: getAugmentedEnv() });
    return true;
  } catch {
    return false;
  }
}

async function listLiveTmuxSessions(): Promise<Set<string>> {
  const set = new Set<string>();
  try {
    const { stdout } = await execFileAsync('tmux', ['list-sessions', '-F', '#{session_name}'], {
      timeout: 2000,
      env: getAugmentedEnv(),
    });
    for (const line of stdout.split('\n')) {
      const name = line.trim();
      if (name.startsWith('aghub_')) set.add(name);
    }
  } catch {
    // tmux not installed or no server running
  }
  return set;
}

async function listLiveScreenSessions(): Promise<Set<string>> {
  const set = new Set<string>();
  try {
    const { stdout } = await execFileAsync('screen', ['-ls'], {
      timeout: 2000,
      env: getAugmentedEnv(),
    });
    parseScreenSessionsInto(stdout, set);
  } catch (err) {
    // macOS/Linux `screen -ls` often exits with code 1 even when listing valid sessions!
    const stdout = (err as { stdout?: string })?.stdout;
    if (typeof stdout === 'string') {
      parseScreenSessionsInto(stdout, set);
    }
  }
  return set;
}

function parseScreenSessionsInto(stdout: string, target: Set<string>): void {
  for (const line of stdout.split('\n')) {
    const match = line.match(/\d+\.(aghub_[a-z0-9]+)/i);
    if (match) target.add(match[1]);
  }
}
