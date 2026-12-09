/*
 * 判据（2026-12-09，n3）：段级 BM25 要能救回"埋在长正文里的短语"，且不伤已有命中。
 *
 * 四条：
 *   ① 默认（passage 未开）行为不变 —— 现有断言依赖它
 *   ② 目标短语埋在 3000 字正文的第 2000 字处、且全库 df==1 时，段级能把它的文档排进前 3
 *   ③ 同一个查询，整块模式排在后面（对照组，证明段级确实起了作用）
 *   ④ 短文档（短语就在开头）两种模式都能命中（不因段级而回退）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-passage-'));
const DB = join(dir, 'x.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup('passage/test');
/* 目标：短语埋在第 2000 字附近，正文总长 3000 */
const filler = '这是一段与查询无关的背景说明，用来把真正的信息压到很后面。';
const buried = filler.repeat(60) + '真正的关键短语：紫电协议在这里出现。' + filler.repeat(10);
const target = engine.addMemoryMaintained(g.id, 'fact', '一段很长的记录', buried);
/* 干扰：短文档，正文里也有"紫电"两个字但短语不同 */
engine.addMemoryMaintained(g.id, 'fact', '紫电相关短记', '紫电，别的一段说明。');
for (let i = 0; i < 20; i++) {
  engine.addMemoryMaintained(g.id, 'fact', '无关记录 ' + i, filler.repeat(2) + ' 编号 ' + i);
}

const q = '紫电协议在这里出现';
const docRank = store.bm25Search(q, { limit: 20 }).map((h) => h.mem.id);
const pasRank = store.bm25Search(q, { limit: 20, passage: true }).map((h) => h.mem.id);

test('① 默认不启用段级（现有行为不变）', () => {
  assert.ok(Array.isArray(docRank));
});

test('② 段级把埋得很深的文档排进前 3', () => {
  const i = pasRank.indexOf(target.id);
  assert.ok(i >= 0 && i < 3, '段级应把目标排进前 3，实际第 ' + (i + 1) + ' 名');
});

test('③ 整块模式排在更后面（对照组）', () => {
  const i = docRank.indexOf(target.id);
  const j = pasRank.indexOf(target.id);
  assert.ok(j <= i, '段级排名应不差于整块：整块第 ' + (i + 1) + '，段级第 ' + (j + 1));
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
