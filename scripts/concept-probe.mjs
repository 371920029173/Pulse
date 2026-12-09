/*
 * 近义词这条路：用仓库自己的 CONCEPTS 概念表（2026-12-09）。
 *
 * 上一轮证伪了两条"统计"路线：RM3 灌爆查询（字面题 100%→79.3%）、PPMI 在**中文字 bigram** 上
 * 算出的邻居是垃圾（变慢→无，删除→除不/除边）——因为中文没有分词就没有"词"这个单位。
 *
 * 仓库里本来就有对的载体：`packages/kb/src/retrieval-lexicon.ts` 的 `CONCEPTS`，
 * 手工维护的中英双义词表（错题本/错误/踩坑/教训/error/pitfall…）。`queryTerms()` 已经在用它做
 * 低权重扩词，但从没在**真实语料**上量过它到底值多少。
 *
 * 这个脚本做的：
 *   ① 用 CONCEPTS 组内替换生成**同义题**（把短语里的词换成同组另一个词），题目从 6 条扩到 100+；
 *   ② 三种策略对比：裸 BM25 / 概念扩词 / 概念扩词+段级索引；
 *   ③ 同时跑字面题，确认扩词不把已有的搞坏。
 */
import { readFileSync } from 'node:fs';
import { CONCEPTS } from '../packages/kb/dist/retrieval-lexicon.js';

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
  if (docs.length >= 1200) break;
}

function tokenize(s) {
  const out = [];
  for (const part of s.toLowerCase().split(/[^\p{L}\p{N}_.\-/]+/u)) {
    if (!part) continue;
    const cjk = part.match(/[\u4e00-\u9fff]+/g);
    if (cjk?.length) {
      for (const run of cjk) {
        if (run.length >= 2) {
          out.push(run);
          for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
        }
      }
      const rest = part.replace(/[\u4e00-\u9fff]+/g, ' ').trim();
      if (rest.length > 1) out.push(rest);
    } else if (part.length > 1) out.push(part);
  }
  return out;
}

/* ── 段 + BM25（240 字 / 80 重叠）── */
const W = 240, OV = 80, K1 = 1.2, B = 0.75;
const passages = [];
for (let d = 0; d < docs.length; d++) {
  for (let off = 0; off < docs[d].length; off += W - OV) {
    const piece = docs[d].slice(off, off + W);
    if (piece.length < 40) break;
    passages.push({ doc: d, text: piece, tokens: tokenize(piece) });
  }
}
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

function rank(weightedTerms, topK = 100) {
  const scores = new Map();
  for (const [t, w] of weightedTerms) {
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
    if (!byDoc.has(d) || s > byDoc.get(d)) byDoc.set(d, s);
  }
  return [...byDoc.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK).map(([d]) => d);
}

/* ── CONCEPTS：词 → 同组其它词 ── */
const siblings = new Map();
for (const c of CONCEPTS) {
  for (const t of c.terms) {
    const key = t.toLowerCase();
    const list = siblings.get(key) ?? new Set();
    for (const o of c.terms) if (o.toLowerCase() !== key) list.add(o.toLowerCase());
    siblings.set(key, list);
  }
}

const expand = (q) => {
  const terms = new Map();
  for (const t of new Set(tokenize(q))) terms.set(t, 1);
  /* 词级（整词）与 bigram 都试：概念表里存的是整词 */
  for (const raw of q.toLowerCase().split(/[^\p{L}\p{N}_\-/]+/u)) {
    const sib = siblings.get(raw);
    if (!sib) continue;
    for (const o of sib) for (const t of tokenize(o)) terms.set(t, (terms.get(t) ?? 0) + 0.4);
  }
  return [...terms.entries()];
};

/* ── 题集 ── */
const phraseRe = /[\u4e00-\u9fff]{4,6}/g;
const df = new Map();
for (const d of docs) for (const t of new Set(d.match(phraseRe) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const literal = [];
for (let i = 0; i < docs.length && literal.length < 150; i++) {
  const toks = [...new Set(docs[i].match(phraseRe) ?? [])].filter((t) => df.get(t) === 1);
  if (!toks.length) continue;
  literal.push({ q: toks[(i * 7) % toks.length], gold: i });
}

/* 同义题：查 B（同组词），gold = 含 A 且不含 B 的文档 —— 这才是真正的"换个说法" */
const synonym = [];
const seenGold = new Set();
for (const c of CONCEPTS) {
  for (const a of c.terms) {
    if (a.length < 2) continue;
    for (const b of c.terms) {
      if (b === a || b.length < 2) continue;
      const gold = docs.findIndex((d) => d.includes(a) && !d.includes(b));
      if (gold < 0 || seenGold.has(gold + "|" + b)) continue;
      seenGold.add(gold + "|" + b);
      synonym.push({ q: b, gold, pair: a + " ← " + b });
      break;
    }
    if (synonym.length >= 150) break;
  }
  if (synonym.length >= 150) break;
}

const K = 5;
const rate = (label, cases, pick) => {
  if (!cases.length) { console.log('  ' + label + '：无题'); return; }
  let hit = 0;
  for (const c of cases) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
  const rr = hit / cases.length;
  console.log('  ' + label + '：' + hit + '/' + cases.length + ' = ' + (rr * 100).toFixed(1)
    + '%  → 每 1000 题丢 ' + ((1 - rr) * 1000).toFixed(0));
};

const base = (q) => rank([...new Set(tokenize(q))].map((t) => [t, 1]));
const concept = (q) => rank(expand(q));

console.log('语料 ' + docs.length + ' 条 → ' + passages.length + ' 段；字面题 ' + literal.length + '，同义题 ' + synonym.length);
console.log('A 字面题：');
rate('裸 BM25      ', literal, base);
rate('+概念扩词    ', literal, concept);
console.log('B 同义题（CONCEPTS 组内换词）：');
rate('裸 BM25      ', synonym, base);
rate('+概念扩词    ', synonym, concept);
console.log('同义题样例：' + synonym.slice(0, 6).map((c) => c.pair + '@' + c.gold).join(' ｜ '));
