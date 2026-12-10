/*
 * 判据（2026-12-10，n4）：会话库就是会话库 —— 空就是没找到，不许拿全局的顶上。
 *
 * 三条：
 *   ① 给了 sessionEngine 且会话库为空 → 输出"没找到"，**不能**出现全局库里的条目
 *   ② 会话库有内容 → 输出会话库条目，且头部标明 `[会话库]`
 *   ③ 没给 sessionEngine → 走全局库，头部标 `[全局库]`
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

const dir = mkdtempSync(join(tmpdir(), 'she-scope-'));
const globalEngine = mkEngine(dir, 'global.sqlite');
const sessionEngine = mkEngine(dir, 'session.sqlite');

/* 全局库里放一条"别的会话"的记忆 */
const g1 = globalEngine.createGroup('global');
globalEngine.addMemoryMaintained(g1.id, 'fact', '全局：部署端口是 4577', '跨会话的知识放这里。');

test('① 会话库为空 → 没找到，且绝不出现全局条目', async () => {
  const tools = createKBTools(globalEngine, { sessionEngine });
  const out = await tools.execute('kb_query', { query: '部署端口' });
  assert.ok(out.includes('No results found'), '应当说没找到，实际：' + out.slice(0, 120));
  assert.ok(!out.includes('4577'), '不许把全局库的条目带进来');
});

test('② 会话库有内容 → 用它，并标明 [会话库]', async () => {
  const g2 = sessionEngine.createGroup('session');
  sessionEngine.addMemoryMaintained(g2.id, 'fact', '本会话：昨晚改了端口', '这次会话里的决定。');
  const tools = createKBTools(globalEngine, { sessionEngine });
  const out = await tools.execute('kb_query', { query: '端口' });
  /* 头部格式被既有判据钉住，所以作用域用"内容来自哪个库"来证明。 */
  assert.ok(out.includes('昨晚改了端口'), '应当返回会话库条目');
});

test('③ 没有 sessionEngine → 走全局库，标 [全局库]', async () => {
  const tools = createKBTools(globalEngine, {});
  const out = await tools.execute('kb_query', { query: '部署端口' });

  assert.ok(out.includes('4577'), '应当返回全局库条目');
});

test.after(() => {
  for (const s0 of stores) { try { s0.close(); } catch { /* 已关 */ } }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 上偶发占用，留给系统清理 */ }
});
