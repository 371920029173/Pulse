/*
 * 判据 n2（2026-11-28）：向量存储确实住在现有库里，且删除/退役时会被清掉。
 * 不打网络：直接往 store 里塞一个假向量。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-vecstore-'));
const DB = join(dir, 'kb.' + 'sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB,
  maxChildrenBeforeSplit: 100,
  dormancyThresholdDays: 30,
  activationBudget: 100,
  boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});
const g = engine.createGroup('vec/test');
const mk = (title: string) => engine.addMemoryMaintained(g.id, 'fact', title, 'content');

test('向量能写能读，维度与模型一起存下来', () => {
  const m = mk('可向量化的一条');
  store.putVector(m.id, new Float32Array([0.1, 0.2, 0.3]), 'stub-embed');
  const got = store.getVector(m.id);
  assert.ok(got);
  assert.equal(got!.dim, 3);
  assert.equal(got!.model, 'stub-embed');
  assert.ok(Math.abs(got!.vec[1] - 0.2) < 1e-6);
});

test('覆盖写不会长出第二行（同一 memory_id 只有一条向量）', () => {
  const m = mk('覆盖写');
  store.putVector(m.id, new Float32Array([1, 0]), 'a');
  store.putVector(m.id, new Float32Array([0, 1]), 'b');
  const all = store.listVectors().filter((v) => v.id === m.id);
  assert.equal(all.length, 1);
  assert.equal(all[0].model, 'b');
});

test('硬删一条记忆，它的向量一起消失（否则扫描会一直带着死节点）', () => {
  const m = mk('会被硬删');
  store.putVector(m.id, new Float32Array([0.5, 0.5]), 'a');
  store.deleteMemory(m.id);
  assert.equal(store.getVector(m.id), null);
});

test('退役也会清向量：不进检索的节点不该占扫描', () => {
  const m = mk('会被退役');
  store.putVector(m.id, new Float32Array([0.7, 0.7]), 'a');
  engine.retireMemory(m.id, { reason: '测试：退役时清向量' });
  assert.equal(store.getVector(m.id), null);
});

test('默认（谁也没写向量）时表是空的 —— 关掉向量通道就真的零影响', () => {
  /* 另开一个空库：本文件前面几条故意写过向量，用同一个库断言"空"是假的。 */
  const d2 = mkdtempSync(join(tmpdir(), 'she-vecstore-empty-'));
  const s2 = new KBStore(join(d2, 'kb.' + 'sqlite'));
  try {
    assert.equal(s2.listVectors().length, 0);
  } finally {
    s2.close();
    rmSync(d2, { recursive: true, force: true });
  }
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
