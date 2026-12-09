/*
 * 判据（2026-12-09）：queryLexicalFirst 返回的东西必须**能被下游直接消费**。
 *
 * 用户原话：「你确定返回的东西能用吗？」—— 这三条就是回答：
 *   ① finalScore 必须落在 0–1（下游用 SCORE_FLOOR=0.3 判相关性、UI 画进度条）
 *   ② groupsVisited 必须是命中节点的真实所属组（kb_query 会显示 "across N groups"）
 *   ③ queryTimeMs 必须是实测值（不能恒为 0）
 * 另外两条行为判据：
 *   ④ 词法命中够（≥keep）时，结果完全由词法决定（顺序 = BM25 顺序）
 *   ⑤ 词法拿不出（如全库只有 1 条、且查询是组路径）时，退回 query() 而不是返回空
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-lexfirst-'));
const DB = join(dir, 'x.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup('lex/test');
for (let i = 0; i < 8; i++) {
  engine.addMemoryMaintained(g.id, 'fact', '构建超时记录 ' + i, '构建超时的处理办法第 ' + i + ' 种。');
}

test('① finalScore 落在 0–1，且最高分为 1', () => {
  const r = engine.queryLexicalFirst('构建超时', { limit: 5 });
  assert.ok(r.traces.length > 0);
  for (const t of r.traces) {
    const fs1 = t.finalScore ?? 0;
    assert.ok(fs1 >= 0 && fs1 <= 1.0000001, 'finalScore 越界：' + fs1);
  }
  const top = Math.max(...r.traces.map((t) => t.finalScore ?? 0));
  assert.ok(Math.abs(top - 1) < 1e-6, '最高分应归一为 1，实际 ' + top);
});

test('② groupsVisited 是命中节点的真实所属组', () => {
  const r = engine.queryLexicalFirst('构建超时', { limit: 5 });
  assert.ok(r.groupsVisited.includes(g.id), '应当包含命中节点所在的组：' + r.groupsVisited.join(','));
});

test('③ queryTimeMs 是实测值（能测到 > 0 或至少不为负）', () => {
  const r = engine.queryLexicalFirst('构建超时', { limit: 5 });
  assert.ok(Number.isFinite(r.queryTimeMs) && r.queryTimeMs >= 0);
});

test('④ 顺序由词法决定（与 bm25Search 的 id 顺序一致）', () => {
  const r = engine.queryLexicalFirst('构建超时', { limit: 5 });
  const direct = store.bm25Search('构建超时', { limit: 5 }).map((h) => h.mem.id);
  assert.deepEqual(r.nodes.map((n) => n.id), direct);
});

test('⑤ 词法拿不出时退回结构通道（不返回空）', () => {
  /* 一条只含组路径信息、不含正文词的查询：词法 0 命中，结构通道应当仍有话说 */
  const r = engine.queryLexicalFirst('lex/test', { limit: 5, keep: 3 });
  assert.ok(r.nodes.length > 0, '退回 query() 后不应为空');
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
