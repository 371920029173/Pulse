/*
 * 判据（2026-12-10）：**一个 chat 一个库** —— 写入也要落在会话库，不能漏到全局。
 *
 * 只验读不验写等于没验：kb_query 走会话库、kb_upsert 却写全局，那"一个会话一个库"是假的，
 * 而且症状会延迟到下一个会话才出现（记忆串味）。所以这两条必须一起钉。
 *
 *   ④ 默认 kb_upsert → 落会话库，全局库**查不到**
 *   ⑤ scope:'global' → 落全局库（跨会话可见的唯一入口）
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

const dir = mkdtempSync(join(tmpdir(), 'she-onekb-'));
const globalEngine = mkEngine(dir, 'global.sqlite');
const sessionEngine = mkEngine(dir, 'session.sqlite');

test('④ 默认写入落会话库，全局库查不到（否则"一个会话一个库"是假的）', async () => {
  const tools = createKBTools(globalEngine, { sessionEngine });
  await tools.execute('kb_upsert', {
    groupName: 'g',
    title: '这条只属于本会话',
    content: '本会话内的事实。',
  });

  /* 会话库读得到 */
  const inSession = await tools.execute('kb_query', { query: '只属于本会话' });
  assert.ok(inSession.includes('这条只属于本会话'), '会话库应当能查到');

  /* 全局库读不到 —— 换掉 sessionEngine 就是"另一个会话"的视角 */
  const otherChat = createKBTools(globalEngine, {});
  const inGlobal = await otherChat.execute('kb_query', { query: '只属于本会话' });
  assert.ok(!inGlobal.includes('这条只属于本会话'), '全局库不该有它，实际：' + inGlobal.slice(0, 160));
});

test('⑤ scope:global 才写全局库（跨会话可见的唯一入口）', async () => {
  const tools = createKBTools(globalEngine, { sessionEngine });
  await tools.execute('kb_upsert', {
    groupName: 'g',
    title: '这条要跨会话可见',
    content: '全局事实。',
    scope: 'global',
  });

  const otherChat = createKBTools(globalEngine, {});
  const inGlobal = await otherChat.execute('kb_query', { query: '跨会话可见' });
  assert.ok(inGlobal.includes('这条要跨会话可见'), '全局库应当能查到，实际：' + inGlobal.slice(0, 160));
});

test.after(() => {
  for (const s0 of stores) { try { s0.close(); } catch { /* 已关 */ } }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
});
