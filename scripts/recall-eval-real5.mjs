/*
 * 真实语料评测 v5（2026-12-06）：题目修好之后再测。
 *
 * 前三次都栽在"gold 不成立"：①同名标题没有唯一答案 ②token 未验唯一性 ③token 是长串子串
 * （索引把 `_.-/` 当词内字符，所以 `9bf17a96` 根本不是一个键）。
 *
 * 这次的题面规则（两条都要满足）：
 *   A. token 题：token 在**整词边界**上（前后都不是 [\p{L}\p{N}_.\-/]），且全语料 df==1
 *   B. 短语题：从块里取 4–8 个连续汉字，全语料 df==1（模拟"人话提问"里出现的那一小段）
 * 两条都先验证 gold 唯一，再测 recall@5；不唯一直接丢弃。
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

const dir = mkdtempSync(join(tmpdir(), 'v5-'));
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

/* ── A. 整词边界的 token ── */
const WORD_TOKEN = /(?<![\p{L}\p{N}_.\-/])([0-9a-f]{8,}|\d{4,})(?![\p{L}\p{N}_.\-/])/gu;
/* ── B. 4–8 个连续汉字 ── */
const CJK_PHRASE = /[\u4e00-\u9fff]{4,8}/g;

const dfOf = (re) => {
  const df = new Map();
  for (const m of meta) for (const t of new Set(m.text.match(re) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);
  return df;
};

const build = (re, kind) => {
  const df = dfOf(re);
  const cases = [];
  for (let i = 0; i < meta.length && cases.length < 200; i++) {
    const toks = [...new Set(meta[i].text.match(re) ?? [])].filter((t) => df.get(t) === 1);
    if (!toks.length) continue;
    cases.push({ kind, q: toks[(i * 7) % toks.length], gold: meta[i].id });
  }
  return cases;
};

const tokenCases = build(WORD_TOKEN, 'token');
const phraseCases = build(CJK_PHRASE, 'phrase');

const K = 5;
const run = (name, cases, pick) => {
  if (!cases.length) { console.log('  ' + name + '：无有效题目'); return; }
  let hit = 0;
  for (const c of cases) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
  const rr = hit / cases.length;
  console.log('  ' + name + '：' + hit + '/' + cases.length + ' = ' + (rr * 100).toFixed(1)
    + '%  → 每 1000 题丢 ' + ((1 - rr) * 1000).toFixed(0));
};

const structural = (q) => engine.query(q).nodes.map((n) => n.id);
const fused = (q) => engine.fuseVectors(engine.query(q), localEmbed(q)).nodes.map((n) => n.id);
const reranked = (q) => engine.rerankByLocalIdf(q, engine.fuseVectors(engine.query(q), localEmbed(q))).nodes.map((n) => n.id);

console.log('语料 ' + items.length + ' 条（≤3000 字符），来源 ' + src);
console.log('token 题 ' + tokenCases.length + ' 条 / 短语题 ' + phraseCases.length + ' 条（都验过 df==1 与整词边界）');
console.log('token 题：');
run('结构      ', tokenCases, structural);
run('结构+向量  ', tokenCases, fused);
run('+重排     ', tokenCases, reranked);
console.log('短语题：');
run('结构      ', phraseCases, structural);
run('结构+向量  ', phraseCases, fused);
run('+重排     ', phraseCases, reranked);

store.close();
rmSync(dir, { recursive: true, force: true });
