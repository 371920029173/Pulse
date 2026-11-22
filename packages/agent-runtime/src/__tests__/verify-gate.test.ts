/*
 * n3 判据（2026-11-22）：
 *   · 「改了没跑」必须判 drift（major）
 *   · 「改了又跑了」不许误报
 *   · 「刚改完、还没轮到验证」（写是最后一个动作）不记 —— 那一轮可能还没结束
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectDrift } from '../reflection.js';

const goal = '修好构建失败，并让判据拦住"改了没跑"';

test('【关键】改过文件、此后没有任何构建/测试 → drift（major）', () => {
  const r = detectDrift({
    goal,
    actions: [
      { tool: 'shell', args: '{"command":"git status"}' },
      { tool: 'fs_write', args: '{"path":"packages/ui/src/App.tsx"}' },
      { tool: 'fs_read', args: '{"path":"docs/testing.md"}' },
    ],
  });
  const sig = r.signals.find((s) => s.kind === 'edit_unverified');
  assert.ok(sig, `必须报 edit_unverified，实际 ${JSON.stringify(r.signals.map((s) => s.kind))}`);
  assert.equal(r.level, 'drift', 'major 信号应直接判 drift');
});

test('改完又跑了构建 → 不报', () => {
  const r = detectDrift({
    goal,
    actions: [
      { tool: 'fs_write', args: '{"path":"packages/ui/src/App.tsx"}' },
      { tool: 'shell', args: '{"command":"pnpm -C packages/ui build"}' },
    ],
  });
  assert.equal(r.signals.some((s) => s.kind === 'edit_unverified'), false);
});

test('改之前跑过的构建不算数（那验证的是旧代码）', () => {
  const r = detectDrift({
    goal,
    actions: [
      { tool: 'shell', args: '{"command":"pnpm -r build"}' },
      { tool: 'fs_write', args: '{"path":"packages/agent-runtime/src/agent.ts"}' },
      { tool: 'fs_read', args: '{"path":"x"}' },
    ],
  });
  assert.equal(r.signals.some((s) => s.kind === 'edit_unverified'), true,
    '写之后的动作里没有验证命令，就必须报');
});

test('刚改完、写是最后一个动作 → 不记（这一轮可能还没结束）', () => {
  const r = detectDrift({
    goal,
    actions: [
      { tool: 'shell', args: '{"command":"pnpm -r build"}' },
      { tool: 'fs_write', args: '{"path":"packages/agent-runtime/src/agent.ts"}' },
    ],
  });
  assert.equal(r.signals.some((s) => s.kind === 'edit_unverified'), false);
});
