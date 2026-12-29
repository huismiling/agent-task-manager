import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getAugmentedEnv } from './adapters/base.js';
import type { CommandSpec } from './types.js';

export interface DetachedRunRecord {
  runId: string;
  taskId: string;
  pid: number;
  command: string;
  displayCommand: string;
  cwd: string;
  logPath: string;
  startedAt: string;
}

export function getDefaultRunsDir(homeDir = os.homedir()): string {
  return path.join(homeDir, '.agent-task-manager', 'runs');
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export function killDetachedProcessGroup(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== 'win32') {
    try {
      // Negative PID targets the entire detached process group
      process.kill(-pid, signal);
      return true;
    } catch {
      // Fall back to direct PID kill
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export class DetachedRunStore {
  private readonly runsDir: string;
  private readonly registryPath: string;

  constructor(runsDir = getDefaultRunsDir()) {
    this.runsDir = runsDir;
    this.registryPath = path.join(runsDir, 'runs.json');
  }

  getRunsDir(): string {
    return this.runsDir;
  }

  async ensureDir(): Promise<void> {
    await fsp.mkdir(this.runsDir, { recursive: true });
  }

  async loadRecords(): Promise<DetachedRunRecord[]> {
    try {
      const raw = await fsp.readFile(this.registryPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as DetachedRunRecord[]) : [];
    } catch {
      return [];
    }
  }

  async saveRecords(records: DetachedRunRecord[]): Promise<void> {
    await this.ensureDir();
    const tmp = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
    await fsp.rename(tmp, this.registryPath);
  }

  async loadAliveRecords(): Promise<{
    alive: DetachedRunRecord[];
    dead: DetachedRunRecord[];
  }> {
    const all = await this.loadRecords();
    const alive: DetachedRunRecord[] = [];
    const dead: DetachedRunRecord[] = [];
    for (const rec of all) {
      if (isPidAlive(rec.pid)) {
        alive.push(rec);
      } else {
        dead.push(rec);
      }
    }
    if (dead.length > 0) {
      await this.saveRecords(alive).catch(() => {});
    }
    return { alive, dead };
  }

  async spawnDetached(
    taskId: string,
    cmd: CommandSpec,
    fallbackCwd: string,
  ): Promise<DetachedRunRecord> {
    await this.ensureDir();
    const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const logPath = path.join(this.runsDir, `${runId}.log`);
    const cwd = cmd.cwd || fallbackCwd;

    const logFd = fs.openSync(logPath, 'a');
    let child;
    try {
      child = spawn(cmd.command, cmd.args, {
        cwd,
        env: getAugmentedEnv(cmd.env),
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
    } finally {
      fs.closeSync(logFd);
    }

    if (!child.pid) {
      throw new Error(`Failed to spawn detached process: ${cmd.command}`);
    }

    // Detach from parent event loop so extension host reload/exit never kills or waits on this child
    child.unref();

    const record: DetachedRunRecord = {
      runId,
      taskId,
      pid: child.pid,
      command: cmd.command,
      displayCommand: cmd.displayCommand,
      cwd,
      logPath,
      startedAt: new Date().toISOString(),
    };

    const existing = (await this.loadRecords()).filter(
      (r) => r.taskId !== taskId && isPidAlive(r.pid),
    );
    existing.push(record);
    await this.saveRecords(existing);
    return record;
  }

  async removeRecord(taskId: string, pid?: number): Promise<void> {
    const existing = await this.loadRecords();
    const next = existing.filter(
      (r) => !(r.taskId === taskId && (pid === undefined || r.pid === pid)),
    );
    if (next.length !== existing.length) {
      await this.saveRecords(next).catch(() => {});
    }
  }
}

export interface LogTailHandle {
  stop(): void;
}

/**
 * Tails a detached run's log file and monitors its PID until exit.
 * Stopping the tailer NEVER kills the underlying detached process.
 */
export function attachDetachedRunTailer(
  record: DetachedRunRecord,
  callbacks: {
    onChunk: (text: string) => void;
    onExit: () => void;
  },
  initialOffset = 0,
): LogTailHandle {
  let offset = initialOffset;
  let stopped = false;
  let reading = false;

  const readNewBytes = async () => {
    if (stopped || reading) return;
    reading = true;
    try {
      const st = await fsp.stat(record.logPath).catch(() => null);
      if (st && st.size > offset) {
        const len = Math.min(st.size - offset, 256 * 1024);
        const fh = await fsp.open(record.logPath, 'r');
        try {
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, offset);
          offset += bytesRead;
          if (bytesRead > 0) {
            const text = buf.subarray(0, bytesRead).toString('utf8');
            if (text.trim()) callbacks.onChunk(text);
          }
        } finally {
          await fh.close();
        }
      }
    } catch {
      // ignore transient read errors
    } finally {
      reading = false;
    }
  };

  const pollTimer = setInterval(() => {
    if (stopped) return;
    void readNewBytes().then(() => {
      if (!stopped && !isPidAlive(record.pid)) {
        // Final drain after exit
        void readNewBytes().finally(() => {
          if (!stopped) {
            stop();
            callbacks.onExit();
          }
        });
      }
    });
  }, 600);

  // Initial read (for re-attached sessions after reload)
  void readNewBytes();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(pollTimer);
  };

  return { stop };
}
