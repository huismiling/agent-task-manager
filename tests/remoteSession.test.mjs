import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRemoteAttachInnerCommand,
  buildRemoteCaptureNodeScript,
  buildRemoteLaunchNodeScript,
  buildRemoteSendInputNodeScript,
  buildRemoteStopNodeScript,
  generateRemoteRunId,
  stripAnsiCodes,
} from '../packages/core/dist/index.js';

test('remoteSession builders generate safe scripts, attach commands, and clean ANSI stripping', () => {
  const runId = generateRemoteRunId('antigravity');
  assert.match(runId, /^agm_antigr_[a-z0-9]+_[0-9a-f]{6}$/);

  const launchScript = buildRemoteLaunchNodeScript({
    runId,
    adapterId: 'antigravity',
    cwd: '~/work',
    prompt: 'hello world',
    displayCommand: "agy -i 'hello world'",
  });
  assert.match(launchScript, /tmux/);
  assert.match(launchScript, /screen/);
  assert.match(launchScript, /_pty_runner\.py/);
  assert.doesNotMatch(launchScript, /process\.exit\(/);

  const sendScript = buildRemoteSendInputNodeScript({
    mux: 'tmux',
    sessionName: runId,
    text: '继续执行测试并总结',
  });
  assert.match(sendScript, /load-buffer/);
  assert.match(sendScript, /paste-buffer/);
  assert.doesNotMatch(sendScript, /process\.exit\(/);

  const capScript = buildRemoteCaptureNodeScript({
    mux: 'tmux',
    sessionName: runId,
    logPath: '/tmp/test.log',
  });
  assert.match(capScript, /capture-pane/);

  const stopScript = buildRemoteStopNodeScript({
    mux: 'tmux',
    sessionName: runId,
    pid: 12345,
  });
  assert.match(stopScript, /kill-session/);

  const tmuxAttach = buildRemoteAttachInnerCommand({
    runId,
    mux: 'tmux',
    sessionName: runId,
    alive: true,
  });
  assert.equal(tmuxAttach.command, 'tmux');
  assert.deepEqual(tmuxAttach.args, ['attach-session', '-t', runId]);

  const screenAttach = buildRemoteAttachInnerCommand({
    runId,
    mux: 'screen',
    sessionName: runId,
    alive: true,
  });
  assert.equal(screenAttach.command, 'screen');
  assert.deepEqual(screenAttach.args, ['-x', runId]);

  const stripped = stripAnsiCodes('\x1b[32mOK\x1b[0m\r\n\x1b]0;title\x07Hello');
  assert.equal(stripped, 'OK\nHello');
});
