/*
 * 判据（2026-12-06，r4）：会话级独立库要真的**物理隔离**，而且 id 不能变成路径穿越。
 *
 * 四条：
 *   ① 两个会话写同名记忆，互不可见（query 查不到对方的）
 *   ② 同一个会话 id 拿两次是同一个引擎（池化生效）
 *   ③ sessionId 里的 `../` 被消毒，文件只会落在 .she/kb-sessions/ 下
 *   ④ 超过 maxOpen 后最久未用的会话被关掉（连接不无限增长）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, SessionKBPool, safeSessionId, sessionKbPath } from '../index.js';

const root = mkdtempSync(join(tmpdir(), 'she-sessionkb-'));
const pool = new SessionKBPool({
  workspaceRoot: root,
  maxOpen: 2,
  open: (dbPath: string) => new GroupKBEngine(new KBStore(dbPath), {
    dbPath, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
    activationBudget: 100, boostOnAccess: 1.5,
    pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
  }),
});

test('① 两个会话的同名记忆互不可见', () => {
  const a = pool.get('sess-A');
  const b = pool.get('sess-B');
  const ga = a.createGroup('private');
  const gb = b.createGroup('private');
  a.addMemoryMaintained(ga.id, 'fact', '只属于 A 的秘密', 'A 的内容');
  b.addMemoryMaintained(gb.id, 'fact', '只属于 B 的秘密', 'B 的内容');

  const inA = a.query('秘密').nodes.map((n: { title: string }) => n.title);
  const inB = b.query('秘密').nodes.map((n) => n.title);
  assert.ok(inA.some((t: string) => t.includes('A')), 'A 应当能看到自己的记忆');
  assert.ok(!inA.some((t) => t.includes('B')), 'A 不该看到 B 的记忆');
  assert.ok(inB.some((t) => t.includes('B')), 'B 应当能看到自己的记忆');
  assert.ok(!inB.some((t) => t.includes('A')), 'B 不该看到 A 的记忆');
});

test('② 同一个 id 拿到的是同一个引擎', () => {
  const one = pool.get('sess-A');
  const two = pool.get('sess-A');
  assert.equal(one, two);
});

test('③ 路径穿越被消毒：只会落在 .she/kb-sessions/ 下', () => {
  const evil = '../../../../etc/passwd';
  assert.ok(!safeSessionId(evil).includes('/'));
  assert.ok(!safeSessionId(evil).includes('\\'));
  assert.ok(!safeSessionId(evil).includes('..'));
  const p = sessionKbPath(root, evil);
  assert.ok(resolve(p).startsWith(resolve(join(root, '.she', 'kb-sessions'))), '必须落在会话库目录内：' + p);
});

test('④ 超过 maxOpen 时最久未用的被关掉', () => {
  pool.get('sess-A');
  pool.get('sess-B');
  pool.get('sess-C');
  assert.ok(pool.size() <= 2, '池里最多 2 个连接，实际 ' + pool.size());
});

test.after(() => {
  pool.closeAll();
  rmSync(root, { recursive: true, force: true });
});
