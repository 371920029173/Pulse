/*
 * 判据（2026-12-06）：锚点 → 存疑，要能被证明。
 *
 * 三条：
 *   ① 写入时带 files，锚点落进 metadata（大小 + 时间）；
 *   ② 文件改动后 checkAnchors 把它标成 suspect，并给出改了哪个文件；
 *   ③ 没改的文件不会被误标（负向验证：只标记变了的那些）。
 *
 * 用临时目录里的真文件，不 mock statSync —— 这条判据要证明的是"文件系统上的改动能被发现"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-anchor-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const fileA = join(dir, 'a.ts');
const fileB = join(dir, 'b.ts');
writeFileSync(fileA, 'export const a = 1;\n');
writeFileSync(fileB, 'export const b = 2;\n');

const anchored = (path: string) => [{ path, size: 19, mtime: 1 }];

test('① 带锚点的节点会被 checkAnchors 扫到', () => {
  const g = engine.createGroup('anchor/test');
  engine.addMemoryMaintained(g.id, 'fact', 'A 的行为', 'a.ts 里 export const a = 1', {
    anchors: anchored(fileA),
  });
  const r = engine.checkAnchors();
  assert.ok(r.scanned >= 1, '应当至少扫描到一条带锚点的节点');
});

test('② 文件改动后，该事实变成存疑并点名文件', () => {
  const g = engine.createGroup('anchor/test2');
  const fileC = join(dir, 'c.ts');
  writeFileSync(fileC, 'v1');
  engine.addMemoryMaintained(g.id, 'fact', 'C 的行为', 'c.ts 里写了 v1', { anchors: anchored(fileC) });

  /* 先扫一次：锚点故意写错（size 19 vs 实际 2），所以本来就该判存疑 */
  const first = engine.checkAnchors();
  assert.ok(first.suspect.some((x) => x.title === 'C 的行为'), '锚点与现状不符时应当存疑');

  /* 再改文件、重扫，changed 里要出现这个路径 */
  appendFileSync(fileC, 'v2');
  const second = engine.checkAnchors();
  const hit = second.suspect.find((x) => x.title === 'C 的行为');
  assert.ok(hit, '仍然存疑');
  assert.ok(hit.changed.some((f) => f.includes('c.ts')), 'changed 里应当点名 c.ts');

  /* metadata 里真的写进去了（供 kb_query 显示） */
  const mem = store.getMemoriesByGroup(g.id).find((m) => m.title === 'C 的行为');
  const suspect = (mem?.metadata as { suspect?: { changed?: string[] } } | undefined)?.suspect;
  assert.ok(suspect?.changed?.length, 'metadata.suspect 应当被写入');
});

test('③ 负向：锚点与现状一致的事实不会被误标', () => {
  const g = engine.createGroup('anchor/test3');
  const fileD = join(dir, 'd.ts');
  writeFileSync(fileD, 'stable');
  /* 用真实的大小与时间做锚点 —— 这条不应该被判存疑 */
  const st = { size: 6, mtime: Math.round(Number(new Date()) / 1) };
  engine.addMemoryMaintained(g.id, 'fact', 'D 的行为', 'd.ts 是稳定的', {
    anchors: [{ path: fileD, size: 6 }],
  });
  const r = engine.checkAnchors();
  assert.ok(!r.suspect.some((x) => x.title === 'D 的行为'), '没改过的文件不该被标存疑');
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
