import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { RemoteDaemonProvider } from '../packages/core/dist/index.js';
import { AgentHubDaemon } from '../packages/daemon/dist/server.js';

test('RemoteDaemon HTTP + WebSocket end-to-end: list tasks, fetch logs, switch model, auth check', async () => {
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-daemon-'));
  const projectDir = path.join(tempHome, '.claude', 'projects', '-srv-backend');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(
    path.join(projectDir, 'rem-sess-1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'rem-sess-1',
        cwd: '/srv/backend',
        timestamp: '2026-12-23T10:00:00.000Z',
        message: { role: 'user', content: 'Investigate memory leak in worker' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'rem-sess-1',
        timestamp: '2026-12-23T10:00:10.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Found unbounded cache map in worker.ts.' }],
        },
      }),
    ].join('\n'),
    'utf8',
  );

  const daemon = new AgentHubDaemon({
    port: 0,
    host: '127.0.0.1',
    hostName: 'Remote GPU Server',
    homeDir: tempHome,
    token: 'secret-test-token',
    pollIntervalMs: 60_000,
  });

  const { port } = await daemon.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Unauthorized request should fail with 401
  const unauthRes = await fetch(`${baseUrl}/api/tasks`);
  assert.equal(unauthRes.status, 401);

  const client = new RemoteDaemonProvider({
    id: 'remote-gpu',
    name: 'Remote GPU Server',
    url: baseUrl,
    token: 'secret-test-token',
  });

  try {
    const tasks = await client.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].hostId, 'remote-gpu');
    assert.equal(tasks[0].hostKind, 'remote-daemon');
    assert.equal(tasks[0].title, 'Investigate memory leak in worker');

    const detail = await client.getTaskDetail(tasks[0].id);
    assert.ok(detail);
    assert.equal(detail.logs.length, 2);
    assert.match(detail.logs[1].content, /unbounded cache map/);

    const switched = await client.switchModel(tasks[0].id, 'claude-opus-4-6');
    assert.equal(switched.success, true);
    assert.equal(switched.newModel, 'claude-opus-4-6');

    const resumeCmd = await client.buildResumeCommand(tasks[0].id);
    assert.ok(resumeCmd);
    assert.deepEqual(resumeCmd.args, ['--resume', 'rem-sess-1', '--model', 'claude-opus-4-6']);

    const metrics = await client.getMetrics();
    assert.ok(metrics);
    assert.equal(metrics.hostId, 'remote-gpu');
    assert.ok(metrics.cpu.cores >= 1);
    assert.ok(metrics.memory.totalBytes > 0);

    const sampleFile = path.join(tempHome, 'report.html');
    await fs.writeFile(sampleFile, '<h1>Remote Report</h1>', 'utf8');
    const readRes = await client.readFile('report.html', tempHome);
    assert.equal(readRes.ok, true);
    assert.equal(readRes.resolvedPath, sampleFile);
    assert.equal(
      Buffer.from(readRes.contentBase64 ?? '', 'base64').toString('utf8'),
      '<h1>Remote Report</h1>',
    );
  } finally {
    client.dispose();
    await daemon.stop();
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});
