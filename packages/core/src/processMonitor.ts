import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RunningProcessInfo } from './types.js';

const execFileAsync = promisify(execFile);

/**
 * Inspects local processes via `ps` (macOS/Linux) so adapters can detect
 * live running agent tasks and obtain PIDs for stop/takeover actions.
 */
export async function listRunningProcesses(): Promise<RunningProcessInfo[]> {
  if (process.platform === 'win32') {
    return [];
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,comm=,args='], {
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const results: RunningProcessInfo[] = [];
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^(\d+)\s+(\S+)\s+(.*)$/);
      if (!match) continue;
      const pid = Number.parseInt(match[1], 10);
      if (Number.isNaN(pid) || pid === process.pid) continue;
      results.push({
        pid,
        command: match[2],
        args: match[3],
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function findMatchingProcess(
  processes: RunningProcessInfo[],
  patterns: RegExp[],
  sessionId?: string,
  cwd?: string,
): RunningProcessInfo | undefined {
  const candidates = processes.filter((p) =>
    patterns.some((re) => re.test(p.command) || re.test(p.args)),
  );
  if (candidates.length === 0) return undefined;
  if (sessionId) {
    const bySession = candidates.find((p) => p.args.includes(sessionId));
    if (bySession) return bySession;
  }
  if (cwd) {
    const byCwd = candidates.find((p) => p.args.includes(cwd));
    if (byCwd) return byCwd;
  }
  return undefined;
}

export function stopProcess(pid: number, signal: NodeJS.Signals = 'SIGTERM'): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}
