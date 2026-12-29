import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  AiderAdapter,
  AntigravityAdapter,
  ClaudeCodeAdapter,
  ClineRooAdapter,
  CodexCliAdapter,
  CopilotChatAdapter,
  CursorIdeAdapter,
  CustomCliAdapter,
  GeminiCliAdapter,
  OpenCodeAdapter,
  TraeCliAdapter,
  createDefaultAdapterRegistry,
  parseAgyModelsOutput,
} from '../packages/core/dist/index.js';

async function withTempHome(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-hub-test-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeCtx(homeDir, workspaces = []) {
  return {
    homeDir,
    workspaces,
    maxTasksPerAdapter: 20,
    runningProcesses: [],
    modelOverrides: {},
  };
}

test('ClaudeCodeAdapter discovers JSONL tasks, logs, tokens, files, and builds resume/continue commands', async () => {
  await withTempHome(async (home) => {
    const projectDir = path.join(home, '.claude', 'projects', '-Users-demo-app');
    await fs.mkdir(projectDir, { recursive: true });
    const sessionFile = path.join(projectDir, 'sess-claude-001.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-claude-001',
        cwd: '/Users/demo/app',
        timestamp: '2026-12-20T10:00:00.000Z',
        message: { role: 'user', content: 'Fix auth middleware bug' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-001',
        timestamp: '2026-12-20T10:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1200, output_tokens: 300 },
          content: [
            { type: 'thinking', thinking: 'Checking auth.ts' },
            { type: 'tool_use', name: 'Read', input: { file_path: '/Users/demo/app/src/auth.ts' } },
            { type: 'text', text: 'Found the missing token check in auth.ts.' },
          ],
        },
      }),
    ];
    await fs.writeFile(sessionFile, lines.join('\n'), 'utf8');

    const adapter = new ClaudeCodeAdapter();
    const tasks = await adapter.listTasks(makeCtx(home));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].sessionId, 'sess-claude-001');
    assert.equal(tasks[0].title, 'Fix auth middleware bug');
    assert.equal(tasks[0].model, 'claude-sonnet-4-6');
    assert.equal(tasks[0].usage?.totalTokens, 1500);
    assert.deepEqual(tasks[0].modifiedFiles, ['/Users/demo/app/src/auth.ts']);

    const logs = await adapter.getTaskLogs(tasks[0]);
    assert.equal(logs.length, 4);
    assert.equal(logs[1].kind, 'thinking');
    assert.equal(logs[2].kind, 'tool_call');

    const resume = adapter.buildResumeCommand(tasks[0], 'claude-opus-4-6');
    assert.equal(resume.command, 'claude');
    assert.deepEqual(resume.args, ['--resume', 'sess-claude-001', '--model', 'claude-opus-4-6']);

    const cont = adapter.buildContinueCommand(tasks[0], 'Add unit test', 'claude-opus-4-6');
    assert.deepEqual(cont.args, ['--resume', 'sess-claude-001', '-p', 'Add unit test', '--model', 'claude-opus-4-6']);
  });
});

test('CodexCliAdapter parses rollout JSONL sessions and builds resume/exec commands', async () => {
  await withTempHome(async (home) => {
    const dir = path.join(home, '.codex', 'sessions', '2026', '12', '23');
    await fs.mkdir(dir, { recursive: true });
    const rows = [
      JSON.stringify({
        timestamp: '2026-12-23T09:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-xyz-9', cwd: '/repo/service' },
      }),
      JSON.stringify({
        timestamp: '2026-12-23T09:00:01.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        timestamp: '2026-12-23T09:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Optimize SQL query planner' },
      }),
      JSON.stringify({
        timestamp: '2026-12-23T09:00:04.000Z',
        type: 'response_item',
        payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"pytest"}' },
      }),
    ];
    await fs.writeFile(path.join(dir, 'rollout-2026-12-23.jsonl'), rows.join('\n'), 'utf8');

    const adapter = new CodexCliAdapter();
    const tasks = await adapter.listTasks(makeCtx(home));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].sessionId, 'codex-xyz-9');
    assert.equal(tasks[0].model, 'gpt-5.3-codex');
    assert.equal(tasks[0].cwd, '/repo/service');

    const resume = adapter.buildResumeCommand(tasks[0], 'o3');
    assert.deepEqual(resume.args, ['resume', 'codex-xyz-9', '-m', 'o3']);
  });
});

test('AntigravityAdapter and GeminiCliAdapter parse real transcript formats', async () => {
  await withTempHome(async (home) => {
    const agyLogDir = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      'conv-agy-123',
      '.system_generated',
      'logs',
    );
    await fs.mkdir(agyLogDir, { recursive: true });
    await fs.writeFile(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-23T12:00:00Z',
          content: 'Build VS Code extension',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-23T12:00:02Z',
          model: 'gemini-3-pro',
          input_tokens: 500,
          output_tokens: 200,
          thinking: 'Designing adapters',
          response: 'Starting implementation.',
          tool_calls: [{ name: 'write_file', arguments: { Path: '/tmp/demo/index.ts' } }],
        }),
      ].join('\n'),
      'utf8',
    );

    const gemChatDir = path.join(home, '.gemini', 'tmp', 'projhash1', 'chats');
    await fs.mkdir(gemChatDir, { recursive: true });
    await fs.writeFile(
      path.join(gemChatDir, 'session-gem-1.json'),
      JSON.stringify({
        sessionId: 'gem-1',
        startTime: '2026-12-23T11:00:00Z',
        lastUpdated: '2026-12-23T11:05:00Z',
        messages: [
          { type: 'user', content: 'Refactor API client', timestamp: '2026-12-23T11:00:00Z' },
          { type: 'gemini', model: 'gemini-2.5-pro', content: 'Done!', timestamp: '2026-12-23T11:05:00Z' },
        ],
      }),
      'utf8',
    );

    const agy = new AntigravityAdapter();
    const agyTasks = await agy.listTasks(makeCtx(home));
    assert.equal(agyTasks.length, 1);
    assert.equal(agyTasks[0].title, 'Build VS Code extension');
    assert.equal(agyTasks[0].model, 'gemini-3-pro');

    const gem = new GeminiCliAdapter();
    const gemTasks = await gem.listTasks(makeCtx(home));
    assert.equal(gemTasks.length, 1);
    assert.equal(gemTasks[0].title, 'Refactor API client');
    assert.equal(gemTasks[0].model, 'gemini-2.5-pro');
  });
});

test('Antigravity and ClaudeCode adapters link sub-agent sessions to their parent conversation', async () => {
  await withTempHome(async (home) => {
    const parentId = '11111111-1111-1111-1111-111111111111';
    const childId = '22222222-2222-2222-2222-222222222222';
    const parentDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', parentId, '.system_generated', 'logs');
    const childDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    await fs.mkdir(parentDir, { recursive: true });
    await fs.mkdir(childDir, { recursive: true });

    await fs.writeFile(
      path.join(parentDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-23T12:00:00Z',
          content: '<USER_REQUEST>\nSubmit expense report\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-23T12:00:02Z',
          tool_calls: [{ name: 'invoke_subagent', arguments: { Role: 'Wiki Researcher', TypeName: 'research' } }],
        }),
        JSON.stringify({
          type: 'GENERIC',
          created_at: '2026-12-23T12:00:03Z',
          content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
        }),
      ].join('\n'),
    );

    await fs.writeFile(
      path.join(childDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          created_at: '2026-12-23T12:00:03Z',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T12:00:03Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Fetch policy page\n</SYSTEM_MESSAGE>`,
        }),
      ].join('\n'),
    );

    const agyTasks = await new AntigravityAdapter().listTasks(makeCtx(home));
    const parent = agyTasks.find((t) => t.sessionId === parentId);
    const child = agyTasks.find((t) => t.sessionId === childId);
    assert.ok(parent);
    assert.ok(child);
    assert.equal(parent.title, 'Submit expense report');
    assert.equal(parent.isSubagent, undefined);
    assert.equal(child.isSubagent, true);
    assert.equal(child.parentSessionId, parentId);
    assert.equal(child.parentTaskId, parent.id);
    assert.equal(child.subagentRole, 'Wiki Researcher');

    // Claude Code sidechain sub-agent
    const ccDir = path.join(home, '.claude', 'projects', '-demo');
    await fs.mkdir(ccDir, { recursive: true });
    await fs.writeFile(
      path.join(ccDir, 'main-cc.jsonl'),
      JSON.stringify({ type: 'user', sessionId: 'main-cc', message: { role: 'user', content: 'Main Claude task' } }),
    );
    await fs.writeFile(
      path.join(ccDir, 'agent-sub1.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'main-cc',
        agentId: 'agent-sub1',
        isSidechain: true,
        message: { role: 'user', content: 'Explore auth files' },
      }),
    );

    const ccTasks = await new ClaudeCodeAdapter().listTasks(makeCtx(home));
    const ccParent = ccTasks.find((t) => t.sessionId === 'main-cc');
    const ccChild = ccTasks.find((t) => t.sessionId === 'agent-sub1');
    assert.ok(ccParent);
    assert.ok(ccChild);
    assert.equal(ccChild.isSubagent, true);
    assert.equal(ccChild.parentTaskId, ccParent.id);
  });
});

test('OpenCode, Aider, Cursor, Cline/Roo, Copilot, and CustomCli adapters parse sessions', async () => {
  await withTempHome(async (home) => {
    // OpenCode
    const ocSess = path.join(home, '.local', 'share', 'opencode', 'storage', 'session', 'proj1');
    const ocMsg = path.join(home, '.local', 'share', 'opencode', 'storage', 'message', 'oc-1');
    const ocPart = path.join(home, '.local', 'share', 'opencode', 'storage', 'part', 'm-1');
    await fs.mkdir(ocSess, { recursive: true });
    await fs.mkdir(ocMsg, { recursive: true });
    await fs.mkdir(ocPart, { recursive: true });
    await fs.writeFile(path.join(ocSess, 'oc-1.json'), JSON.stringify({ id: 'oc-1', title: 'OpenCode refactor', directory: '/repo' }));
    await fs.writeFile(path.join(ocMsg, 'm-1.json'), JSON.stringify({ id: 'm-1', role: 'user', providerID: 'anthropic', modelID: 'claude-sonnet-4-6', time: { created: Date.now() } }));
    await fs.writeFile(path.join(ocPart, 'p-1.json'), JSON.stringify({ id: 'p-1', type: 'text', text: 'Clean up routes' }));

    // Aider
    const ws = path.join(home, 'my-workspace');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(
      path.join(ws, '.aider.chat.history.md'),
      '# aider chat started at 2026-12-23 10:00:00\n\n#### Add dark mode toggle\n\nI updated CSS variables for dark mode.\n',
    );

    // Cursor transcript
    const cursorDir = path.join(home, '.cursor', 'projects', 'demo', 'agent-transcripts');
    await fs.mkdir(cursorDir, { recursive: true });
    await fs.writeFile(
      path.join(cursorDir, 'cur-1.txt'),
      'user: Build dashboard table\nassistant: Created table component.\n',
    );

    // Custom CLI
    const customDir = path.join(home, '.my-agent', 'logs');
    await fs.mkdir(customDir, { recursive: true });
    await fs.writeFile(
      path.join(customDir, 'job-42.jsonl'),
      JSON.stringify({ role: 'user', content: 'Deploy staging service', model: 'custom-v1' }),
    );

    const ocTasks = await new OpenCodeAdapter().listTasks(makeCtx(home));
    assert.equal(ocTasks.length, 1);
    assert.equal(ocTasks[0].title, 'OpenCode refactor');

    const aiderTasks = await new AiderAdapter().listTasks(makeCtx(home, [ws]));
    assert.equal(aiderTasks.length, 1);
    assert.equal(aiderTasks[0].title, 'Add dark mode toggle');

    const cursorTasks = await new CursorIdeAdapter().listTasks(makeCtx(home));
    assert.equal(cursorTasks.length, 1);
    assert.equal(cursorTasks[0].title, 'Build dashboard table');

    const customAdapter = new CustomCliAdapter({
      id: 'my-agent',
      name: 'My Agent',
      sessionsDir: '~/.my-agent/logs',
      cliCommand: 'my-agent',
      resumeArgsTemplate: 'attach {{sessionId}}',
      modelFlag: '--llm',
      models: ['custom-v1', 'custom-v2'],
    });
    const customTasks = await customAdapter.listTasks(makeCtx(home));
    assert.equal(customTasks.length, 1);
    assert.equal(customTasks[0].title, 'Deploy staging service');
    const customResume = customAdapter.buildResumeCommand(customTasks[0], 'custom-v2');
    assert.deepEqual(customResume.args, ['attach', 'job-42', '--llm', 'custom-v2']);

    // Verify IDE adapters instantiate and handle missing folders gracefully
    assert.deepEqual(await new ClineRooAdapter().listTasks(makeCtx(home)), []);
    assert.deepEqual(await new CopilotChatAdapter().listTasks(makeCtx(home)), []);
  });
});

test('Model discovery parsing, native config sync (JSON/TOML/YAML), and custom agentModels merge', async () => {
  const sampleAgyOut = [
    '\r⠋ Fetching available models...\r⠙ Fetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-hydrogen-xhigh       Gemini Hydrogen (XHigh)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  ].join('\n');
  const parsedModels = parseAgyModelsOutput(sampleAgyOut);
  assert.equal(parsedModels.length, 3);
  assert.equal(parsedModels[0].id, 'gemini-4-neon-high');
  assert.equal(parsedModels[0].label, 'Gemini Neon (High)');
  assert.equal(parsedModels[2].provider, 'Anthropic');

  await withTempHome(async (home) => {
    const agy = new AntigravityAdapter();
    await agy.writeNativeDefaultModel('gemini-4-neon-high', home);
    const agyCfg = await agy.readNativeConfig(home);
    assert.equal(agyCfg.model, 'Gemini Neon (High)');

    const cc = new ClaudeCodeAdapter();
    await cc.writeNativeDefaultModel('claude-opus-4-6', home);
    assert.equal((await cc.readNativeConfig(home)).model, 'claude-opus-4-6');

    const codex = new CodexCliAdapter();
    await codex.writeNativeDefaultModel('o3', home);
    assert.equal((await codex.readNativeConfig(home)).model, 'o3');

    const aider = new AiderAdapter();
    await aider.writeNativeDefaultModel('deepseek/deepseek-reasoner', home);
    assert.equal((await aider.readNativeConfig(home)).model, 'deepseek/deepseek-reasoner');

    const registry = createDefaultAdapterRegistry();
    const infos = await registry.listAgentInfos({
      homeDir: home,
      customAgentModels: {
        'claude-code': [{ id: 'my-internal-claude', label: 'Internal Claude' }],
      },
    });
    const ccInfo = infos.find((a) => a.id === 'claude-code');
    assert.ok(ccInfo);
    assert.equal(ccInfo.configuredModel, 'claude-opus-4-6');
    assert.equal(ccInfo.defaultModel, 'claude-opus-4-6');
    assert.equal(ccInfo.availableModels[0].id, 'my-internal-claude');
  });
});

test('TraeCliAdapter discovers sessions, session_index titles, models_cache efforts/variants, and native traecli.toml', async () => {
  await withTempHome(async (home) => {
    const cliDir = path.join(home, '.trae', 'cli');
    const sessDir = path.join(cliDir, 'sessions', '2026', '12', '09');
    await fs.mkdir(sessDir, { recursive: true });

    await fs.writeFile(
      path.join(cliDir, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'Kuka-T',
            visibility: 'list',
            supported_reasoning_levels: [],
            business_metadata: { variants: { standard_key: 'Kuka-T__dev', max_key: 'Kuka-T__max' } },
          },
          {
            slug: 'GLM-5.4',
            visibility: 'list',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'xhigh' }],
            business_metadata: { variants: { standard_key: 'glm__dev', max_key: 'glm__max' } },
          },
          {
            slug: 'Hidden-Model',
            visibility: 'hide',
            supported_reasoning_levels: [],
          },
        ],
      }),
    );

    await fs.writeFile(
      path.join(cliDir, 'session_index.jsonl'),
      JSON.stringify({ id: 'trae-sess-1', thread_name: 'SP16 通信分析可视化', updated_at: '2026-12-09T10:00:00Z' }),
    );

    await fs.writeFile(
      path.join(sessDir, 'rollout-trae-1.jsonl'),
      [
        JSON.stringify({ timestamp: '2026-12-09T09:00:00Z', type: 'session_meta', payload: { id: 'trae-sess-1', cwd: '/Users/dev/agents' } }),
        JSON.stringify({ timestamp: '2026-12-09T09:00:01Z', type: 'turn_context', payload: { model: 'Kuka-T' } }),
        JSON.stringify({ timestamp: '2026-12-09T09:00:02Z', type: 'event_msg', payload: { type: 'user_message', message: 'Analyze GPU topology' } }),
        JSON.stringify({ timestamp: '2026-12-09T09:00:05Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Done analyzing topology.' } }),
      ].join('\n'),
    );

    const adapter = new TraeCliAdapter();
    const models = await adapter.discoverModels(home);
    assert.equal(models.length, 2);
    assert.deepEqual(models[0].supportedEfforts, []);
    assert.deepEqual(models[0].supportedVariants, ['standard', 'max']);
    assert.deepEqual(models[1].supportedEfforts, ['low', 'high', 'xhigh']);

    await adapter.writeNativeDefaultModel('GLM-5.4', home);
    assert.equal((await adapter.readNativeConfig(home)).model, 'GLM-5.4');

    const tasks = await adapter.listTasks(makeCtx(home));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].title, 'SP16 通信分析可视化');
    assert.equal(tasks[0].model, 'Kuka-T');
    assert.equal(tasks[0].cwd, '/Users/dev/agents');

    const resume = adapter.buildResumeCommand(tasks[0], 'GLM-5.4', {
      effort: 'xhigh',
      variant: 'max',
      sandbox: 'workspace-write',
      mode: 'on-request',
    });
    assert.equal(resume.command, 'traecli');
    assert.deepEqual(resume.args, [
      'resume',
      'trae-sess-1',
      '-m',
      'GLM-5.4',
      '-c',
      'model_reasoning_effort="xhigh"',
      '-c',
      'model_backend_variant="max"',
      '-s',
      'workspace-write',
      '-a',
      'on-request',
    ]);
  });
});
