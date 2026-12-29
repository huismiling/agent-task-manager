import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveTitle,
  isInternalHelperText,
  needsSmartTitle,
  sanitizeGeneratedTitle,
  TITLE_GEN_MARKER,
} from '../packages/core/dist/index.js';

test('deriveTitle cleans handoff boilerplate immediately into readable title', () => {
  const handoffPrompt =
    'Please read the full task handoff context at /var/folders/1m/abc/T/handoff-123.md and continue the task. Summary: Take over task "构建sp16并行通信方案对比可视化" from TRAE CLI (session 01a258fc). Workspace: /Users/dev/app. Next instruction: 优化图表渲染性能';
  const derived = deriveTitle(handoffPrompt);
  assert.equal(derived, '构建sp16并行通信方案对比可视化 — 优化图表渲染性能');
  assert.ok(!derived.includes('/var/folders'));
});

test('sanitizeGeneratedTitle strips quotes, prefixes, logs, and rejects errors', () => {
  assert.equal(sanitizeGeneratedTitle('标题：「sp16通信对比图表优化」。'), '「sp16通信对比图表优化」');
  assert.equal(sanitizeGeneratedTitle('  "SP16 通信图表优化"  '), 'SP16 通信图表优化');
  assert.equal(
    sanitizeGeneratedTitle('2026-12-24T10:00:00Z INFO starting...\nsp16通信对比图表优化'),
    'sp16通信对比图表优化',
  );
  assert.equal(sanitizeGeneratedTitle('Error: Failed to refresh token'), null);
  assert.equal(sanitizeGeneratedTitle(''), null);
});

test('needsSmartTitle detects handoff, URL/path, long, and generic titles, while skipping short clean ones', () => {
  const base = {
    id: 'local::antigravity::1',
    sessionId: '1',
    adapterId: 'antigravity',
    agentName: 'Antigravity',
    agentCategory: 'cli',
    hostId: 'local',
    hostName: 'Local',
    hostKind: 'local',
    status: 'idle',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    capabilities: {
      canResumeInteractive: true,
      canContinueHeadless: true,
      canSwitchModel: true,
      canStopProcess: true,
      canReceiveHandoff: true,
    },
  };

  assert.equal(needsSmartTitle({ ...base, title: 'Please read the full task handoff context at /tmp/a.md' }), true);
  assert.equal(needsSmartTitle({ ...base, title: '根据这个链接 https://wiki.example.com/123 提一个流程' }), true);
  assert.equal(needsSmartTitle({ ...base, title: 'Antigravity 62875d2e' }), true);
  assert.equal(needsSmartTitle({ ...base, title: 'sp16通信对比图表优化' }), false);
  assert.equal(needsSmartTitle({ ...base, title: '很长的子任务标题不需要重复调用小模型起名因为是subagent', isSubagent: true }), false);
});

test('isInternalHelperText recognizes title generation helper marker', () => {
  assert.equal(isInternalHelperText(`${TITLE_GEN_MARKER} Summarize this task`), true);
  assert.equal(isInternalHelperText('Normal user prompt'), false);
});
