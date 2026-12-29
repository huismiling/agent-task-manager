import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  AdapterRegistry,
  isPidAlive,
  LocalHostProvider,
  makeTaskId,
} from '../packages/core/dist/index.js';

test('Detached background task survives provider dispose (Reload Window) and re-attaches cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-reload-'));
  const runsDir = path.join(tmp, 'runs');

  const fakeAdapter = {
    id: 'mock-agent',
    name: 'Mock Agent',
    category: 'cli',
    description: 'Mock agent for reload survival test',
    availableModels: [],
    capabilities: {
      canResumeInteractive: true,
      canContinueHeadless: true,
      canSwitchModel: true,
      canStopProcess: true,
      canReceiveHandoff: true,
    },
    async detectInstalled() {
      return { installed: true };
    },
    async listTasks() {
      return [
        {
          id: makeTaskId('local', 'mock-agent', 'sess-reload-1'),
          sessionId: 'sess-reload-1',
          adapterId: 'mock-agent',
          agentName: 'Mock Agent',
          agentCategory: 'cli',
          hostId: 'local',
          hostName: 'Local Machine',
          hostKind: 'local',
          title: 'Reload survival task',
          status: 'idle',
          cwd: tmp,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          capabilities: {
            canResumeInteractive: true,
            canContinueHeadless: true,
            canSwitchModel: true,
            canStopProcess: true,
            canReceiveHandoff: true,
          },
        },
      ];
    },
    async getTaskLogs() {
      return [];
    },
    buildContinueCommand(_task, _prompt) {
      return {
        command: process.execPath,
        args: [
          '-e',
          'console.log("PHASE_1_ALIVE"); setInterval(() => console.log("HEARTBEAT"), 300); setTimeout(() => process.exit(0), 15000);',
        ],
        cwd: tmp,
        displayCommand: 'node mock-long-running',
      };
    },
  };

  const registry = new AdapterRegistry();
  registry.register(fakeAdapter);

  const taskId = makeTaskId('local', 'mock-agent', 'sess-reload-1');
  const providerBeforeReload = new LocalHostProvider(registry, {
    homeDir: tmp,
    runsDir,
  });

  let spawnedPid;
  try {
    await providerBeforeReload.listTasks();
    const res = await providerBeforeReload.continueTask(taskId, {
      prompt: 'Run long background job',
      mode: 'headless',
    });
    assert.equal(res.started, true);
    assert.ok(res.pid && res.pid > 0);
    spawnedPid = res.pid;

    // Wait briefly so PHASE_1_ALIVE is written
    await new Promise((r) => setTimeout(r, 350));

    // Simulate VS Code Reload Window: dispose provider #1!
    providerBeforeReload.dispose();

    // Verify detached child process is STILL ALIVE after dispose!
    assert.equal(isPidAlive(spawnedPid), true);

    // Simulate Extension Host restart: create brand-new LocalHostProvider #2!
    const providerAfterReload = new LocalHostProvider(registry, {
      homeDir: tmp,
      runsDir,
    });
    try {
      const tasksAfter = await providerAfterReload.listTasks();
      const restored = tasksAfter.find((t) => t.id === taskId);
      assert.ok(restored);
      assert.equal(restored.status, 'running');
      assert.equal(restored.pid, spawnedPid);

      // Wait for re-attached log tailer to stream output
      await new Promise((r) => setTimeout(r, 700));
      const detail = await providerAfterReload.getTaskDetail(taskId);
      assert.ok(detail);
      const allContent = detail.logs.map((l) => l.content).join('\n');
      assert.match(allContent, /Re-attached to running background task/);
      assert.match(allContent, /PHASE_1_ALIVE|HEARTBEAT/);

      // Explicitly stop the detached process and confirm it terminates
      const stopped = await providerAfterReload.stopTask(taskId);
      assert.equal(stopped, true);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(isPidAlive(spawnedPid), false);
    } finally {
      providerAfterReload.dispose();
    }
  } finally {
    if (spawnedPid && isPidAlive(spawnedPid)) {
      try {
        process.kill(-spawnedPid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
