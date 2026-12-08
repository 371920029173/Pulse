/*
 * 真实语料 v3（2026-12-06）：v2 只有 15.5%，而合成集 100% —— 差别在哪？
 *
 * v2 的语料特征是：2000 条、**每条最长 3000 字符**、**全部塞在一个组里**。
 * 这正是"检索看起来坏了"的典型形态：长块里一个 token 埋在第 40 行，词法命中被长度摊薄；
 * 单组 2000 节点让激活扩散没有结构可用。
 *
 * 这个版本只改两件事，其余不动，用来看"切块 + 分组"值多少：
 *   ① 每 400 字符切一块（仍是同一段原文，只是不再整段吞下）
 *   ② 按块内容哈希分到 40 个组（模拟"每个会话/主题一个库"）
 *
 * 如果 recall 明显跳升，结论就是：**召回的前提是切块与分组，不是排序算法。**
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, localEmbed } from '../packages/kb/dist/index.js';

const text = readFileSync('.she/tmp/real-conv.md', 'utf8');
const parts = text.split(/^## (USER|ASSISTANT|TOOL)$/m);

const CHUNK = 400;
const chunks = [];
const seen = new Set();
for (let i = 1; i + 1 < parts.length; i += 2) {
  const role = parts[i];
  const body = parts[i + 1].replace(/\r/g, '').trim();
  if (body.length < 120) continue;
  for (let off = 0; off < body.length && chunks.length < 4000; off += CHUNK) {
    const piece = body.slice(off, off + CHUNK);
    if (piece.length < 120) break;
    const key = piece.slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    chunks.push({ role, text: piece });
  }
}

const dir = mkdtempSync(join(tmpdir(), 'she-real3-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 500, dormancyThresholdDays: 30,
  activationBudget: 200, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const GROUPS = 40;
const groupIds = [];
for (let i = 0; i < GROUPS; i++) groupIds.push(engine.createGroup('shard/' + i).id);

const ids = [];
const meta = [];
chunks.forEach((c, i) => {
  const gid = groupIds[i % GROUPS];
  const title = (c.role + ' · ' + c.text.split(/\r?\n/).find((l) => l.trim().length > 6)).slice(0, 90);
  const mem = engine.addMemoryMaintained(gid, 'fact', title, c.text);
  ids.push(mem.id);
  store.putVector(mem.id, localEmbed(title + '\n' + c.text), 'local');
  meta.push({ id: mem.id, text: c.text });
});

const tokenRe = /[0-9a-f]{8,}|[A-Za-z0-9_\-]{8,}\.ts|\d{4,}/g;
const df = new Map();
for (const m of meta) for (const t of new Set(m.text.match(tokenRe) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const cases = [];
for (let i = 0; i < meta.length && cases.length < 200; i++) {
  const toks = [...new Set(meta[i].text.match(tokenRe) ?? [])].filter((t) => t.length >= 6 && df.get(t) === 1);
  if (!toks.length) continue;
  cases.push({ q: '关于 ' + toks[(i * 7) % toks.length] + ' 那段是怎么处理的', gold: meta[i].id });
}

const K = 5;
const run = (name, pick) => {
  let hit = 0;
  for (const c of cases) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
  console.log(name + '：' + hit + '/' + cases.length + ' recall@5 = ' + ((hit / cases.length) * 100).toFixed(1) + '%');
};

console.log('语料：' + chunks.length + ' 块（每块 ≤' + CHUNK + ' 字符）/ ' + GROUPS + ' 个组');
console.log('问题：' + cases.length + ' 条（token 在语料中 df==1）');
run('结构通道        ', (q) => engine.query(q).nodes.map((n) => n.id));
run('结构+向量        ', (q) => engine.fuseVectors(engine.query(q), localEmbed(q)).nodes.map((n) => n.id));
run('结构+向量+重排   ', (q) => engine.rerankByLocalIdf(q, engine.fuseVectors(engine.query(q), localEmbed(q))).nodes.map((n) => n.id));

store.close();
rmSync(dir, { recursive: true, force: true });
