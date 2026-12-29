import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import {
  buildCommandSpec,
  cleanUserPromptContent,
  isInternalHelperText,
  parseJsonl,
  shellQuote,
} from '../adapters/base.js';
import { buildHandoffBundle } from '../handoff.js';
import type { AdapterRegistry } from '../registry.js';
import {
  buildRemoteAttachInnerCommand,
  buildRemoteCaptureNodeScript,
  buildRemoteLaunchNodeScript,
  buildRemoteSendInputNodeScript,
  buildRemoteStopNodeScript,
  generateRemoteRunId,
  stripAnsiCodes,
  type RemoteCaptureResult,
  type RemoteLaunchResult,
  type RemoteSendInputResult,
} from '../remoteSession.js';
import {
  lookupLocalSshConfigHostSync,
  parseContainerExecCommand,
  wrapCommandForContainerExec,
  type ContainerExecSpec,
} from '../sshConfig.js';
import { parseRemoteMetricsPayload } from '../systemMetrics.js';
import {
  makeTaskId,
  type AgentInfo,
  type AgentTask,
  type CommandSpec,
  type ContinueTaskOptions,
  type ContinueTaskResult,
  type DaemonEvent,
  type DownloadFileResult,
  type HostMetrics,
  type HostStatus,
  type ReadFileResult,
  type RemoteBackgroundSession,
  type SshHostConfig,
  type StartTaskOptions,
  type SwitchModelResult,
  type TakeoverOptions,
  type TaskDetail,
  type WorkLogEntry,
} from '../types.js';
import type { TaskHostProvider } from './types.js';

const execFileAsync = promisify(execFile);

const SSH_CONTROL_PATH =
  process.platform === 'win32'
    ? undefined
    : `/tmp/agtm-${typeof process.getuid === 'function' ? process.getuid() : 'u'}-%C`;

const REMOTE_AGENT_PATH_EXPORT =
  'export PATH="$HOME/.local/bin:$HOME/bin:$HOME/.npm-global/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"';

const TRANSIENT_SSH_ERROR_RE =
  /banner exchange|timed out|connection reset|broken pipe|controlsocket|mux_client|connection closed|kex_exchange_identification|ETIMEDOUT/i;

interface RemoteDiscoveredSession {
  adapterId: string;
  sessionId: string;
  sourcePath: string;
  title?: string;
  cwd?: string;
  model?: string;
  isSubagent?: boolean;
  parentSessionId?: string;
  mtimeMs: number;
  birthtimeMs: number;
  pid?: number;
  remoteSession?: RemoteBackgroundSession;
}

/**
 * Remote discovery script executed on the SSH host via `node -e` (zero remote installation needed!).
 * Scans ~/.claude, ~/.codex, ~/.gemini/antigravity*, ~/.gemini/tmp, ~/.local/share/opencode, and active agent PIDs.
 */
const REMOTE_DISCOVERY_NODE_SCRIPT = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const home = os.homedir();
const results = [];
let psOut = '';
try { psOut = execSync('ps -eo pid=,args=', { encoding: 'utf8', timeout: 2000 }); } catch {}
const procs = psOut.split('\\n').map(l => {
  const m = l.trim().match(/^(\\d+)\\s+(.*)$/);
  return m ? { pid: Number(m[1]), args: m[2] } : null;
}).filter(Boolean);

function findPid(keyword, sessionId) {
  const hit = procs.find(p => p.args.includes(keyword) && (!sessionId || p.args.includes(sessionId)));
  return hit ? hit.pid : undefined;
}

function walk(dir, filter, depth = 0, maxDepth = 4, out = []) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      walk(full, filter, depth + 1, maxDepth, out);
    } else if (e.isFile() && filter(full)) {
      try {
        const st = fs.statSync(full);
        out.push({ filePath: full, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || st.ctimeMs });
      } catch {}
    }
  }
  return out;
}

function peekHead(fp, bytes = 8192) {
  try {
    const fd = fs.openSync(fp, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
  } catch { return ''; }
}

// Claude Code
for (const f of walk(path.join(home, '.claude', 'projects'), p => p.endsWith('.jsonl'), 0, 3).sort((a,b) => b.mtimeMs - a.mtimeMs).slice(0, 20)) {
  const head = peekHead(f.filePath);
  const sid = path.basename(f.filePath, '.jsonl');
  let title, cwd, model;
  for (const line of head.split('\\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o.cwd && !cwd) cwd = o.cwd;
      if (o.message && o.message.model) model = o.message.model;
      if (!title && o.message && o.message.role === 'user') {
        title = typeof o.message.content === 'string' ? o.message.content.slice(0, 90) : '';
      }
    } catch {}
  }
  results.push({ adapterId: 'claude-code', sessionId: sid, sourcePath: f.filePath, title, cwd, model, mtimeMs: f.mtimeMs, birthtimeMs: f.birthtimeMs, pid: findPid('claude', sid) });
}

// Codex CLI
for (const f of walk(path.join(home, '.codex', 'sessions'), p => p.endsWith('.jsonl'), 0, 5).sort((a,b) => b.mtimeMs - a.mtimeMs).slice(0, 20)) {
  const head = peekHead(f.filePath);
  let sid = path.basename(f.filePath, '.jsonl').replace(/^rollout-/, '');
  let title, cwd, model;
  for (const line of head.split('\\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type === 'session_meta' && o.payload) {
        if (o.payload.id) sid = o.payload.id;
        if (o.payload.cwd) cwd = o.payload.cwd;
      }
      if (o.type === 'turn_context' && o.payload && o.payload.model) model = o.payload.model;
      if (!title && o.type === 'event_msg' && o.payload && o.payload.type === 'user_message') title = String(o.payload.message || '').slice(0, 90);
    } catch {}
  }
  results.push({ adapterId: 'codex-cli', sessionId: sid, sourcePath: f.filePath, title, cwd, model, mtimeMs: f.mtimeMs, birthtimeMs: f.birthtimeMs, pid: findPid('codex', sid) });
}

// TRAE CLI
for (const f of walk(path.join(home, '.trae', 'cli', 'sessions'), p => p.endsWith('.jsonl') && !p.includes('.artifacts'), 0, 5).sort((a,b) => b.mtimeMs - a.mtimeMs).slice(0, 20)) {
  const head = peekHead(f.filePath);
  let sid = path.basename(f.filePath, '.jsonl').replace(/^rollout-/, '');
  let title, cwd, model;
  for (const line of head.split('\\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type === 'session_meta' && o.payload) {
        if (o.payload.id) sid = o.payload.id;
        if (o.payload.cwd) cwd = o.payload.cwd;
      }
      if (o.type === 'turn_context' && o.payload && o.payload.model) model = o.payload.model;
      if (!title && o.type === 'event_msg' && o.payload && o.payload.type === 'user_message') title = String(o.payload.message || '').slice(0, 90);
    } catch {}
  }
  results.push({ adapterId: 'traecli', sessionId: sid, sourcePath: f.filePath, title, cwd, model, mtimeMs: f.mtimeMs, birthtimeMs: f.birthtimeMs, pid: findPid('traecli', sid) });
}

// Antigravity
for (const sub of ['antigravity-cli', 'antigravity']) {
  const brain = path.join(home, '.gemini', sub, 'brain');
  if (!fs.existsSync(brain)) continue;
  for (const d of fs.readdirSync(brain, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const tp = path.join(brain, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tp)) continue;
    const st = fs.statSync(tp);
    const head = peekHead(tp);
    let title, model, isSubagent = false, parentSessionId;
    for (const line of head.split('\\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const o = JSON.parse(line);
        if (!title && o.type === 'USER_INPUT' && typeof o.content === 'string') {
          const um = o.content.match(/<USER_REQUEST>\\s*([\\s\\S]*?)\\s*<\\/USER_REQUEST>/i);
          const cleaned = (um ? um[1] : o.content.replace(/<ADDITIONAL_METADATA>[\\s\\S]*?<\\/ADDITIONAL_METADATA>/gi, '').replace(/<\\/?USER_REQUEST>/gi, '')).trim();
          if (cleaned) title = cleaned.slice(0, 90);
        }
        if (o.type === 'SYSTEM_MESSAGE' && typeof o.content === 'string') {
          const sm = o.content.match(/\\[Message\\][^\\n]*\\bsender=([0-9a-f-]{36})\\b/i);
          if (sm) { isSubagent = true; parentSessionId = sm[1]; }
          const cm = o.content.match(/\\bcontent=([\\s\\S]+?)(?:\\n<\\/SYSTEM_MESSAGE>|$)/);
          if (!title && cm) title = cm[1].trim().slice(0, 90);
        }
        if (o.model) model = o.model;
      } catch {}
    }
    if (title && title.includes('[AGENT_HUB_TITLE_GEN]')) continue;
    results.push({ adapterId: 'antigravity', sessionId: d.name, sourcePath: tp, title, model, isSubagent, parentSessionId, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || st.ctimeMs, pid: findPid('agy', d.name) });
  }
}

// Gemini CLI
for (const f of walk(path.join(home, '.gemini', 'tmp'), p => p.includes('/chats/') && p.endsWith('.json'), 0, 4).sort((a,b) => b.mtimeMs - a.mtimeMs).slice(0, 15)) {
  results.push({ adapterId: 'gemini-cli', sessionId: path.basename(f.filePath, '.json'), sourcePath: f.filePath, mtimeMs: f.mtimeMs, birthtimeMs: f.birthtimeMs, pid: findPid('gemini') });
}

// Remote background sessions launched by Agent Task Manager (~/.agent-task-manager/remote-runs/*.json)
const remoteRunsDir = path.join(home, '.agent-task-manager', 'remote-runs');
if (fs.existsSync(remoteRunsDir)) {
  let tmuxSessions = new Set();
  try {
    const tOut = execSync('tmux list-sessions -F "#{session_name}" 2>/dev/null', { encoding: 'utf8', timeout: 2000 });
    tmuxSessions = new Set(tOut.split('\\n').map(s => s.trim()).filter(Boolean));
  } catch {}
  let screenOut = '';
  try {
    screenOut = execSync('screen -ls 2>/dev/null || true', { encoding: 'utf8', timeout: 2000 });
  } catch {}

  const runFiles = fs.readdirSync(remoteRunsDir)
    .filter(n => n.endsWith('.json'))
    .map(n => path.join(remoteRunsDir, n));

  const parsedRuns = [];
  for (const rf of runFiles) {
    try {
      const meta = JSON.parse(fs.readFileSync(rf, 'utf8'));
      if (!meta || !meta.runId || !meta.adapterId) continue;
      let alive = false;
      if (meta.mux === 'tmux') alive = tmuxSessions.has(meta.sessionName);
      else if (meta.mux === 'screen') alive = screenOut.includes('.' + meta.sessionName);
      else if (meta.pid) {
        try { process.kill(meta.pid, 0); alive = true; } catch { alive = false; }
      }
      const createdMs = Date.parse(meta.createdAt || '') || Date.now();
      let logMtimeMs = createdMs;
      if (meta.logPath && fs.existsSync(meta.logPath)) {
        try { logMtimeMs = fs.statSync(meta.logPath).mtimeMs; } catch {}
      }
      // Keep live runs and recent finished runs (within 48h)
      if (!alive && Date.now() - Math.max(createdMs, logMtimeMs) > 48 * 3600 * 1000) continue;
      parsedRuns.push({ meta, alive, createdMs, logMtimeMs });
    } catch {}
  }

  parsedRuns.sort((a, b) => b.createdMs - a.createdMs);
  for (const { meta, alive, createdMs, logMtimeMs } of parsedRuns.slice(0, 30)) {
    const remoteSession = {
      runId: meta.runId,
      mux: meta.mux || 'tmux',
      sessionName: meta.sessionName || meta.runId,
      alive,
      logPath: meta.logPath,
      inboxPath: meta.inboxPath,
    };

    // Try linking this background runner to a native discovered session
    let linked = null;
    if (meta.linkedSessionId) {
      linked = results.find(r => r.adapterId === meta.adapterId && r.sessionId === meta.linkedSessionId);
    }
    if (!linked) {
      linked = results.find(r =>
        r.adapterId === meta.adapterId &&
        !r.isSubagent &&
        !r.remoteSession &&
        r.birthtimeMs >= createdMs - 15000 &&
        (!meta.cwd || !r.cwd || r.cwd === meta.cwd)
      );
    }

    if (linked) {
      linked.remoteSession = remoteSession;
      if (alive) {
        linked.pid = linked.pid || meta.pid;
        linked.mtimeMs = Math.max(linked.mtimeMs, logMtimeMs, Date.now() - 2000);
      }
    } else {
      results.push({
        adapterId: meta.adapterId,
        sessionId: meta.runId,
        sourcePath: meta.logPath || '',
        title: (meta.prompt && String(meta.prompt).trim()) ? String(meta.prompt).trim().slice(0, 90) : ('Background ' + meta.adapterId + ' (' + meta.runId.slice(-6) + ')'),
        cwd: meta.cwd,
        model: meta.model,
        mtimeMs: alive ? Math.max(logMtimeMs, Date.now() - 2000) : logMtimeMs,
        birthtimeMs: createdMs,
        pid: alive ? meta.pid : undefined,
        remoteSession,
      });
    }
  }
}

process.stdout.write(JSON.stringify({ sessions: results }));
`;

const REMOTE_METRICS_NODE_SCRIPT = `
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');

const extraPaths = [
  '/usr/local/bin', '/usr/local/sbin', '/usr/sbin', '/sbin',
  '/usr/local/nvidia/bin', '/usr/local/neuware/bin',
  '/usr/local/Ascend/driver/tools', '/opt/rocm/bin',
  '/opt/hyhal/bin', '/opt/dtk/bin', '/opt/mxdriver/bin',
  '/opt/maca/bin', '/usr/local/musa/bin', '/usr/local/biren/bin', '/usr/local/enflame/bin'
];
const env = Object.assign({}, process.env, {
  PATH: Array.from(new Set((process.env.PATH || '/usr/bin:/bin').split(':').concat(extraPaths))).join(':')
});

function runAsync(cmd) {
  return new Promise((resolve) => {
    exec(cmd, { encoding: 'utf8', timeout: 3500, maxBuffer: 4 * 1024 * 1024, env }, (err, stdout) => {
      resolve(!err && stdout && stdout.trim() ? stdout : undefined);
    });
  });
}

function readCpu() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

(async () => {
  const b = readCpu();
  const platform = os.platform();
  const [
    ,
    brand,
    vmStat,
    dfOut,
    nvidiaCsv,
    nvidiaProcs,
    cnmonJson,
    cnmonOut,
    rocmJson,
    npuOut,
    hyJson,
    mtCsv,
    mtTxt,
    mxOut,
    xpuJson,
    brOut,
    efOut,
    lspciOut,
    profilerJson,
    ioregText
  ] = await Promise.all([
    new Promise((r) => setTimeout(r, 150)),
    platform === 'darwin' ? runAsync('sysctl -n machdep.cpu.brand_string') : Promise.resolve(undefined),
    platform === 'darwin' ? runAsync('vm_stat') : Promise.resolve(undefined),
    platform === 'darwin' ? runAsync('df -k /System/Volumes/Data || df -k /') : runAsync('df -k /'),
    runAsync('nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed,driver_version,pci.bus_id --format=csv,noheader,nounits'),
    runAsync('nvidia-smi --query-compute-apps=gpu_bus_id,pid,process_name,used_memory --format=csv,noheader,nounits'),
    runAsync('cnmon info -j'),
    runAsync('cnmon'),
    runAsync('rocm-smi --showuse --showmeminfo vram --showtemp --showpower --showproductname --json'),
    runAsync('npu-smi info'),
    runAsync('hy-smi --showuse --showmeminfo vram --showtemp --showpower --showproductname --json'),
    runAsync('mthreads-gmi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits'),
    runAsync('mthreads-gmi'),
    runAsync('mx-smi'),
    runAsync('xpu-smi discovery --json'),
    runAsync('brsmi'),
    runAsync('efsmi'),
    platform === 'linux' ? runAsync('lspci') : Promise.resolve(undefined),
    platform === 'darwin' ? runAsync('system_profiler SPDisplaysDataType -json') : Promise.resolve(undefined),
    platform === 'darwin' ? runAsync('ioreg -r -d 1 -w 0 -c IOAccelerator') : Promise.resolve(undefined),
  ]);

  const a = readCpu();
  const td = Math.max(1, a.total - b.total);
  const id = Math.max(0, a.idle - b.idle);
  const cpus = os.cpus();
  const [l1, l5, l15] = os.loadavg();
  const payload = {
    hostname: os.hostname(),
    platform,
    arch: os.arch(),
    kernel: os.release(),
    uptimeSeconds: Math.floor(os.uptime()),
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    cpu: {
      model: (cpus[0] && cpus[0].model ? cpus[0].model.trim() : '') || (brand ? brand.trim() : 'Unknown CPU'),
      cores: cpus.length || 1,
      usagePercent: Math.round(((td - id) / td) * 1000) / 10,
      loadAvg1m: Math.round(l1 * 100) / 100,
      loadAvg5m: Math.round(l5 * 100) / 100,
      loadAvg15m: Math.round(l15 * 100) / 100,
    },
    meminfo: platform === 'linux' && fs.existsSync('/proc/meminfo') ? fs.readFileSync('/proc/meminfo', 'utf8') : undefined,
    vmStat,
    dfOut,
    nvidiaCsv,
    nvidiaProcs,
    cnmonJson,
    cnmonOut,
    rocmJson,
    npuOut,
    hyJson,
    mthreadsOut: mtCsv || mtTxt,
    mxOut,
    xpuJson,
    brOut,
    efOut,
    lspciOut,
    profilerJson,
    ioregText,
  };
  process.stdout.write(JSON.stringify(payload));
})();
`;

export class SshHostProvider implements TaskHostProvider {
  readonly id: string;
  readonly name: string;
  readonly kind = 'ssh' as const;

  private readonly emitter = new EventEmitter();
  private readonly modelOverrides: Record<string, string> = {};
  private readonly sessionOptionOverrides: Record<string, Record<string, string>> = {};
  private taskCache = new Map<string, AgentTask>();
  private lastMetrics?: HostMetrics;
  private connected = false;
  private lastError?: string;
  private lastSyncAt?: string;
  private readonly resolvedRemoteCommand?: string;
  private readonly containerExec: ContainerExecSpec | null;
  private muxReady = false;
  private activeExecs = 0;
  private readonly execWaitQueue: Array<() => void> = [];

  constructor(
    private readonly config: SshHostConfig,
    private readonly registry: AdapterRegistry,
  ) {
    this.id = config.id;
    this.name = config.name;
    const sshEntry = config.remoteCommand
      ? undefined
      : lookupLocalSshConfigHostSync(config.host);
    this.resolvedRemoteCommand = config.remoteCommand ?? sshEntry?.remoteCommand;
    this.containerExec = parseContainerExecCommand(this.resolvedRemoteCommand);
  }

  getStatus(): HostStatus {
    const tasks = Array.from(this.taskCache.values());
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      connected: this.connected,
      endpoint: `ssh://${this.config.host}${this.config.port && this.config.port !== 22 ? `:${this.config.port}` : ''}`,
      taskCount: tasks.length,
      runningCount: tasks.filter((t) => t.status === 'running').length,
      lastSyncAt: this.lastSyncAt,
      error: this.lastError,
      metrics: this.lastMetrics,
    };
  }

  async getMetrics(): Promise<HostMetrics | null> {
    const encoded = Buffer.from(REMOTE_METRICS_NODE_SCRIPT, 'utf8').toString('base64');
    const remoteCmd = `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`;

    const collectOnce = async (bypassContainer: boolean): Promise<HostMetrics> => {
      const stdout = await this.execSsh(remoteCmd, 20_000, { bypassContainer });
      const payload = JSON.parse(stdout.trim()) as Parameters<typeof parseRemoteMetricsPayload>[2];
      return parseRemoteMetricsPayload(this.id, this.name, payload);
    };

    try {
      let metrics: HostMetrics | null = null;
      try {
        metrics = await collectOnce(false);
      } catch (err) {
        if (!this.containerExec) throw err;
      }

      // If this SSH alias enters a container (e.g. `docker exec -it <ctr> bash`) and either
      // container probe failed or GPU SMI tools live only on the outer host, probe the outer host too.
      if (this.containerExec && (!metrics || metrics.gpus.length === 0)) {
        try {
          const outerMetrics = await collectOnce(true);
          if (!metrics) {
            metrics = outerMetrics;
          } else if (outerMetrics.gpus.length > 0) {
            metrics = {
              ...metrics,
              gpus: outerMetrics.gpus,
              gpuVendorsDetected: outerMetrics.gpuVendorsDetected,
              gpuProbeNote: outerMetrics.gpuProbeNote,
            };
          }
        } catch {
          if (!metrics) throw new Error('Failed to collect metrics from container and outer host');
        }
      }

      if (metrics) {
        this.lastMetrics = metrics;
        this.connected = true;
        this.lastError = undefined;
        return metrics;
      }
      return this.lastMetrics ?? null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return this.lastMetrics ?? null;
    }
  }

  async listTasks(): Promise<AgentTask[]> {
    try {
      const encoded = Buffer.from(REMOTE_DISCOVERY_NODE_SCRIPT, 'utf8').toString('base64');
      const remoteCmd = `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`;
      const stdout = await this.execSsh(remoteCmd, 20_000);
      const parsed = JSON.parse(stdout.trim()) as { sessions: RemoteDiscoveredSession[] };

      this.connected = true;
      this.lastError = undefined;
      this.lastSyncAt = new Date().toISOString();

      const tasks: AgentTask[] = [];
      const nextCache = new Map<string, AgentTask>();

      for (const s of parsed.sessions ?? []) {
        if (isInternalHelperText(s.title)) continue;
        const adapter = this.registry.get(s.adapterId);
        const taskId = makeTaskId(this.id, s.adapterId, s.sessionId);
        const ageMs = Date.now() - s.mtimeMs;
        const status = s.remoteSession?.alive
          ? 'running'
          : s.pid
            ? 'running'
            : ageMs < 15_000
              ? 'running'
              : ageMs < 600_000
                ? 'idle'
                : 'completed';

        const task: AgentTask = {
          id: taskId,
          sessionId: s.sessionId,
          adapterId: s.adapterId,
          agentName: adapter?.name ?? s.adapterId,
          agentCategory: adapter?.category ?? 'cli',
          hostId: this.id,
          hostName: this.name,
          hostKind: this.kind,
          title: (s.title || `${adapter?.name ?? s.adapterId} ${s.sessionId.slice(0, 8)}`).replace(/\s+/g, ' ').trim(),
          status,
          cwd: s.cwd,
          model: s.model,
          preferredModel: this.modelOverrides[taskId],
          pid: s.pid,
          sourcePath: s.sourcePath,
          createdAt: new Date(s.birthtimeMs || s.mtimeMs).toISOString(),
          updatedAt: new Date(s.mtimeMs).toISOString(),
          isSubagent: s.isSubagent || undefined,
          parentSessionId: s.parentSessionId || undefined,
          parentTaskId: s.parentSessionId
            ? makeTaskId(this.id, s.adapterId, s.parentSessionId)
            : undefined,
          remoteSession: s.remoteSession,
          capabilities: adapter?.capabilities ?? {
            canResumeInteractive: true,
            canContinueHeadless: true,
            canSwitchModel: true,
            canStopProcess: true,
            canReceiveHandoff: true,
          },
        };
        tasks.push(task);
        nextCache.set(taskId, task);
      }

      tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      this.taskCache = nextCache;
      return tasks;
    } catch (err) {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      return [];
    }
  }

  async getTaskDetail(taskId: string): Promise<TaskDetail | null> {
    let task = this.taskCache.get(taskId);
    if (!task) {
      await this.listTasks();
      task = this.taskCache.get(taskId);
    }
    if (!task) return null;

    const adapter = this.registry.get(task.adapterId);
    let logs: WorkLogEntry[] = [];
    const isRemoteBgOnly =
      Boolean(task.remoteSession) &&
      (!task.sourcePath || task.sourcePath === task.remoteSession?.logPath);

    if (task.sourcePath && !isRemoteBgOnly) {
      try {
        const raw = await this.execSsh(
          `tail -c 2000000 ${shellQuote(task.sourcePath)}`,
          20_000,
        );
        logs = parseRemoteTranscript(task.adapterId, raw);
      } catch (err) {
        logs = [
          {
            id: 'ssh-err',
            timestamp: new Date().toISOString(),
            kind: 'error',
            role: 'system',
            content: `Failed to fetch remote log via SSH: ${err instanceof Error ? err.message : String(err)}`,
          },
        ];
      }
    }

    if (task.remoteSession) {
      try {
        const capScript = buildRemoteCaptureNodeScript({
          mux: task.remoteSession.mux,
          sessionName: task.remoteSession.sessionName,
          logPath: task.remoteSession.logPath,
        });
        const capEncoded = Buffer.from(capScript, 'utf8').toString('base64');
        const capOut = await this.execSsh(
          `node -e "eval(Buffer.from('${capEncoded}','base64').toString('utf8'))"`,
          15_000,
        );
        const cap = JSON.parse(capOut.trim()) as RemoteCaptureResult;
        task.remoteSession.alive = cap.alive;
        if (cap.alive) task.status = 'running';
        const cleanOutput = stripAnsiCodes(cap.output || '').trim();
        if (cleanOutput) {
          logs.push({
            id: `remote-bg-live-${cap.updatedAtMs ?? Date.now()}`,
            timestamp: new Date(cap.updatedAtMs ?? Date.now()).toISOString(),
            kind: isRemoteBgOnly ? 'assistant' : 'status',
            role: isRemoteBgOnly ? 'assistant' : 'system',
            title: `Remote Background Session (${task.remoteSession.mux}:${task.remoteSession.sessionName})`,
            content: cleanOutput.slice(-16000),
            model: task.preferredModel ?? task.model,
          });
        } else if (isRemoteBgOnly) {
          logs.push({
            id: `remote-bg-waiting-${Date.now()}`,
            timestamp: task.createdAt,
            kind: 'status',
            role: 'system',
            content: cap.alive
              ? `Remote background session (${task.remoteSession.mux}:${task.remoteSession.sessionName}) is starting... Send instructions below or click Refresh.`
              : `Remote background session (${task.remoteSession.mux}:${task.remoteSession.sessionName}) finished with no terminal output.`,
          });
        }
      } catch {
        // ignore live capture failure if native logs already loaded
      }
    }

    const subagents = Array.from(this.taskCache.values())
      .filter((t) => t.parentTaskId === taskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const parentTask = task.parentTaskId
      ? this.taskCache.get(task.parentTaskId)
      : undefined;

    const availableModels = await this.registry.resolveAvailableModels(task.adapterId, {
      observedModels: task.model ? [task.model] : [],
    });

    return {
      task,
      logs,
      availableModels,
      optionDefinitions: adapter?.optionDefinitions,
      subagents,
      parentTask,
    };
  }

  async readFile(filePath: string, cwd?: string): Promise<ReadFileResult> {
    const cleaned = filePath.trim();
    if (!cleaned) return { ok: false, error: 'Empty file path' };

    const reqPayload = Buffer.from(
      JSON.stringify({ filePath: cleaned, cwd: cwd?.trim() || undefined }),
      'utf8',
    ).toString('base64');

    const script = `
(() => {
const fs = require('fs');
const os = require('os');
const path = require('path');
const maxBytes = 32 * 1024 * 1024;
const req = JSON.parse(Buffer.from('${reqPayload}', 'base64').toString('utf8'));
const home = os.homedir();
function expandHome(p) {
  if (!p) return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}
const target = expandHome(req.filePath);
const baseCwd = expandHome(req.cwd);
const candidates = [];
if (path.isAbsolute(target)) {
  candidates.push(target);
} else {
  if (baseCwd) {
    candidates.push(path.resolve(baseCwd, target));
    candidates.push(path.resolve(path.dirname(baseCwd), target));
  }
  candidates.push(path.resolve(home, target));
}
let dirMatch = null;
for (const c of candidates) {
  try {
    const st = fs.statSync(c);
    if (st.isDirectory()) {
      if (!dirMatch) dirMatch = c;
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > maxBytes) {
      process.stdout.write(JSON.stringify({ ok: false, resolvedPath: c, size: st.size, error: 'File too large (' + (st.size / (1024 * 1024)).toFixed(1) + ' MB > 32 MB inline limit)' }));
      return;
    }
    const buf = fs.readFileSync(c);
    process.stdout.write(JSON.stringify({ ok: true, resolvedPath: c, size: st.size, contentBase64: buf.toString('base64') }));
    return;
  } catch {}
}
if (dirMatch) {
  process.stdout.write(JSON.stringify({ ok: false, resolvedPath: dirMatch, isDirectory: true, error: 'Path is a directory: ' + dirMatch }));
} else {
  process.stdout.write(JSON.stringify({ ok: false, error: 'File not found on remote host: ' + req.filePath }));
}
})();
`;
    const encoded = Buffer.from(script, 'utf8').toString('base64');
    const remoteCmd = `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`;
    try {
      const stdout = await this.execSsh(remoteCmd, 35_000, {
        maxBuffer: 48 * 1024 * 1024,
      });
      return JSON.parse(stdout.trim()) as ReadFileResult;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Streams a remote file (up to 250 MB) directly to the local cache directory using
   * gzip-over-SSH with constant memory usage and mtime+size cache reuse.
   */
  async downloadFile(
    filePath: string,
    localCacheRoot: string,
    cwd?: string,
  ): Promise<DownloadFileResult> {
    const maxBytes = 250 * 1024 * 1024;
    const cleaned = filePath.trim();
    if (!cleaned) return { ok: false, error: 'Empty file path' };

    const reqPayload = Buffer.from(
      JSON.stringify({ filePath: cleaned, cwd: cwd?.trim() || undefined }),
      'utf8',
    ).toString('base64');

    const statScript = `
(() => {
const fs = require('fs');
const os = require('os');
const path = require('path');
const req = JSON.parse(Buffer.from('${reqPayload}', 'base64').toString('utf8'));
const home = os.homedir();
function expandHome(p) {
  if (!p) return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}
const target = expandHome(req.filePath);
const baseCwd = expandHome(req.cwd);
const candidates = [];
if (path.isAbsolute(target)) {
  candidates.push(target);
} else {
  if (baseCwd) {
    candidates.push(path.resolve(baseCwd, target));
    candidates.push(path.resolve(path.dirname(baseCwd), target));
  }
  candidates.push(path.resolve(home, target));
}
let dirMatch = null;
for (const c of candidates) {
  try {
    const st = fs.statSync(c);
    if (st.isDirectory()) {
      if (!dirMatch) dirMatch = c;
      continue;
    }
    if (!st.isFile()) continue;
    process.stdout.write(JSON.stringify({ ok: true, resolvedPath: c, size: st.size, mtimeMs: st.mtimeMs }));
    return;
  } catch {}
}
if (dirMatch) {
  process.stdout.write(JSON.stringify({ ok: false, resolvedPath: dirMatch, isDirectory: true, error: 'Path is a directory: ' + dirMatch }));
} else {
  process.stdout.write(JSON.stringify({ ok: false, error: 'File not found on remote host: ' + req.filePath }));
}
})();
`;
    const statEncoded = Buffer.from(statScript, 'utf8').toString('base64');
    let meta: {
      ok: boolean;
      resolvedPath?: string;
      size?: number;
      mtimeMs?: number;
      isDirectory?: boolean;
      error?: string;
    };
    try {
      const stdout = await this.execSsh(
        `node -e "eval(Buffer.from('${statEncoded}','base64').toString('utf8'))"`,
        20_000,
      );
      meta = JSON.parse(stdout.trim());
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (!meta.ok || !meta.resolvedPath) {
      return {
        ok: false,
        resolvedPath: meta.resolvedPath,
        isDirectory: meta.isDirectory,
        error: meta.error || `File not found on remote host: ${filePath}`,
      };
    }

    const size = meta.size ?? 0;
    if (size > maxBytes) {
      return {
        ok: false,
        resolvedPath: meta.resolvedPath,
        size,
        error: `File too large (${(size / (1024 * 1024)).toFixed(1)} MB > 250 MB limit)`,
      };
    }

    const resolvedCacheRoot = path.resolve(localCacheRoot);
    const segments = meta.resolvedPath
      .replace(/\\/g, '/')
      .split('/')
      .filter((seg) => seg && seg !== '.' && seg !== '..');
    const localPath = path.resolve(
      resolvedCacheRoot,
      ...(segments.length > 0 ? segments : ['remote-file']),
    );
    if (!localPath.startsWith(`${resolvedCacheRoot}${path.sep}`)) {
      return { ok: false, error: `Invalid remote path: ${meta.resolvedPath}` };
    }

    // Fast path: reuse cached file if exact same size & mtime
    if (meta.mtimeMs !== undefined) {
      try {
        const existing = await fsPromises.stat(localPath);
        if (
          existing.isFile() &&
          existing.size === size &&
          Math.abs(existing.mtimeMs - meta.mtimeMs) < 1500
        ) {
          return {
            ok: true,
            resolvedPath: meta.resolvedPath,
            localPath,
            size,
            mtimeMs: meta.mtimeMs,
            cached: true,
          };
        }
      } catch {
        // cache miss
      }
    }

    await fsPromises.mkdir(path.dirname(localPath), { recursive: true });
    const tmpPath = `${localPath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const pathB64 = Buffer.from(meta.resolvedPath, 'utf8').toString('base64');
    const streamScript = `
const fs = require('fs');
const zlib = require('zlib');
const p = Buffer.from('${pathB64}', 'base64').toString('utf8');
const rs = fs.createReadStream(p);
const gz = zlib.createGzip({ level: 4 });
rs.on('error', (e) => { process.stderr.write(String(e.message || e)); process.exitCode = 1; });
rs.pipe(gz).pipe(process.stdout);
`;
    const streamEncoded = Buffer.from(streamScript, 'utf8').toString('base64');
    const remoteCmd = `node -e "eval(Buffer.from('${streamEncoded}','base64').toString('utf8'))"`;
    const effectiveCommand = this.containerExec
      ? wrapCommandForContainerExec(this.containerExec, remoteCmd, false)
      : remoteCmd;

    await this.acquireExecSlot();
    try {
      const args = [...this.buildSshBaseArgs(false), effectiveCommand];
      const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderrText = '';
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrText.length < 4096) stderrText += chunk.toString('utf8');
      });

      const exitPromise = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve(code));
      });

      const gunzip = zlib.createGunzip();
      const ws = fs.createWriteStream(tmpPath);
      await pipeline(child.stdout, gunzip, ws);
      const exitCode = await exitPromise;
      if (exitCode !== 0) {
        throw new Error(stderrText.trim() || `SSH stream exited with code ${exitCode}`);
      }

      await fsPromises.rename(tmpPath, localPath);
      if (meta.mtimeMs !== undefined) {
        const dt = new Date(meta.mtimeMs);
        await fsPromises.utimes(localPath, dt, dt).catch(() => {});
      }
      this.muxReady = true;
      return {
        ok: true,
        resolvedPath: meta.resolvedPath,
        localPath,
        size,
        mtimeMs: meta.mtimeMs,
        cached: false,
      };
    } catch (err) {
      await fsPromises.unlink(tmpPath).catch(() => {});
      return {
        ok: false,
        resolvedPath: meta.resolvedPath,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.releaseExecSlot();
    }
  }

  async listAgents(): Promise<AgentInfo[]> {
    return this.registry.listAgentInfos();
  }

  async buildResumeCommand(
    taskId: string,
    model?: string,
    sessionOptions?: Record<string, string>,
  ): Promise<CommandSpec | undefined> {
    const task = this.taskCache.get(taskId);
    if (!task) return undefined;
    if (task.remoteSession?.alive) {
      return this.wrapInteractiveSshCommand(buildRemoteAttachInnerCommand(task.remoteSession));
    }
    const adapter = this.registry.get(task.adapterId);
    const opts = { ...(this.sessionOptionOverrides[taskId] ?? {}), ...(sessionOptions ?? {}) };
    const inner = adapter?.buildResumeCommand?.(task, model || task.preferredModel, opts);
    if (!inner) return undefined;
    // Wrap resume inside a persistent remote tmux session (-A attaches if already running)
    const persistName = `agm_r_${task.sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 14)}`;
    return this.wrapInteractiveSshCommand(inner, persistName);
  }

  async continueTask(
    taskId: string,
    options: ContinueTaskOptions,
  ): Promise<ContinueTaskResult> {
    const task = this.taskCache.get(taskId);
    if (!task) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Remote SSH task not found' };
    }
    const adapter = this.registry.get(task.adapterId);
    if (!adapter) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Adapter not found' };
    }
    const effectiveModel = options.model || task.preferredModel;
    if (options.model) {
      this.modelOverrides[taskId] = options.model;
      task.preferredModel = options.model;
    }

    if (options.mode === 'interactive') {
      if (task.remoteSession?.alive) {
        return {
          started: true,
          mode: 'interactive',
          taskId,
          remoteSession: task.remoteSession,
          command: this.wrapInteractiveSshCommand(buildRemoteAttachInnerCommand(task.remoteSession)),
        };
      }
      const cmd = await this.buildResumeCommand(taskId, effectiveModel, options.sessionOptions);
      if (!cmd) {
        return { started: false, mode: 'interactive', error: 'Adapter does not support interactive resume' };
      }
      return {
        started: true,
        mode: 'interactive',
        taskId,
        command: cmd,
      };
    }

    // 1. If a live remote background session is running, inject the new message/instruction directly into it!
    if (task.remoteSession?.alive) {
      const sendScript = buildRemoteSendInputNodeScript({
        mux: task.remoteSession.mux,
        sessionName: task.remoteSession.sessionName,
        inboxPath: task.remoteSession.inboxPath,
        text: options.prompt,
      });
      const encoded = Buffer.from(sendScript, 'utf8').toString('base64');
      try {
        const out = await this.execSsh(
          `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`,
          15_000,
        );
        const res = JSON.parse(out.trim()) as RemoteSendInputResult;
        if (res.ok) {
          this.emitter.emit('event', {
            type: 'log_chunk',
            taskId,
            entry: {
              id: `ssh-bg-in-${Date.now()}`,
              timestamp: new Date().toISOString(),
              kind: 'user',
              role: 'user',
              content: options.prompt,
              model: effectiveModel,
            },
          } satisfies DaemonEvent);
          this.emitter.emit('event', {
            type: 'log_chunk',
            taskId,
            entry: {
              id: `ssh-bg-ack-${Date.now()}`,
              timestamp: new Date().toISOString(),
              kind: 'status',
              role: 'system',
              content: `Sent instruction to live remote background session (${task.remoteSession.mux}:${task.remoteSession.sessionName}).`,
            },
          } satisfies DaemonEvent);
          return {
            started: true,
            mode: 'headless',
            taskId,
            remoteSession: task.remoteSession,
            output: `Sent instruction to live remote session (${task.remoteSession.mux}:${task.remoteSession.sessionName}).`,
          };
        }
        if (res.alive === false) {
          task.remoteSession.alive = false;
        }
      } catch {
        // fall through to launching a fresh detached remote background turn
      }
    }

    // 2. Otherwise launch the continuation as a detached remote background session so SSH disconnects never kill it!
    const inner =
      adapter.buildContinueCommand?.(task, options.prompt, effectiveModel, options.sessionOptions) ??
      adapter.buildNewTaskCommand?.(options.prompt, task.cwd || '~', effectiveModel, options.sessionOptions);
    if (!inner) {
      return { started: false, mode: 'headless', error: 'Adapter does not support headless continuation' };
    }

    const launchRes = await this.launchRemoteBackgroundSession({
      adapterId: task.adapterId,
      model: effectiveModel,
      cwd: inner.cwd || task.cwd || '~',
      prompt: options.prompt,
      displayCommand: inner.displayCommand,
      linkedSessionId: task.sessionId,
    });
    if (!launchRes.ok || !launchRes.runId || !launchRes.mux || !launchRes.sessionName) {
      return {
        started: false,
        mode: 'headless',
        error: launchRes.error || 'Failed to launch remote background continuation.',
      };
    }

    const remoteSession: RemoteBackgroundSession = {
      runId: launchRes.runId,
      mux: launchRes.mux,
      sessionName: launchRes.sessionName,
      alive: true,
      logPath: launchRes.logPath,
      inboxPath: launchRes.inboxPath,
    };
    task.remoteSession = remoteSession;
    task.status = 'running';
    task.pid = launchRes.pid;
    task.updatedAt = new Date().toISOString();

    this.emitter.emit('event', {
      type: 'log_chunk',
      taskId,
      entry: {
        id: `ssh-cont-user-${Date.now()}`,
        timestamp: new Date().toISOString(),
        kind: 'user',
        role: 'user',
        content: options.prompt,
        model: effectiveModel,
      },
    } satisfies DaemonEvent);
    this.emitter.emit('event', {
      type: 'task_status',
      taskId,
      status: 'running',
      pid: launchRes.pid,
      message: `Started remote background session (${remoteSession.mux}:${remoteSession.sessionName})`,
    } satisfies DaemonEvent);

    return {
      started: true,
      mode: 'headless',
      taskId,
      pid: launchRes.pid,
      remoteSession,
      command: this.wrapInteractiveSshCommand(buildRemoteAttachInnerCommand(remoteSession)),
      output: `Started remote background session (${remoteSession.mux}:${remoteSession.sessionName}).`,
    };
  }

  async takeoverTask(
    taskId: string,
    options: TakeoverOptions,
  ): Promise<ContinueTaskResult> {
    const detail = await this.getTaskDetail(taskId);
    if (!detail) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Remote task not found' };
    }
    if (options.stopSource && detail.task.pid) {
      await this.stopTask(taskId);
    }

    const targetAdapterId = options.targetAdapterId || detail.task.adapterId;
    const targetAdapter = this.registry.get(targetAdapterId);
    if (!targetAdapter) {
      return { started: false, mode: options.mode ?? 'interactive', error: 'Target adapter not found' };
    }

    if (
      targetAdapterId === detail.task.adapterId &&
      !options.additionalInstruction &&
      targetAdapter.buildResumeCommand
    ) {
      const inner = targetAdapter.buildResumeCommand(detail.task, options.targetModel);
      if (inner) {
        return {
          started: true,
          mode: 'interactive',
          command: this.wrapInteractiveSshCommand(inner),
        };
      }
    }

    const bundle = buildHandoffBundle(detail.task, detail.logs, options.additionalInstruction);
    const cwd = options.targetCwd || detail.task.cwd || '~';
    const inner =
      targetAdapter.buildHandoffCommand?.(
        { ...bundle, markdownPrompt: bundle.compactPrompt },
        cwd,
        options.targetModel,
        options.mode ?? 'interactive',
      ) ?? targetAdapter.buildNewTaskCommand?.(bundle.compactPrompt, cwd, options.targetModel);

    if (!inner) {
      return { started: false, mode: 'interactive', error: 'Target adapter does not support handoff' };
    }

    return {
      started: true,
      mode: 'interactive',
      command: this.wrapInteractiveSshCommand(inner),
    };
  }

  async startNewTask(options: StartTaskOptions): Promise<ContinueTaskResult> {
    const requestedMode = options.mode ?? 'interactive';
    const adapter = this.registry.get(options.adapterId);
    if (!adapter?.buildNewTaskCommand) {
      return {
        started: false,
        mode: requestedMode === 'interactive' ? 'interactive' : 'headless',
        error: `Agent "${options.adapterId}" does not support launching new CLI tasks over SSH.`,
      };
    }

    const targetCwd = options.cwd?.trim() || '~';
    const inner = adapter.buildNewTaskCommand(
      options.prompt,
      targetCwd,
      options.model,
      options.sessionOptions,
    );
    if (!inner) {
      return {
        started: false,
        mode: requestedMode === 'interactive' ? 'interactive' : 'headless',
        error: `${adapter.name} could not build a launch command.`,
      };
    }

    if (requestedMode === 'background' || requestedMode === 'headless') {
      const runId = generateRemoteRunId(options.adapterId);
      const launchRes = await this.launchRemoteBackgroundSession({
        runId,
        adapterId: options.adapterId,
        model: options.model,
        cwd: targetCwd,
        prompt: options.prompt,
        displayCommand: inner.displayCommand,
      });
      if (!launchRes.ok || !launchRes.runId || !launchRes.mux || !launchRes.sessionName) {
        return {
          started: false,
          mode: 'headless',
          error: launchRes.error || 'Failed to launch remote background task over SSH.',
        };
      }

      const remoteSession: RemoteBackgroundSession = {
        runId: launchRes.runId,
        mux: launchRes.mux,
        sessionName: launchRes.sessionName,
        alive: true,
        logPath: launchRes.logPath,
        inboxPath: launchRes.inboxPath,
      };
      const taskId = makeTaskId(this.id, options.adapterId, launchRes.runId);
      const nowIso = new Date().toISOString();
      const newTask: AgentTask = {
        id: taskId,
        sessionId: launchRes.runId,
        adapterId: options.adapterId,
        agentName: adapter.name,
        agentCategory: adapter.category,
        hostId: this.id,
        hostName: this.name,
        hostKind: this.kind,
        title:
          options.prompt.trim().slice(0, 90) ||
          `Background ${adapter.name} (${launchRes.runId.slice(-6)})`,
        status: 'running',
        cwd: launchRes.cwd || targetCwd,
        model: options.model,
        preferredModel: options.model,
        pid: launchRes.pid,
        sourcePath: launchRes.logPath,
        createdAt: nowIso,
        updatedAt: nowIso,
        remoteSession,
        capabilities: adapter.capabilities,
      };
      this.taskCache.set(taskId, newTask);
      this.connected = true;
      this.lastError = undefined;
      this.emitter.emit('event', {
        type: 'tasks_updated',
        hostId: this.id,
        tasks: Array.from(this.taskCache.values()).sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt),
        ),
        timestamp: nowIso,
      } satisfies DaemonEvent);

      return {
        started: true,
        mode: 'headless',
        taskId,
        pid: launchRes.pid,
        remoteSession,
        command: this.wrapInteractiveSshCommand(buildRemoteAttachInnerCommand(remoteSession)),
      };
    }

    return {
      started: true,
      mode: 'interactive',
      command: this.wrapInteractiveSshCommand(inner),
    };
  }

  private async launchRemoteBackgroundSession(params: {
    runId?: string;
    adapterId: string;
    model?: string;
    cwd: string;
    prompt: string;
    displayCommand: string;
    linkedSessionId?: string;
  }): Promise<RemoteLaunchResult> {
    const script = buildRemoteLaunchNodeScript(params);
    const encoded = Buffer.from(script, 'utf8').toString('base64');
    try {
      const stdout = await this.execSsh(
        `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`,
        20_000,
      );
      return JSON.parse(stdout.trim()) as RemoteLaunchResult;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async switchModel(
    taskId: string,
    newModel: string,
    sessionOptions?: Record<string, string>,
  ): Promise<SwitchModelResult> {
    const task = this.taskCache.get(taskId);
    if (!task) {
      return { success: false, taskId, newModel, message: 'Task not found' };
    }
    const previousModel = task.preferredModel ?? task.model;
    if (newModel) {
      this.modelOverrides[taskId] = newModel;
      task.preferredModel = newModel;
    }
    if (sessionOptions) {
      this.sessionOptionOverrides[taskId] = sessionOptions;
      task.sessionOptions = sessionOptions;
    }
    return {
      success: true,
      taskId,
      previousModel,
      newModel,
      message: `SSH task model set to ${newModel || previousModel || 'default'}. Resume or Continue over SSH will apply it.`,
    };
  }

  async stopTask(taskId: string): Promise<boolean> {
    const task = this.taskCache.get(taskId);
    if (!task) return false;
    if (!task.pid && !task.remoteSession) return false;
    try {
      const script = buildRemoteStopNodeScript({
        mux: task.remoteSession?.mux,
        sessionName: task.remoteSession?.sessionName,
        pid: task.pid,
      });
      const encoded = Buffer.from(script, 'utf8').toString('base64');
      await this.execSsh(
        `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`,
        10_000,
      );
      task.status = 'idle';
      task.pid = undefined;
      if (task.remoteSession) task.remoteSession.alive = false;
      return true;
    } catch {
      return false;
    }
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  dispose(): void {
    this.emitter.removeAllListeners();
  }

  buildSshBaseArgs(interactive = false): string[] {
    const args: string[] = [];
    if (interactive) {
      args.push('-t');
      if (this.resolvedRemoteCommand) {
        args.push('-o', 'RemoteCommand=none');
      }
    } else {
      args.push(
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=15',
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=3',
        '-o',
        'RemoteCommand=none',
        '-o',
        'RequestTTY=no',
      );
      if (SSH_CONTROL_PATH) {
        args.push(
          '-o',
          'ControlMaster=auto',
          '-o',
          'ControlPersist=120',
          '-o',
          `ControlPath=${SSH_CONTROL_PATH}`,
        );
      }
    }
    if (this.config.port && this.config.port !== 22) {
      args.push('-p', String(this.config.port));
    }
    if (this.config.identityFile) {
      args.push('-i', this.config.identityFile);
    }
    args.push(this.config.host);
    return args;
  }

  wrapInteractiveSshCommand(inner: CommandSpec, persistTmuxSession?: string): CommandSpec {
    const cdAndCmd = inner.cwd
      ? `cd ${quoteRemoteCdTarget(inner.cwd)} && ${inner.displayCommand}`
      : inner.displayCommand;
    const scriptWithPath = `${REMOTE_AGENT_PATH_EXPORT}; ${cdAndCmd}`;
    const finalInner = persistTmuxSession
      ? `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${shellQuote(persistTmuxSession)} ${shellQuote(`bash -lc ${shellQuote(scriptWithPath)}`)}; else ${scriptWithPath}; fi`
      : scriptWithPath;
    const remoteScript = this.containerExec
      ? wrapCommandForContainerExec(this.containerExec, finalInner, true)
      : wrapRemoteLoginShell(finalInner);
    const args = [...this.buildSshBaseArgs(true), remoteScript];
    return buildCommandSpec('ssh', args);
  }

  private async acquireExecSlot(): Promise<void> {
    const limit = this.muxReady ? 2 : 1;
    if (this.activeExecs < limit) {
      this.activeExecs++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.execWaitQueue.push(resolve);
    });
  }

  private releaseExecSlot(): void {
    this.activeExecs = Math.max(0, this.activeExecs - 1);
    const limit = this.muxReady ? 2 : 1;
    while (this.activeExecs < limit && this.execWaitQueue.length > 0) {
      this.activeExecs++;
      const next = this.execWaitQueue.shift();
      next?.();
    }
  }

  private async closeControlMaster(): Promise<void> {
    if (!SSH_CONTROL_PATH) return;
    const args = ['-o', `ControlPath=${SSH_CONTROL_PATH}`, '-O', 'exit'];
    if (this.config.port && this.config.port !== 22) {
      args.push('-p', String(this.config.port));
    }
    args.push(this.config.host);
    try {
      await execFileAsync('ssh', args, { timeout: 3000 });
    } catch {
      // ignore if no control master exists
    }
  }

  private async execSsh(
    remoteCommand: string,
    timeoutMs = 15_000,
    opts?: { bypassContainer?: boolean; maxBuffer?: number },
  ): Promise<string> {
    const effectiveCommand =
      this.containerExec && !opts?.bypassContainer
        ? wrapCommandForContainerExec(this.containerExec, remoteCommand, false)
        : remoteCommand;

    const runOnce = async (): Promise<string> => {
      await this.acquireExecSlot();
      try {
        const args = [...this.buildSshBaseArgs(false), effectiveCommand];
        const { stdout } = await execFileAsync('ssh', args, {
          timeout: timeoutMs,
          maxBuffer: opts?.maxBuffer ?? 8 * 1024 * 1024,
        });
        this.muxReady = true;
        return stdout;
      } finally {
        this.releaseExecSlot();
      }
    };

    try {
      return await runOnce();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!TRANSIENT_SSH_ERROR_RE.test(msg)) {
        throw err;
      }
      // Reset potentially stale ControlMaster socket and retry once after a short backoff
      this.muxReady = false;
      await this.closeControlMaster();
      await new Promise((r) => setTimeout(r, 350));
      return await runOnce();
    }
  }
}

function wrapRemoteLoginShell(script: string): string {
  const quoted = shellQuote(script);
  return `if command -v bash >/dev/null 2>&1; then exec bash -lc ${quoted}; else exec sh -lc ${quoted}; fi`;
}

function quoteRemoteCdTarget(dir: string): string {
  const trimmed = dir.trim();
  if (trimmed === '~') return '~';
  if (trimmed.startsWith('~/')) {
    const rest = trimmed.slice(2);
    return rest ? `"$HOME"/${shellQuote(rest)}` : '~';
  }
  return shellQuote(trimmed);
}

export function parseRemoteTranscript(adapterId: string, raw: string): WorkLogEntry[] {
  const rows = parseJsonl<Record<string, unknown>>(raw);
  if (rows.length === 0 && raw.trim()) {
    // Attempt Gemini JSON session format
    try {
      const obj = JSON.parse(raw) as { messages?: Array<Record<string, unknown>> };
      if (Array.isArray(obj.messages)) {
        return obj.messages.map((m, idx) => ({
          id: `rem-json-${idx}`,
          timestamp: String(m.timestamp ?? new Date().toISOString()),
          kind: m.type === 'user' ? 'user' : 'assistant',
          role: m.type === 'user' ? 'user' : 'assistant',
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
          model: typeof m.model === 'string' ? m.model : undefined,
        }));
      }
    } catch {
      return [
        {
          id: 'rem-raw-0',
          timestamp: new Date().toISOString(),
          kind: 'assistant',
          role: 'assistant',
          content: raw.slice(-12000),
        },
      ];
    }
  }

  const logs: WorkLogEntry[] = [];
  let idx = 0;
  for (const row of rows) {
    const ts = String(row.timestamp ?? row.created_at ?? new Date().toISOString());
    if (adapterId === 'antigravity') {
      if (row.type === 'USER_INPUT') {
        const cleaned = cleanUserPromptContent(String(row.content ?? ''));
        if (cleaned) {
          logs.push({
            id: `rem-agy-${idx++}`,
            timestamp: ts,
            kind: 'user',
            role: 'user',
            content: cleaned,
          });
        }
      } else if (row.type === 'PLANNER_RESPONSE') {
        if (typeof row.thinking === 'string' && row.thinking) {
          logs.push({
            id: `rem-agy-t-${idx++}`,
            timestamp: ts,
            kind: 'thinking',
            role: 'assistant',
            content: row.thinking,
            model: typeof row.model === 'string' ? row.model : undefined,
          });
        }
        const text = String(row.response ?? row.content ?? '');
        if (text) {
          logs.push({
            id: `rem-agy-a-${idx++}`,
            timestamp: ts,
            kind: 'assistant',
            role: 'assistant',
            content: text,
            model: typeof row.model === 'string' ? row.model : undefined,
          });
        }
      }
      continue;
    }

    const msg = row.message as Record<string, unknown> | undefined;
    if (msg) {
      const role = msg.role === 'user' ? 'user' : 'assistant';
      const content =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? (msg.content as Array<Record<string, unknown>>)
                .map((b) => String(b.text ?? b.thinking ?? b.name ?? ''))
                .filter(Boolean)
                .join('\n')
            : '';
      if (content) {
        const finalContent = role === 'user' ? cleanUserPromptContent(content) : content;
        if (finalContent) {
          logs.push({
            id: `rem-msg-${idx++}`,
            timestamp: ts,
            kind: role,
            role,
            content: finalContent,
            model: typeof msg.model === 'string' ? msg.model : undefined,
          });
        }
      }
      continue;
    }

    const payload = row.payload as Record<string, unknown> | undefined;
    if (payload && typeof payload.message === 'string') {
      const isUser = payload.type === 'user_message';
      const finalContent = isUser
        ? cleanUserPromptContent(payload.message)
        : payload.message;
      if (finalContent) {
        logs.push({
          id: `rem-ev-${idx++}`,
          timestamp: ts,
          kind: isUser ? 'user' : 'assistant',
          role: isUser ? 'user' : 'assistant',
          content: finalContent,
        });
      }
    }
  }
  return logs;
}
