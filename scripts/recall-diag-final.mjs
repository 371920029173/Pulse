/*
 * 最后一刀（2026-12-06）：裸 token 查不到，是"查询侧分词丢了"还是"索引里没有"？
 *
 * 全用公开 API 分辨，不改引擎：
 *   bm25Search(token)                          ← 走 tokenizeQuery
 *   bm25Search(token, {terms:[{token,weight:1}]})  ← 绕过分词，直接把 token 塞给索引
 * 前者 0、后者 >0  → 分词把 token 丢了
 * 两者都 0          → 索引里根本没有这个 token
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, tokenize } from '../packages/kb/dist/index.js';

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

const dir = mkdtempSync(join(tmpdir(), 'fin-'));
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

console.log('token            | 分词结果                         | bm25(走分词) | bm25(强制 token) | 含 gold');
for (const p of picked) {
  const toks = tokenize(p.token).map((t) => t.token).join(',');
  const viaTokenizer = store.bm25Search(p.token, { limit: 20 });
  const forced = store.bm25Search(p.token, { limit: 20, terms: [{ token: p.token, weight: 1 }] });
  const pref = store.bm25Search(p.token, { limit: 20, terms: [{ token: 'w:' + p.token, weight: 1 }] });
  const cjk = store.bm25Search('关于', { limit: 20 });
  console.log(p.token.padEnd(16) + ' | ' + toks.slice(0, 32).padEnd(32) + ' | '
    + String(viaTokenizer.length).padStart(12) + ' | '
    + String(forced.length).padStart(16) + ' | '
    + (forced.some((h) => h.mem.id === p.gold) ? '是' : '否')
    + ' | w:前缀 ' + pref.length
    + ' | 中文对照 ' + cjk.length);
}

store.close();
rmSync(dir, { recursive: true, force: true });
