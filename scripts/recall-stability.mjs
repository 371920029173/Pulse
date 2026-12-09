/*
 * 多样本稳定性（2026-12-09，n5）：同一份语料，用**四批互不重叠的题目**各测一次。
 *
 * 为什么不是"同一批题跑四遍"：整条流水线是确定性的（没有随机、没有采样），重跑同一批题
 * 结果必然一字不差 —— 那只能证明"没有随机性"，证明不了"不同样本下也稳"。
 * 真正要防的是**题目抽样偏差**：这 200 题恰好容易/恰好难。
 *
 * 所以：每种题型生成 4 批（各自的起始偏移不同、彼此不相交），分别报数，再看最小/最大。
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

const dir = mkdtempSync(join(tmpdir(), 'multi-'));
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

const WORD_TOKEN = /(?<![\p{L}\p{N}_.\-/])([0-9a-f]{8,}|\d{4,})(?![\p{L}\p{N}_.\-/])/gu;
const CJK_PHRASE = /[\u4e00-\u9fff]{4,8}/g;

function dfOf(re) {
  const df = new Map();
  for (const m of meta) for (const t of new Set(m.text.match(re) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);
  return df;
}

/** 生成 4 批互不相交的题（每批最多 100 条）。 */
function batches(re, kind) {
  const df = dfOf(re);
  const pools = [];
  for (let i = 0; i < meta.length; i++) {
    const toks = [...new Set(meta[i].text.match(re) ?? [])].filter((t) => df.get(t) === 1);
    if (toks.length) pools.push({ tok: toks[i % toks.length], gold: meta[i].id });
  }
  const out = [];
  const per = Math.ceil(pools.length / 4);
  for (let b = 0; b < 4; b++) out.push(pools.slice(b * per, (b + 1) * per).slice(0, 100).map((p) => ({ kind, q: p.tok, gold: p.gold })));
  return out;
}

const tokenBatches = batches(WORD_TOKEN, 'token');
const phraseBatches = batches(CJK_PHRASE, 'phrase');

const K = 5;
const pick = (q) => engine.rerankByLocalIdf(q, engine.fuseVectors(engine.query(q), localEmbed(q))).nodes.map((n) => n.id);
const score = (cases) => {
  if (!cases.length) return { hit: 0, n: 0, rate: NaN };
  let hit = 0;
  for (const c of cases) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
  return { hit, n: cases.length, rate: hit / cases.length };
};

const report = (label, bs) => {
  const rows = bs.map((b, i) => ({ i: i + 1, ...score(b) }));
  const rates = rows.filter((r) => r.n > 0).map((r) => r.rate);
  const min = Math.min(...rates);
  const max = Math.max(...rates);
  const all = rows.reduce((a, r) => ({ hit: a.hit + r.hit, n: a.n + r.n }), { hit: 0, n: 0 });
  console.log('  ' + label + '  ' + rows.map((r) => '#' + r.i + ' ' + (r.rate * 100).toFixed(1) + '%(' + r.n + '题)').join('  ')
    + '  → 合计 ' + (all.hit / all.n * 100).toFixed(1) + '%  波动 ' + (min * 100).toFixed(1) + '–' + (max * 100).toFixed(1) + '%');
};

console.log('语料 ' + items.length + ' 条，来源 ' + src);
report('token 题 ', tokenBatches);
report('短语题  ', phraseBatches);

store.close();
rmSync(dir, { recursive: true, force: true });
