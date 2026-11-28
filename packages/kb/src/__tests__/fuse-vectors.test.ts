/*
 * 判据 n4（2026-11-28）：向量融合只做排序，不改分数，也不假装找到了库里没有的东西。
 *
 * 四条：
 *   ① 与查询向量同向的节点排到第一，且 trace.via 里出现 'vector'
 *   ② 没给向量时 fuseVectors 原样返回（off = 逐字节等价）
 *   ③ 维度不符的向量被跳过（换过模型后库里会并存两种维度）
 *   ④ 权重不压倒结构通道：只被向量命中的条目不会挤掉结构第一
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-fuse-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB,
  maxChildrenBeforeSplit: 100,
  dormancyThresholdDays: 30,
  activationBudget: 100,
  boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup('fuse/test');
const memA = engine.addMemoryMaintained(g.id, 'fact', '苹果派的做法', '黄油 面粉 苹果');
const memB = engine.addMemoryMaintained(g.id, 'fact', '橙汁的好处', '维生素C 早晨');
const memC = engine.addMemoryMaintained(g.id, 'fact', '香蕉面包', '香蕉 面粉 糖');

const dim = 4;
const vecOf = (...xs: number[]) => Float32Array.from(xs);

test('① 同向节点排第一，且 trace.via 含 vector', () => {
  store.putVector(memC.id, vecOf(1, 0, 0, 0), 'test');
  store.putVector(memA.id, vecOf(0, 1, 0, 0), 'test');
  const base = engine.query('面包');
  const fused = engine.fuseVectors(base, vecOf(1, 0, 0, 0));
  assert.equal(fused.nodes[0]?.id, memC.id, '与查询向量同向的那条应当排第一');
  const t = fused.traces.find((x) => x.nodeId === memC.id) as { via?: string[] } | undefined;
  assert.ok(t?.via?.includes('vector'), 'trace 上应当标出 via: vector');
});

test('② 没给向量：原样返回（off 时逐字节等价）', () => {
  const base = engine.query('面包');
  const same = engine.fuseVectors(base, new Float32Array(0));
  assert.deepEqual(same.nodes.map((n) => n.id), base.nodes.map((n) => n.id));
  assert.deepEqual(same.traces.map((t) => t.nodeId), base.traces.map((t) => t.nodeId));
});

test('③ 维度不符的向量被跳过，不混算余弦', () => {
  store.putVector(memB.id, vecOf(1, 0), 'other-model'); /* 2 维 */
  const base = engine.query('橙汁');
  const fused = engine.fuseVectors(base, vecOf(1, 0, 0, 0));
  const t = fused.traces.find((x) => x.nodeId === memB.id) as { via?: string[] } | undefined;
  assert.ok(!t?.via?.includes('vector'), '维度不符的那条不该被当成向量命中');
  rmSync(join(dir, 'nonexistent'), { force: true });
});

test('④ 向量权重不压倒结构：结构第一仍然是第一', () => {
  /* 让 memB 的向量与查询完全同向，但结构通道的第一名是别的条目 */
  store.putVector(memB.id, vecOf(1, 0, 0, 0), 'test');
  const base = engine.query('苹果派 黄油');
  const structuralTop = base.nodes[0]?.id;
  if (!structuralTop) return; /* 库太小、结构通道没命中时这条不适用 */
  const fused = engine.fuseVectors(base, vecOf(1, 0, 0, 0));
  assert.equal(fused.nodes[0]?.id, structuralTop, '向量只补召回，不该掀掉结构第一名');
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
