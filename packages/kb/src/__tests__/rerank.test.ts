/*
 * 判据（2026-12-06）：候选集内 IDF 重排要真的把"更匹配"的候选抬上来，而不是碰巧。
 *
 * 三条：
 *   ① 两条候选，A 覆盖查询里的区分性词、B 只覆盖"到处都是"的词 → 重排后 A 在前
 *   ② 重排**不改变候选集合**（长度与 id 集合一致）—— 它只排序，所以不会让本来能找到的找不到
 *   ③ 只有一条候选时原样返回（不做无意义的重排）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-rerank-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup('rerank/test');
const target = engine.addMemoryMaintained(g.id, 'fact', '伽阿-042 构建 超时', '伽阿-042：构建超时，已记录第 3 种处理办法。');
const noise = engine.addMemoryMaintained(g.id, 'fact', '某个项目 处理 办法', '那个项目大概怎么处理比较好，记录一条。');

const base = engine.query('伽阿号042 那个项目超时怎么处理');

test('① 覆盖区分性词的候选被抬到前面', () => {
  const reranked = engine.rerankByLocalIdf('伽阿号042 那个项目超时怎么处理', base);
  const ids = reranked.nodes.map((n) => n.id);
  assert.ok(ids.indexOf(target.id) < ids.indexOf(noise.id), '伽阿-042 那条应当排在泛化条目之前');
});

test('② 重排不改候选集合（只排序）', () => {
  const before = base.nodes.map((n) => n.id).sort();
  const after = engine.rerankByLocalIdf('伽阿号042 那个项目超时怎么处理', base).nodes.map((n) => n.id).sort();
  assert.deepEqual(after, before);
});

test('③ 只有一条候选时原样返回', () => {
  const one = { ...base, nodes: base.nodes.slice(0, 1), traces: base.traces.slice(0, 1) };
  const out = engine.rerankByLocalIdf('随便问一句', one);
  assert.deepEqual(out.nodes.map((n) => n.id), one.nodes.map((n) => n.id));
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
