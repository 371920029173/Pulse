/*
 * 判据 n6（2026-11-28）：目录卡 —— 模型"不知道库里有啥"的那一半。
 * 只放形状（组数/条数/最大的几组），不放内容；不超过 maxChars。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-card-'));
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

test('空库不给目录卡（一条都没有时，说"0 组"是噪声）', () => {
  assert.equal(engine.directoryCard(), '');
});

test('有内容时给组数、条数、最大的几组', () => {
  const big = engine.createGroup('project/big');
  const small = engine.createGroup('project/small');
  for (let i = 0; i < 4; i++) engine.addMemoryMaintained(big.id, 'fact', `大组 ${i}`, 'x');
  engine.addMemoryMaintained(small.id, 'fact', '小组 1', 'y');

  const card = engine.directoryCard();
  assert.match(card, /知识库：2 组 \/ 5 条/);
  assert.match(card, /project\/big（4 条/);
  /* 最大的排前面：big 在 small 之前 */
  assert.ok(card.indexOf('project/big') < card.indexOf('project/small'), card);
});

test('有上限：600 字符以内（它是每轮都要付的成本）', () => {
  for (let g = 0; g < 20; g++) {
    const grp = engine.createGroup(`bulk/g${g}`);
    for (let i = 0; i < 3; i++) engine.addMemoryMaintained(grp.id, 'fact', `n${g}-${i}`, 'z');
  }
  const card = engine.directoryCard(300);
  assert.ok(card.length <= 301, `实际 ${card.length} 字符`);
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
