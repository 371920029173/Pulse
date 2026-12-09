/*
 * 批次下限对比（2026-12-09，n7）：三种配置，按**批次**看最差那一批。
 *
 * 判据（用户）：最低批 ≥96%。
 *   ① 纯词法 · 整块 BM25
 *   ② 纯词法 · 段级 BM25
 *   ③ 引擎现状（结构共振 + 融合 + 重排）
 *
 * 同一份语料、同一批四批互不相交的短语题，只换排序器 —— 这样差异只能来自排序本身。
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, localEmbed } from '../packages/kb/dist/index.js';

const src = process.argv[2] || '.she/tmp/real-conv.md';
const text = readFileSync(src, 'utf8');
const parts = text.split(/^## (USER|ASSISTANT|TOOL)$/m);
const items = [];
const seen = new Set();
for (let i = 1; i + 1 < parts.length; i += 2) {
  const body = parts[i + 1].replace(/\r/g, '').trim();
  if (body.length < 300) continue;
  const key = body.slice(0, 200);
  if (seen.has(key)) continue;
  seen.add(key);
  items.push(body.slice(0, 3000));
  if (items.length >= 2000) break;
}

const dir = mkdtempSync(join(tmpdir(), 'floors-'));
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
  const mem = engine.addMemoryMaintained(g.id, 'fact', first.trim().slice(0, 120), body);
  meta.push({ id: mem.id, text: body });
}

const PHRASE = /[\u4e00-\u9fff]{4,8}/g;
const df = new Map();
for (const m of meta) for (const t of new Set(m.text.match(PHRASE) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const pool = [];
for (let i = 0; i < meta.length; i++) {
  const toks = [...new Set(meta[i].text.match(PHRASE) ?? [])].filter((t) => df.get(t) === 1);
  if (toks.length) pool.push({ q: toks[i % toks.length], gold: meta[i].id });
}
const per = Math.ceil(pool.length / 4);
const batches = [0, 1, 2, 3].map((b) => pool.slice(b * per, (b + 1) * per).slice(0, 100));

const K = 5;
const lexical = (q, passage) => store.bm25Search(q, passage ? { limit: K, passage: true } : { limit: K }).map((h) => h.mem.id);
const engineRank = (q) => engine.rerankByLocalIdf(q, engine.fuseVectors(engine.query(q), localEmbed(q))).nodes.map((n) => n.id);

const configs = [
  ['纯词法·整块  ', (q) => lexical(q, false)],
  ['纯词法·段级  ', (q) => lexical(q, true)],
  ['词法优先+兜底', (q) => engine.queryLexicalFirst(q, { limit: K }).nodes.map((n) => n.id)],
  ['引擎(现状)   ', engineRank],
];

console.log('语料 ' + items.length + ' 条，来源 ' + src + '，四批短语题（每批 ≤100）');
for (const [name, pick] of configs) {
  const rates = batches.map((b) => {
    let hit = 0;
    for (const c of b) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
    return b.length ? hit / b.length : NaN;
  });
  const valid = rates.filter((r) => !Number.isNaN(r));
  const floor = Math.min(...valid);
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
  console.log('  ' + name + rates.map((r) => (r * 100).toFixed(1) + '%').join(' / ')
    + '  → 平均 ' + (avg * 100).toFixed(1) + '%  最低 ' + (floor * 100).toFixed(1) + '%'
    + (floor >= 0.96 ? '  ✅ ≥96%' : '  ❌ <96%'));
}

store.close();
rmSync(dir, { recursive: true, force: true });
