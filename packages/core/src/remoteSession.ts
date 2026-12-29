import * as crypto from 'node:crypto';
import { buildCommandSpec, shellQuote } from './adapters/base.js';
import type { CommandSpec, RemoteBackgroundSession } from './types.js';

export type RemoteMuxKind = 'tmux' | 'screen' | 'pty';

export interface RemoteLaunchParams {
  runId?: string;
  adapterId: string;
  model?: string;
  cwd: string;
  prompt: string;
  displayCommand: string;
  linkedSessionId?: string;
}

export interface RemoteLaunchResult {
  ok: boolean;
  runId?: string;
  mux?: RemoteMuxKind;
  sessionName?: string;
  pid?: number;
  cwd?: string;
  logPath?: string;
  inboxPath?: string;
  error?: string;
}

export interface RemoteSendInputResult {
  ok: boolean;
  alive?: boolean;
  error?: string;
}

export interface RemoteCaptureResult {
  alive: boolean;
  output: string;
  updatedAtMs?: number;
}

export function generateRemoteRunId(adapterId: string): string {
  const shortAdapter = adapterId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase() || 'ag';
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `agm_${shortAdapter}_${ts}_${rand}`;
}

export function stripAnsiCodes(raw: string): string {
  return raw
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

/**
 * Pure-Python 3 detached PTY daemon script written lazily to ~/.agent-task-manager/remote-runs/_pty_runner.py
 * when a remote SSH host has neither `tmux` nor `screen`.
 * It spawns the agent inside a real PTY, streams output to log_path, and watches inbox_path
 * for NDJSON `{"text": "..."}` messages to inject into the live PTY.
 */
const REMOTE_PTY_DAEMON_PY = `
import fcntl, json, os, pty, select, signal, struct, sys, termios, time

run_id, cwd, script_path, log_path, inbox_path = sys.argv[1:6]
os.chdir(cwd)
pid, master_fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-l", script_path])

try:
    winsize = struct.pack("HHHH", 48, 160, 0, 0)
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)
except Exception:
    pass

open(inbox_path, "a", encoding="utf-8").close()
inbox_offset = os.path.getsize(inbox_path)
log_fp = open(log_path, "ab", buffering=0)

def handle_term(signum, frame):
    try:
        os.kill(pid, signal.SIGTERM)
    except Exception:
        pass
    sys.exit(0)

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGHUP, signal.SIG_IGN)

while True:
    try:
        r, _, _ = select.select([master_fd], [], [], 0.2)
    except Exception:
        break
    if master_fd in r:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            log_fp.write(data)
        except OSError:
            break
    try:
        size = os.path.getsize(inbox_path)
        if size > inbox_offset:
            with open(inbox_path, "rb") as f:
                f.seek(inbox_offset)
                chunk = f.read(size - inbox_offset)
                inbox_offset = size
            for line in chunk.decode("utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line).get("text", "")
                except Exception:
                    msg = line
                if msg:
                    os.write(master_fd, msg.encode("utf-8"))
                    time.sleep(0.12)
                    os.write(master_fd, b"\\r")
    except Exception:
        pass
    try:
        done_pid, _ = os.waitpid(pid, os.WNOHANG)
        if done_pid == pid:
            break
    except ChildProcessError:
        break

log_fp.close()
try:
    os.close(master_fd)
except Exception:
    pass
`.trim();

/**
 * Builds a self-contained Node.js script to launch a disconnect-proof background agent session
 * on a remote SSH host using tmux (preferred), screen, or Python 3 PTY fallback.
 */
export function buildRemoteLaunchNodeScript(params: RemoteLaunchParams): string {
  const runId = params.runId || generateRemoteRunId(params.adapterId);
  const payloadB64 = Buffer.from(
    JSON.stringify({
      runId,
      adapterId: params.adapterId,
      model: params.model,
      cwd: params.cwd || '~',
      prompt: params.prompt || '',
      displayCommand: params.displayCommand,
      linkedSessionId: params.linkedSessionId,
      ptyDaemonPy: REMOTE_PTY_DAEMON_PY,
    }),
    'utf8',
  ).toString('base64');

  return `
(() => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync, spawn } = require('child_process');

  const cfg = JSON.parse(Buffer.from('${payloadB64}', 'base64').toString('utf8'));
  const home = os.homedir();
  const runsDir = path.join(home, '.agent-task-manager', 'remote-runs');
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });

  function expandHome(p) {
    if (!p || p === '~') return home;
    if (p.startsWith('~/')) return path.join(home, p.slice(2));
    return p;
  }

  let resolvedCwd = expandHome(cfg.cwd);
  try {
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      resolvedCwd = home;
    }
  } catch {
    resolvedCwd = home;
  }

  const runId = cfg.runId;
  const scriptPath = path.join(runsDir, runId + '.sh');
  const logPath = path.join(runsDir, runId + '.log');
  const inboxPath = path.join(runsDir, runId + '.inbox');
  const metaPath = path.join(runsDir, runId + '.json');

  function shQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\\\''") + "'";
  }

  const launcher = [
    '#!/usr/bin/env bash',
    'export PATH="$HOME/.local/bin:$HOME/bin:$HOME/.npm-global/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"',
    '[ -f "$HOME/.profile" ] && . "$HOME/.profile" >/dev/null 2>&1 || true',
    '[ -f "$HOME/.bash_profile" ] && . "$HOME/.bash_profile" >/dev/null 2>&1 || true',
    'cd ' + shQuote(resolvedCwd) + ' || exit 1',
    'exec ' + cfg.displayCommand,
    '',
  ].join('\\n');

  fs.writeFileSync(scriptPath, launcher, { mode: 0o700 });
  fs.writeFileSync(logPath, '', { mode: 0o600 });

  function hasBin(bin) {
    try {
      execFileSync('sh', ['-c', 'command -v ' + bin + ' >/dev/null 2>&1']);
      return true;
    } catch {
      return false;
    }
  }

  let mux = null;
  let pid = undefined;

  if (hasBin('tmux')) {
    mux = 'tmux';
    execFileSync('tmux', [
      'new-session', '-d',
      '-s', runId,
      '-x', '160',
      '-y', '48',
      '-c', resolvedCwd,
      'bash ' + shQuote(scriptPath),
    ]);
    try { execFileSync('tmux', ['set-option', '-t', runId, 'history-limit', '20000']); } catch {}
    try { execFileSync('tmux', ['pipe-pane', '-o', '-t', runId, 'cat >> ' + shQuote(logPath)]); } catch {}
    try {
      const pOut = execFileSync('tmux', ['list-panes', '-t', runId, '-F', '#{pane_pid}'], { encoding: 'utf8' }).trim();
      const parsedPid = Number(pOut.split('\\n')[0]);
      if (Number.isFinite(parsedPid) && parsedPid > 0) pid = parsedPid;
    } catch {}
  } else if (hasBin('screen')) {
    mux = 'screen';
    execFileSync('screen', ['-dmS', runId, '-L', '-Logfile', logPath, 'bash', scriptPath]);
    try {
      const lsOut = execFileSync('screen', ['-ls'], { encoding: 'utf8' });
      const m = lsOut.match(new RegExp('(\\\\d+)\\\\.' + runId.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&')));
      if (m) pid = Number(m[1]);
    } catch {}
  } else if (hasBin('python3')) {
    mux = 'pty';
    const pyPath = path.join(runsDir, '_pty_runner.py');
    fs.writeFileSync(pyPath, cfg.ptyDaemonPy + '\\n', { mode: 0o700 });
    fs.writeFileSync(inboxPath, '', { mode: 0o600 });
    const child = spawn('python3', [pyPath, runId, resolvedCwd, scriptPath, logPath, inboxPath], {
      cwd: resolvedCwd,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    pid = child.pid;
  } else {
    process.stdout.write(JSON.stringify({ ok: false, error: 'Remote host has neither tmux, screen, nor python3 available for background sessions.' }));
    return;
  }

  const meta = {
    runId,
    mux,
    sessionName: runId,
    adapterId: cfg.adapterId,
    model: cfg.model || undefined,
    cwd: resolvedCwd,
    prompt: cfg.prompt || '',
    linkedSessionId: cfg.linkedSessionId || undefined,
    scriptPath,
    logPath,
    inboxPath: mux === 'pty' ? inboxPath : undefined,
    pid,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });

  process.stdout.write(JSON.stringify({
    ok: true,
    runId,
    mux,
    sessionName: runId,
    pid,
    cwd: resolvedCwd,
    logPath,
    inboxPath: meta.inboxPath,
  }));
})();
`;
}

/**
 * Builds a Node.js script executed on the remote host to inject a new user message / instruction
 * directly into a live remote background session (tmux / screen / python3 PTY).
 */
export function buildRemoteSendInputNodeScript(params: {
  mux: RemoteMuxKind;
  sessionName: string;
  inboxPath?: string;
  text: string;
}): string {
  const payloadB64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
  return `
(async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync, spawnSync } = require('child_process');

  const req = JSON.parse(Buffer.from('${payloadB64}', 'base64').toString('utf8'));
  const text = String(req.text || '');

  if (req.mux === 'tmux') {
    const check = spawnSync('tmux', ['has-session', '-t', req.sessionName]);
    if (check.status !== 0) {
      process.stdout.write(JSON.stringify({ ok: false, alive: false, error: 'Remote tmux session has exited.' }));
      return;
    }
    const bufName = 'agm_in_' + Date.now();
    const load = spawnSync('tmux', ['load-buffer', '-b', bufName, '-'], {
      input: Buffer.from(text, 'utf8'),
    });
    if (load.status !== 0) {
      process.stdout.write(JSON.stringify({ ok: false, alive: true, error: 'tmux load-buffer failed: ' + String(load.stderr || '') }));
      return;
    }
    const paste = spawnSync('tmux', ['paste-buffer', '-p', '-d', '-b', bufName, '-t', req.sessionName]);
    if (paste.status !== 0) {
      process.stdout.write(JSON.stringify({ ok: false, alive: true, error: 'tmux paste-buffer failed: ' + String(paste.stderr || '') }));
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
    execFileSync('tmux', ['send-keys', '-t', req.sessionName, 'Enter']);
    process.stdout.write(JSON.stringify({ ok: true, alive: true }));
    return;
  }

  if (req.mux === 'screen') {
    let lsOut = '';
    try { lsOut = execFileSync('screen', ['-ls'], { encoding: 'utf8' }); } catch (e) { lsOut = String((e && e.stdout) || ''); }
    if (!lsOut.includes('.' + req.sessionName)) {
      process.stdout.write(JSON.stringify({ ok: false, alive: false, error: 'Remote screen session has exited.' }));
      return;
    }
    const tmpFile = path.join(os.tmpdir(), 'agm_in_' + Date.now() + '.txt');
    fs.writeFileSync(tmpFile, text, { mode: 0o600 });
    try {
      execFileSync('screen', ['-S', req.sessionName, '-X', 'readbuf', tmpFile]);
      execFileSync('screen', ['-S', req.sessionName, '-X', 'paste', '.']);
      await new Promise((r) => setTimeout(r, 150));
      execFileSync('screen', ['-S', req.sessionName, '-X', 'stuff', '\\r']);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
    process.stdout.write(JSON.stringify({ ok: true, alive: true }));
    return;
  }

  if (req.mux === 'pty' && req.inboxPath) {
    if (!fs.existsSync(req.inboxPath)) {
      process.stdout.write(JSON.stringify({ ok: false, alive: false, error: 'Remote PTY inbox not found.' }));
      return;
    }
    fs.appendFileSync(req.inboxPath, JSON.stringify({ text }) + '\\n', 'utf8');
    process.stdout.write(JSON.stringify({ ok: true, alive: true }));
    return;
  }

  process.stdout.write(JSON.stringify({ ok: false, alive: false, error: 'Unsupported remote session backend.' }));
})();
`;
}

/**
 * Builds a Node.js script executed on the remote host to capture clean output from a live or
 * recently exited remote background session.
 */
export function buildRemoteCaptureNodeScript(params: {
  mux: RemoteMuxKind;
  sessionName: string;
  logPath?: string;
}): string {
  const payloadB64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
  return `
(() => {
  const fs = require('fs');
  const { execFileSync, spawnSync } = require('child_process');

  const req = JSON.parse(Buffer.from('${payloadB64}', 'base64').toString('utf8'));
  let alive = false;
  let output = '';
  let updatedAtMs = Date.now();

  if (req.mux === 'tmux') {
    const chk = spawnSync('tmux', ['has-session', '-t', req.sessionName]);
    alive = chk.status === 0;
    if (alive) {
      try {
        output = execFileSync('tmux', ['capture-pane', '-p', '-J', '-S', '-400', '-t', req.sessionName], {
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch {}
    }
  } else if (req.mux === 'screen') {
    let lsOut = '';
    try { lsOut = execFileSync('screen', ['-ls'], { encoding: 'utf8' }); } catch (e) { lsOut = String((e && e.stdout) || ''); }
    alive = lsOut.includes('.' + req.sessionName);
  }

  if (!output && req.logPath && fs.existsSync(req.logPath)) {
    try {
      const st = fs.statSync(req.logPath);
      updatedAtMs = st.mtimeMs;
      const size = st.size;
      const readLen = Math.min(size, 200000);
      const fd = fs.openSync(req.logPath, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, size - readLen));
      fs.closeSync(fd);
      output = buf.toString('utf8');
    } catch {}
  }

  process.stdout.write(JSON.stringify({ alive, output, updatedAtMs }));
})();
`;
}

/**
 * Builds a Node.js script executed on the remote host to terminate a remote background session.
 */
export function buildRemoteStopNodeScript(params: {
  mux?: RemoteMuxKind;
  sessionName?: string;
  pid?: number;
}): string {
  const payloadB64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
  return `
(() => {
  const { spawnSync } = require('child_process');
  const req = JSON.parse(Buffer.from('${payloadB64}', 'base64').toString('utf8'));
  let stopped = false;

  if (req.mux === 'tmux' && req.sessionName) {
    const r = spawnSync('tmux', ['kill-session', '-t', req.sessionName]);
    if (r.status === 0) stopped = true;
  } else if (req.mux === 'screen' && req.sessionName) {
    const r = spawnSync('screen', ['-S', req.sessionName, '-X', 'quit']);
    if (r.status === 0) stopped = true;
  }

  if (req.pid) {
    try { process.kill(req.pid, 'SIGTERM'); stopped = true; } catch {}
  }

  process.stdout.write(JSON.stringify({ stopped }));
})();
`;
}

/**
 * Builds the inner command executed over interactive SSH (`ssh -t`) to attach to an active
 * remote background session.
 */
export function buildRemoteAttachInnerCommand(session: RemoteBackgroundSession): CommandSpec {
  if (session.mux === 'tmux') {
    return buildCommandSpec('tmux', ['attach-session', '-t', session.sessionName]);
  }
  if (session.mux === 'screen') {
    return buildCommandSpec('screen', ['-x', session.sessionName]);
  }
  if (session.logPath) {
    return buildCommandSpec('tail', ['-n', '100', '-f', session.logPath]);
  }
  return buildCommandSpec('sh', ['-c', `echo ${shellQuote(`Remote session ${session.sessionName} is running in background.`)}`]);
}
