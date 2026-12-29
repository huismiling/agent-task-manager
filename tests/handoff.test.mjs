import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHandoffBundle,
  cleanUserPromptContent,
  exportTaskToMarkdown,
  SshHostProvider,
  createDefaultAdapterRegistry,
  parseRemoteTranscript,
  sortAgentsByUsage,
} from '../packages/core/dist/index.js';

test('buildHandoffBundle produces structured cross-agent prompt and markdown export', () => {
  const task = {
    id: 'local::cursor::cur-1',
    sessionId: 'cur-1',
    adapterId: 'cursor',
    agentName: 'Cursor Agent',
    agentCategory: 'ide',
    hostId: 'local',
    hostName: 'Local Machine',
    hostKind: 'local',
    title: 'Migrate database schema',
    status: 'idle',
    cwd: '/Users/dev/project',
    model: 'claude-4.6-sonnet',
    createdAt: '2026-12-23T08:00:00.000Z',
    updatedAt: '2026-12-23T09:00:00.000Z',
    modifiedFiles: ['/Users/dev/project/prisma/schema.prisma'],
    capabilities: {
      canResumeInteractive: true,
      canContinueHeadless: false,
      canSwitchModel: true,
      canStopProcess: false,
      canReceiveHandoff: false,
    },
  };

  const logs = [
    {
      id: '1',
      timestamp: '2026-12-23T08:00:00.000Z',
      kind: 'user',
      role: 'user',
      content: 'Add organizations table and backfill script',
    },
    {
      id: '2',
      timestamp: '2026-12-23T08:05:00.000Z',
      kind: 'assistant',
      role: 'assistant',
      content: 'Updated schema.prisma. Next: write backfill migration.',
      files: ['/Users/dev/project/scripts/backfill.ts'],
    },
  ];

  const bundle = buildHandoffBundle(task, logs, 'Finish the backfill script and run tests.');
  assert.match(bundle.markdownPrompt, /# Agent Task Handoff/);
  assert.match(bundle.markdownPrompt, /Migrate database schema/);
  assert.match(bundle.markdownPrompt, /Finish the backfill script and run tests\./);
  assert.equal(bundle.modifiedFiles.length, 2);

  const md = exportTaskToMarkdown(task, logs);
  assert.match(md, /# Migrate database schema/);
  assert.match(md, /Add organizations table/);
});

test('SshHostProvider builds safe interactive SSH commands and parses remote transcripts', () => {
  const registry = createDefaultAdapterRegistry();
  const provider = new SshHostProvider(
    {
      id: 'ssh-gpu',
      name: 'GPU Box',
      host: 'ubuntu@10.0.0.8',
      port: 2222,
      identityFile: '~/.ssh/id_ed25519',
    },
    registry,
  );

  const wrapped = provider.wrapInteractiveSshCommand({
    command: 'claude',
    args: ['--resume', 'sess-1', '--model', 'claude-opus-4-6'],
    cwd: '/srv/work dir',
    displayCommand: 'claude --resume sess-1 --model claude-opus-4-6',
  });

  assert.equal(wrapped.command, 'ssh');
  assert.deepEqual(wrapped.args.slice(0, 6), ['-t', '-p', '2222', '-i', '~/.ssh/id_ed25519', 'ubuntu@10.0.0.8']);
  assert.match(wrapped.args[6], /exec bash -lc/);
  assert.match(wrapped.args[6], /\$HOME\/\.local\/bin/);
  assert.match(wrapped.args[6], /cd .*\/srv\/work dir.* && claude --resume sess-1 --model claude-opus-4-6/);

  const parsed = parseRemoteTranscript(
    'antigravity',
    [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-23T01:00:00Z',
        content:
          '<USER_REQUEST>\nHello remote\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-28T21:23:29+08:00.\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-23T01:00:05Z', model: 'gemini-3-pro', response: 'Hi from remote!' }),
    ].join('\n'),
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].content, 'Hello remote');
  assert.equal(parsed[1].content, 'Hi from remote!');
  assert.equal(
    cleanUserPromptContent(
      '<USER_REQUEST>\nmagi 2 preview是如何组织多模态输入的\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
    ),
    'magi 2 preview是如何组织多模态输入的',
  );

  provider.dispose();
});

test('SshHostProvider.startNewTask targets specified remote directory including tilde paths', async () => {
  const registry = createDefaultAdapterRegistry();
  const provider = new SshHostProvider(
    {
      id: 'ssh-dev',
      name: 'Dev Box',
      host: 'dev-box',
    },
    registry,
  );

  const absRes = await provider.startNewTask({
    adapterId: 'traecli',
    prompt: 'Fix build',
    cwd: '/data/my repo',
    model: 'gpt-5',
  });
  assert.equal(absRes.started, true);
  assert.equal(absRes.mode, 'interactive');
  assert.equal(absRes.command?.command, 'ssh');
  assert.match(absRes.command?.args.at(-1) ?? '', /exec bash -lc/);
  assert.match(absRes.command?.args.at(-1) ?? '', /cd .*\/data\/my repo.* && traecli -m gpt-5 .*Fix build/);

  const tildeRes = await provider.startNewTask({
    adapterId: 'antigravity',
    prompt: '',
    cwd: '~/projects/demo',
  });
  assert.equal(tildeRes.started, true);
  assert.match(tildeRes.command?.args.at(-1) ?? '', /cd "\$HOME"\/projects\/demo && agy/);

  const tildeSpaceRes = await provider.startNewTask({
    adapterId: 'antigravity',
    prompt: '',
    cwd: '~/my projects/demo',
  });
  assert.equal(tildeSpaceRes.started, true);
  assert.match(tildeSpaceRes.command?.args.at(-1) ?? '', /cd "\$HOME"\/.*my projects\/demo.* && agy/);

  const homeRes = await provider.startNewTask({
    adapterId: 'claude-code',
    prompt: '',
    cwd: '~',
  });
  assert.equal(homeRes.started, true);
  assert.match(homeRes.command?.args.at(-1) ?? '', /cd ~ && claude/);

  provider.dispose();
});

test('sortAgentsByUsage ranks agents by historical main task count + explicit launches', () => {
  const agents = [
    { id: 'aider', name: 'Aider', category: 'cli', installed: true, availableModels: [], capabilities: { canResumeInteractive: true, canContinueHeadless: true, canSwitchModel: true, canStopProcess: true, canReceiveHandoff: true }, description: '' },
    { id: 'traecli', name: 'TRAE CLI', category: 'cli', installed: true, availableModels: [], capabilities: { canResumeInteractive: true, canContinueHeadless: true, canSwitchModel: true, canStopProcess: true, canReceiveHandoff: true }, description: '' },
    { id: 'antigravity', name: 'Antigravity', category: 'cli', installed: true, availableModels: [], capabilities: { canResumeInteractive: true, canContinueHeadless: true, canSwitchModel: true, canStopProcess: true, canReceiveHandoff: true }, description: '' },
    { id: 'codex-cli', name: 'Codex CLI', category: 'cli', installed: false, availableModels: [], capabilities: { canResumeInteractive: true, canContinueHeadless: true, canSwitchModel: true, canStopProcess: true, canReceiveHandoff: true }, description: '' },
  ];

  const makeTask = (adapterId, idx, isSubagent = false, updatedAt = '2026-12-24T10:00:00Z') => ({
    id: `local::${adapterId}::${idx}`,
    sessionId: `${idx}`,
    adapterId,
    agentName: adapterId,
    agentCategory: 'cli',
    hostId: 'local',
    hostName: 'Local Machine',
    hostKind: 'local',
    title: 'Task',
    status: 'idle',
    isSubagent,
    createdAt: updatedAt,
    updatedAt,
    capabilities: agents[0].capabilities,
  });

  const tasks = [
    makeTask('traecli', 1),
    makeTask('traecli', 2),
    makeTask('traecli', 3),
    // 5 subagents for aider should NOT inflate aider's main usage frequency
    makeTask('aider', 1, false),
    makeTask('aider', 2, true),
    makeTask('aider', 3, true),
    makeTask('aider', 4, true),
    makeTask('aider', 5, true),
    makeTask('antigravity', 1),
    makeTask('antigravity', 2),
  ];

  // Explicit launch boosts antigravity from 2 -> 5 (above traecli's 3)
  const ranked = sortAgentsByUsage(agents, tasks, {
    antigravity: { count: 3, lastUsedAt: Date.now() },
  });

  assert.deepEqual(
    ranked.map((r) => [r.agent.id, r.usageCount]),
    [
      ['antigravity', 5],
      ['traecli', 3],
      ['aider', 1],
      ['codex-cli', 0],
    ],
  );
});
