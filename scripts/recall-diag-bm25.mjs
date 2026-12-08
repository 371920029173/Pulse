/*
 * 直查 BM25（2026-12-06）：把「候选生成 0」这件事拆到搜索引擎这一层。
 *
 * 已知：2000 条 × ≤3000 字符的真实语料上，纯 token 查询返回 0 条、totalNodesScanned=0。
 * engine.query 的第一段就是 `this.store.bm25Search(queryText, {limit, terms})`，所以先看它：
 *   bm25Search(token)            能否找到那条记忆
 *   bm25Search(长句包裹 token)   能否找到
 * 若两者都是 0 → 问题在 FTS 索引/分词；若都能找到 → 问题在 query 后面的 seed 过滤。
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../packages/kb/dist/index.js';

const text = readFileSync('.she/tmp/real-conv.md', 'utf8');
const parts = text.split(/^## (USER|ASSISTANT|TOOL)$/m);
const items = [];
const seen = new Set();
for (let i = 1; i + 1 < parts.length; i += 2) {
  const body = parts[i + 1].replace(/\r/g, '').trim();
  if (body.length < 300) continue;
  const key = body.slice(0, 200);
  if (seen.has(key)) continue;
  seen.add(key);
  items.push(body);
  if (items.length >= 2000) break;
}

const dir = mkdtempSync(join(tmpdir(), 'bm-'));
const dbPath = join(dir, 'x.sqlite');
const store = new KBStore(dbPath);
const engine = new GroupKBEngine(store, {
  dbPath, maxChildrenBeforeSplit: 500, dormancyThresholdDays: 30,
  activationBudget: 200, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});
const g = engine.createGroup('real');

const meta = [];
for (const body of items) {
  const first = body.split(/\r?\n/).find((l) => l.trim().length > 8) ?? body.slice(0, 60);
  const mem = engine.addMemoryMaintained(g.id, 'fact', first.trim().slice(0, 120), body.slice(0, 3000));
  meta.push({ id: mem.id, text: body.slice(0, 3000) });
}

const tokenRe = /[0-9a-f]{8,}|[A-Za-z0-9_\-]{8,}\.ts|\d{4,}/g;
const df = new Map();
for (const m of meta) for (const t of new Set(m.text.match(tokenRe) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const picked = [];
for (let i = 0; i < meta.length && picked.length < 5; i++) {
  const toks = [...new Set(meta[i].text.match(tokenRe) ?? [])].filter((t) => t.length >= 6 && df.get(t) === 1);
  if (!toks.length) continue;
  picked.push({ token: toks[0], gold: meta[i].id });
}

const storeAny = store;

for (const p of picked) {
  const raw = storeAny.bm25Search(p.token, { limit: 20 });
  const wrapped = storeAny.bm25Search('关于 ' + p.token + ' 那段是怎么处理的', { limit: 20 });
  const r = engine.query(p.token);
  console.log('token ' + p.token
    + ' | bm25(裸) 命中 ' + raw.length + (raw.some((h) => h.mem.id === p.gold) ? '（含 gold）' : '')
    + ' | bm25(长句) 命中 ' + wrapped.length + (wrapped.some((h) => h.mem.id === p.gold) ? '（含 gold）' : '')
    + ' | engine.query 返回 ' + r.nodes.length + ' / 扫描 ' + r.totalNodesScanned);
}

store.close();
rmSync(dir, { recursive: true, force: true });
