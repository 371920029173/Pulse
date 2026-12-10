/*
 * 判据：自己会话库里的节点，kb_get 必须读得到（子代理审计第 ② 条）。
 *
 * 这条曾经是坏的：kb_upsert 写完返回 [Node: N1]，kb_get N1 → "Memory not found"，
 * 因为它只查全局 store。写完即不可读，等于记忆只进不出。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '@she/kb';
import { createKBTools } from '../kb-tools.js';

const stores: KBStore[] = [];
const mkEngine = (dir: string, name: string): GroupKBEngine => {
  const dbPath = join(dir, name);
  const store = new KBStore(dbPath);
  stores.push(store);
  return new GroupKBEngine(store, {
    dbPath, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
    activationBudget: 100, boostOnAccess: 1.5,
    pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
  });
};

const dir = mkdtempSync(join(tmpdir(), 'she-get-'));
const globalEngine = mkEngine(dir, 'global.sqlite');
const sessionEngine = mkEngine(dir, 'session.sqlite');

test('会话库里的节点，kb_get 能按 id 读到（会话优先）', async () => {
  const tools = createKBTools(globalEngine, { sessionEngine });
  const out = await tools.execute('kb_upsert', { groupName: 'g', title: '会话内节点', content: '内容' });
  const id = /\[Node: ([^\],]+)/.exec(out)?.[1];
  assert.ok(id, 'upsert 应当返回节点 id：' + out.slice(0, 120));

  const got = await tools.execute('kb_get', { id });
  assert.ok(!got.startsWith('Error:'), 'kb_get 不该报错，实际：' + got.slice(0, 120));
  assert.ok(got.includes('会话内节点'), '应当读回标题');
});

test('全局库里的节点 kb_get 照样读得到（退回全局）', async () => {
  const g = globalEngine.createGroup('gg');
  const mem = globalEngine.addMemoryMaintained(g.id, 'fact', '全局节点', '内容');
  const tools = createKBTools(globalEngine, { sessionEngine });
  const got = await tools.execute('kb_get', { id: mem.id });
  assert.ok(got.includes('全局节点'), '应当读回全局节点');
});

test.after(() => {
  for (const s0 of stores) { try { s0.close(); } catch { /* 已关 */ } }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
});
