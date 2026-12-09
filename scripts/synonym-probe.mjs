/*
 * 近义词 / 相关词能不能"自己算出来"（2026-12-06）。
 *
 * 用户问得对：纯 IR 只认字面。而这条路如果真要把召回推到 99.9%，必须回答"换个说法"。
 * 没有 embedding 端点（DeepSeek 无 /embeddings），也不想引外部服务，那还剩两件"百家"里的老东西：
 *
 *   ① **分布语义（PPMI + 共现）** —— 神经网络之前的词向量。词义相近的词，上下文分布相近，
 *      所以能从**语料自己**算出"卡 ≈ 变慢 ≈ 超时"这类关联。纯计数，确定性，不需要模型。
 *   ② **伪相关反馈（RM3）** —— IR 经典：先用原查询取 top-k 段，再从这些段里抽高权重词加进查询，
 *      相当于用"第一次检索到的东西"给自己扩词。
 *
 * 这个实验同时测三样：
 *   A 字面题（短语直接引用）—— 扩词不能把已有的分搞坏
 *   B 同义题（把短语里的词换成同义说法）—— 这是纯字面的死穴
 *   C 两种扩词手段各自能救回多少
 *
 * 用法：node scripts/synonym-probe.mjs <语料文件>
 */
import { readFileSync } from 'node:fs';

const src = process.argv[2] || '.she/tmp/real-conv.md';
const text = readFileSync(src, 'utf8');
const parts = text.split(/^## (USER|ASSISTANT|TOOL)$/m);
const docs = [];
const seen = new Set();
for (let i = 1; i + 1 < parts.length; i += 2) {
  const body = parts[i + 1].replace(/\r/g, '').trim();
  if (body.length < 300) continue;
  const key = body.slice(0, 200);
  if (seen.has(key)) continue;
  seen.add(key);
  docs.push(body.slice(0, 3000));
  if (docs.length >= 1200) break; /* 1200 条足够看出趋势，且快 */
}

/* ── 分词（与 store.ts 同规则）── */
function tokenize(s) {
  const out = [];
  const lowered = s.toLowerCase();
  for (const part of lowered.split(/[^\p{L}\p{N}_.\-/]+/u)) {
    if (!part) continue;
    const cjkRuns = part.match(/[\u4e00-\u9fff]+/g);
    if (cjkRuns?.length) {
      for (const run of cjkRuns) {
        if (run.length >= 2) {
          out.push(run);
          for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
        }
      }
      const rest = part.replace(/[\u4e00-\u9fff]+/g, ' ').trim();
      if (rest.length > 1) out.push(rest);
    } else if (part.length > 1) {
      out.push(part);
    }
  }
  return out;
}

/* ── 段（240 字 / 80 重叠）── */
const W = 240, OV = 80;
const passages = [];
for (let d = 0; d < docs.length; d++) {
  for (let off = 0; off < docs[d].length; off += W - OV) {
    const piece = docs[d].slice(off, off + W);
    if (piece.length < 40) break;
    passages.push({ doc: d, text: piece, tokens: tokenize(piece) });
  }
}

/* ── BM25 over passages ── */
const K1 = 1.2, B = 0.75;
const postings = new Map();
const lens = [];
let totalLen = 0;
passages.forEach((p, i) => {
  const tf = new Map();
  for (const t of p.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  lens[i] = p.tokens.length || 1;
  totalLen += lens[i];
  for (const [t, f] of tf) {
    let pl = postings.get(t);
    if (!pl) { pl = []; postings.set(t, pl); }
    pl.push([i, f]);
  }
});
const N = passages.length;
const avgLen = totalLen / Math.max(1, N);

function rank(qTokens, topK = 200) {
  const scores = new Map();
  for (const [t, w] of qTokens) {
    const pl = postings.get(t);
    if (!pl) continue;
    const df = pl.length;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    for (const [i, f] of pl) {
      const denom = f + K1 * (1 - B + B * (lens[i] / avgLen));
      scores.set(i, (scores.get(i) ?? 0) + w * idf * ((f * (K1 + 1)) / (denom || 1)));
    }
  }
  const byDoc = new Map();
  for (const [i, s] of scores) {
    const d = passages[i].doc;
    if (!scores.has(i)) continue;
    if (!byDoc.has(d) || s > byDoc.get(d)) byDoc.set(d, s);
  }
  return [...byDoc.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK);
}

/* ── PPMI 共现（段级，只在词表内）── */
const freq = new Map();
for (const p of passages) for (const t of new Set(p.tokens)) freq.set(t, (freq.get(t) ?? 0) + 1);
const VOCAB = 4000;
const vocab = [...freq.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1]).slice(0, VOCAB).map(([t]) => t);
const vocabSet = new Set(vocab);
const cooc = new Map(); /* t -> Map(other -> count) */
for (const p of passages) {
  const ts = [...new Set(p.tokens)].filter((t) => vocabSet.has(t));
  for (const a of ts) {
    let m = cooc.get(a);
    if (!m) { m = new Map(); cooc.set(a, m); }
    for (const b of ts) {
      if (a === b) continue;
      m.set(b, (m.get(b) ?? 0) + 1);
    }
  }
}
const totalCooc = [...cooc.values()].reduce((s, m) => s + [...m.values()].reduce((x, y) => x + y, 0), 0);
const colSum = (t) => [...(cooc.get(t)?.values() ?? [])].reduce((x, y) => x + y, 0);

/** 与 t 关联最强的若干词（PPMI 加权）。 */
function neighbours(t, k = 5) {
  const m = cooc.get(t);
  if (!m) return [];
  const out = [];
  for (const [o, c] of m) {
    const pmi = Math.log((c * totalCooc) / Math.max(1, colSum(t) * colSum(o)));
    if (pmi > 0) out.push([o, pmi]);
  }
  return out.sort((a, b) => b[1] - a[1]).slice(0, k);
}

/* ── 题集 ── */
const phraseRe = /[\u4e00-\u9fff]{4,6}/g;
const df = new Map();
for (const d of docs) for (const t of new Set(d.match(phraseRe) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);
const golds = [];
for (let i = 0; i < docs.length && golds.length < 150; i++) {
  const toks = [...new Set(docs[i].match(phraseRe) ?? [])].filter((t) => df.get(t) === 1);
  if (!toks.length) continue;
  golds.push({ phrase: toks[(i * 7) % toks.length], gold: i });
}

/* 同义改写：手写一组同义对（都在这份语料里真实出现过），把短语里的词替换掉 */
const SYN = [
  ['报错', '挂掉'], ['失败', '不成'], ['变慢', '卡'], ['超时', '等很久'],
  ['检查', '看一眼'], ['修复', '改好'], ['问题', '毛病'], ['方案', '办法'],
  ['确认', '核实'], ['删除', '删掉'], ['记录', '记下'], ['结果', '结论'],
];
const swap = (s) => {
  let o = s;
  for (const [a, b] of SYN) o = o.split(a).join(b);
  return o;
};
const literalCases = golds.map((c) => ({ q: c.phrase, gold: c.gold }));
const synKeys = SYN.map(([a]) => a);
const synonymCases = golds
  .filter((c) => synKeys.some((k) => c.phrase.includes(k)))
  .map((c) => ({ q: swap(c.phrase), gold: c.gold }))
  .filter((c) => c.q !== golds.find((g) => g.gold === c.gold)?.phrase);

const K = 5;
const rate = (label, cases, pick) => {
  if (!cases.length) { console.log('  ' + label + '：无有效题'); return; }
  let hit = 0;
  for (const c of cases) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
  const rr = hit / cases.length;
  console.log('  ' + label + '：' + hit + '/' + cases.length + ' = ' + (rr * 100).toFixed(1)
    + '%  → 每 1000 题丢 ' + ((1 - rr) * 1000).toFixed(0));
};

/* A. 字面题：三种策略 */
const base = (q) => rank([...new Set(tokenize(q))].map((t) => [t, 1])).map(([d]) => d);
const withPpmi = (q) => {
  const terms = new Map();
  for (const t of new Set(tokenize(q))) {
    terms.set(t, (terms.get(t) ?? 0) + 1);
    for (const [o, w] of neighbours(t, 5)) terms.set(o, (terms.get(o) ?? 0) + 0.35 * (w / 5));
  }
  return rank([...terms.entries()]).map(([d]) => d);
};
const withRm3 = (q) => {
  const first = rank([...new Set(tokenize(q))].map((t) => [t, 1]), 20);
  const terms = new Map([...new Set(tokenize(q))].map((t) => [t, 1]));
  for (const [i] of first) {
    for (const t of new Set(passages[i].tokens)) terms.set(t, (terms.get(t) ?? 0) + 0.05);
  }
  return rank([...terms.entries()]).map(([d]) => d);
};

console.log('语料 ' + docs.length + ' 条 → ' + passages.length + ' 段，词表 ' + vocab.length + '，字面题 ' + literalCases.length + ' 条，同义题 ' + synonymCases.length + ' 条');
console.log('A 字面题（短语直接引用）：');
rate('裸 BM25        ', literalCases, base);
rate('+PPMI 扩词     ', literalCases, withPpmi);
rate('+RM3 伪相关反馈', literalCases, withRm3);
console.log('B 同义题（把短语里的词换成同义说法）：');
rate('裸 BM25        ', synonymCases, base);
rate('+PPMI 扩词     ', synonymCases, withPpmi);
rate('+RM3 伪相关反馈', synonymCases, withRm3);

/* 抽查几个同义对，看 PPMI 学到的邻居像不像 */
console.log('PPMI 邻居抽样：');
for (const t of ['变慢', '报错', '超时', '删除']) {
  const n = neighbours(t, 5).map(([w]) => w).join(', ');
  console.log('  ' + t + ' → ' + (n || '(无)'));
}
