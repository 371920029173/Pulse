/*
 * 换个思路（2026-12-06）：不改进"库"，改进"索引的粒度"。
 *
 * 已知（KB a59bac91）：真实语料短语题 96.5–99.0%，14 条失败里 13 条是"排 6–17 名"，零条"没召回"；
 * gold 的 lexicalScore 很高（最高 16.74）却被压下去，第 1 名常是 `<details>` / JSON 工具输出大块。
 *
 * 数据库侧的修法（加权重、换融合公式）试过一版，**零效果**。
 * 那就借数据库之外的两个老办法：
 *
 *   ① **段级索引（passage retrieval）** —— IR 里用来对付"答案埋在长文档里"的经典手段。
 *      不索引 3000 字的整块，而是索引 240 字的重叠窗口；查询在**段**上打分，再把段分取 max 映射回整块。
 *      长文档因此不再被长度归一化惩罚，埋在第 40 行的短语与它所在的段"同尺度竞争"。
 *
 *   ② **模板噪声降权** —— 网页搜索里的"质量先验"。`<details>` / `{"output":...` 这类工具输出大块
 *      也含该短语，但信息密度低。给"标点/JSON 符号占比高"的段乘一个折扣。
 *
 * 完全在评测脚本里做，不动产品代码 —— 先证明有效，再谈接进去。
 *
 * 用法：node scripts/passage-probe.mjs <语料文件> [--no-noise]
 */
import { readFileSync } from 'node:fs';

const src = process.argv[2] || '.she/tmp/real-conv.md';
const NOISE_OFF = process.argv.includes('--no-noise');

/* ── 语料：与应用里一致（≥300 字符、去重、最多 2000 条、每条 ≤3000 字符）── */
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
  if (docs.length >= 2000) break;
}

/* ── 分词：与 store.ts 的 tokenizeQuery 同规则（CJK 双字 + 拉丁整词，`_.-/` 视为词内）── */
const CJK = /[\u4e00-\u9fff]/;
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

/* ── 建段：240 字窗口，80 字重叠 ── */
const W = 240, OVERLAP = 80;
const passages = [];
for (let d = 0; d < docs.length; d++) {
  const body = docs[d];
  for (let off = 0; off < body.length; off += W - OVERLAP) {
    const piece = body.slice(off, off + W);
    if (piece.length < 40) break;
    passages.push({ doc: d, off, text: piece, tokens: tokenize(piece) });
  }
}

/* ── BM25 over passages ── */
const K1 = 1.2, B = 0.75;
const postings = new Map();
const lens = [];
let total = 0;
passages.forEach((p, i) => {
  const tf = new Map();
  for (const t of p.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  lens[i] = p.tokens.length || 1;
  total += lens[i];
  for (const [t, f] of tf) {
    let pl = postings.get(t);
    if (!pl) { pl = []; postings.set(t, pl); }
    pl.push([i, f]);
  }
});
const N = passages.length;
const avg = total / Math.max(1, N);

/* ── 噪声先验：`<`/`{`/`"`/`\\`/`|` 这类符号占比高的段打折 ── */
const noiseFactor = (s) => {
  if (NOISE_OFF) return 1;
  const sym = (s.match(/[<>{}"\\|=#*`]/g) ?? []).length;
  const ratio = sym / Math.max(1, s.length);
  return 1 / (1 + 6 * ratio);
};

function search(q, topK = 200) {
  const qTokens = [...new Set(tokenize(q))];
  const scores = new Map();
  for (const t of qTokens) {
    const pl = postings.get(t);
    if (!pl) continue;
    const df = pl.length;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    for (const [i, f] of pl) {
      const dl = lens[i];
      const denom = f + K1 * (1 - B + B * (dl / avg));
      const s = idf * ((f * (K1 + 1)) / (denom || 1));
      scores.set(i, (scores.get(i) ?? 0) + s);
    }
  }
  /* 段分 → 文档分：取该文档所有段的最大值（max-pooling） */
  const byDoc = new Map();
  for (const [i, s] of scores) {
    const adj = s * noiseFactor(passages[i].text);
    const d = passages[i].doc;
    if (!byDoc.has(d) || adj > byDoc.get(d)) byDoc.set(d, adj);
  }
  return [...byDoc.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK).map(([d]) => d);
}

/* ── 题：与 recall-eval-real5 同规则（4–8 连续汉字、df==1）── */
const phraseRe = /[\u4e00-\u9fff]{4,8}/g;
const df = new Map();
for (const d of docs) for (const t of new Set(d.match(phraseRe) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);
const cases = [];
for (let i = 0; i < docs.length && cases.length < 200; i++) {
  const toks = [...new Set(docs[i].match(phraseRe) ?? [])].filter((t) => df.get(t) === 1);
  if (!toks.length) continue;
  cases.push({ q: toks[(i * 7) % toks.length], gold: i });
}

/* ── 对照：整块 BM25（不做段级）── */
function wholeDocBM25(q) {
  const qTokens = [...new Set(tokenize(q))];
  const scores = new Map();
  const docLens = docs.map((d) => tokenize(d).length || 1);
  const avgLen = docLens.reduce((a, b) => a + b, 0) / docs.length;
  const docTf = docs.map((d) => {
    const tf = new Map();
    for (const t of tokenize(d)) tf.set(t, (tf.get(t) ?? 0) + 1);
    return tf;
  });
  for (const t of qTokens) {
    const dfn = docTf.reduce((n, tf) => n + (tf.has(t) ? 1 : 0), 0);
    if (!dfn) continue;
    const idf = Math.log(1 + (docs.length - dfn + 0.5) / (dfn + 0.5));
    docTf.forEach((tf, i) => {
      const f = tf.get(t);
      if (!f) return;
      const denom = f + K1 * (1 - B + B * (docLens[i] / avgLen));
      scores.set(i, (scores.get(i) ?? 0) + idf * ((f * (K1 + 1)) / (denom || 1)));
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 200).map(([d]) => d);
}

const K = 5;
const rate = (label, pick) => {
  let hit = 0;
  for (const c of cases) if (pick(c.q).slice(0, K).includes(c.gold)) hit += 1;
  const rr = hit / cases.length;
  console.log('  ' + label + '：' + hit + '/' + cases.length + ' = ' + (rr * 100).toFixed(1)
    + '%  → 每 1000 题丢 ' + ((1 - rr) * 1000).toFixed(0));
};

console.log('语料 ' + docs.length + ' 条 → ' + passages.length + ' 个段（' + W + ' 字窗口 / ' + OVERLAP + ' 重叠），题 ' + cases.length + ' 条');
console.log('来源 ' + src + (NOISE_OFF ? '（噪声先验已关）' : ''));
rate('整块 BM25（现状基线）    ', wholeDocBM25);
rate('段级 BM25（max-pooling）  ', (q) => search(q));
