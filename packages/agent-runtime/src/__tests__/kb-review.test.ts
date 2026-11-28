/*
 * 判据（2026-11-27）：四态复核。
 * 用仓库既有写法：真实 KBStore + GroupKBEngine（见 kb-governance.test.ts），不是替身 ——
 * 这里要验的正是"状态真的写进库、真的从库读回来"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, reviewOf } from '@she/kb';
import { createKBTools } from '../kb-tools.js';

const dir = mkdtempSync(join(tmpdir(), 'she-review-'));
const store = new KBStore(join(dir, 'kb.sqlite'));
const engine = new GroupKBEngine(store, {
  dbPath: join(dir, 'kb.sqlite'),
  maxChildrenBeforeSplit: 12,
  activationBudget: 100,
  boostOnAccess: 1.5,
  dormancyThresholdDays: 30,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});
const tools = createKBTools(engine);
const group = engine.createGroup('project/review');
const mk = (title: string, content = 'c', kind: 'fact' | 'preference' | 'text' = 'fact') => engine.addMemoryMaintained(group.id, kind, title, content);

test('四态都能写、能读回来；refuted 不写 note 会被拒', async () => {
  for (const state of ['confirmed', 'unverified', 'not_applicable'] as const) {
    const node = mk(`t-${state}`);
    const out = await tools.execute('kb_review', { nodeId: node.id, state });
    assert.match(String(out), /已记录/, `${state}: ${out}`);
    assert.equal(reviewOf(store.getMemory(node.id)!).state, state);
  }

  const n = mk('t-refute', '旧结论');
  const refused = await tools.execute('kb_review', { nodeId: n.id, state: 'refuted' });
  assert.match(String(refused), /必须写 note/, `refuted 缺 note 必须被拒：${refused}`);

  const ok = await tools.execute('kb_review', { nodeId: n.id, state: 'refuted', note: '现在的窗口是 1M' });
  assert.match(String(ok), /不成立/);
  assert.equal(reviewOf(store.getMemory(n.id)!).note, '现在的窗口是 1M');
});

test('kb_query：每行带复核态，refuted 给警告行，not_applicable 不印"未复核"', async () => {
  const oldFact = mk('窗口按 128k 判断', '旧的分析');
  await tools.execute('kb_review', { nodeId: oldFact.id, state: 'refuted', note: '实际是 1M' });
  const pref = mk('用户偏好：中文答复', '偏好', 'preference');
  await tools.execute('kb_review', { nodeId: pref.id, state: 'not_applicable' });

  const out = String(await tools.execute('kb_query', { query: '窗口 偏好', limit: 10 }));
  assert.match(out, /已复核/, out.slice(0, 400));
  assert.match(out, /⚠ 复核结论：\*\*不成立\*\*/, `refuted 必须有警告行：${out.slice(0, 600)}`);
  assert.match(out, /无需复核/, 'not_applicable 要标出来');
  const prefLine = out.split('\n').find((l) => l.includes('用户偏好')) ?? '';
  assert.doesNotMatch(prefLine, /未复核/, `not_applicable 不该印未复核：${prefLine}`);
});

test('库是笔记不是权威：结果里带判定规则', async () => {
  mk('随便一条', 'x');
  const out = String(await tools.execute('kb_query', { query: '随便' }));
  assert.match(out, /当时的观察/, '必须说明库是笔记不是权威');
  assert.match(out, /kb_edit|kb_retire/, '要给出冲突时的去路');
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
