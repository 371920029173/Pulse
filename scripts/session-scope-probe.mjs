/*
 * 实验（2026-12-10）：会话级库到底该怎么取数？
 *
 * 用户要求"至少到 Cursor 水平 + 拿出文献或实验支持"。这里做实验，回答三个问题：
 *   1. 只在**本会话**里检索，比全局检索好还是坏？
 *   2. 什么时候必须回落到全局？（跨会话提问）
 *   3. 回落的条件该定在哪（结果条数 / 分数地板）？
 *
 * 语料：1.md 真实对话记录，1200 个 ≥300 字符的块，按连续 50 块切成 24 个"会话"
 *       （真实会话是连续写的，所以按位置切比随机切更接近事实）。
 *
 * 两类问题：
 *   in-session   gold 与提问在同一会话（人问刚说过的事）
 *   cross-session gold 在**别的**会话（人问"上周那个决定"）
 *
 * 三种策略：
 *   A 全局 only
 *   B 会话 only（只在本会话 50 块里检索）
 *   C 会话优先 + 回落全局（本会话命中 < 5 条就用全局结果）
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
  if (docs.length >= 1200) break;
}

const SESSION_SIZE = 50;
const sessionOf = (i) => Math.floor(i / SESSION_SIZE);
const sessions = new Map();
docs.forEach((d, i) => {
  const s = sessionOf(i);
  if (!sessions.has(s)) sessions.set(s, []);
  sessions.get(s).push(i);
});

/* ── 分词（与 store 同规则）── */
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

/* ── 简单 BM25（在给定文档子集上）── */
const K1 = 1.2, B = 0.75;
function bm25(queryText, subset) {
  const qTokens = [...new Set(tokenize(queryText))];
  const toks = subset.map((i) => tokenize(docs[i]));
  const lens = toks.map((t) => t.length || 1);
  const avg = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
  const scores = new Map();
  for (const t of qTokens) {
    const dfs = toks.map((tk) => tk.filter((x) => x === t).length);
    const df = dfs.filter((n) => n > 0).length;
    if (!df) continue;
    const idf = Math.log(1 + (subset.length - df + 0.5) / (df + 0.5));
    dfs.forEach((f, k) => {
      if (!f) return;
      const denom = f + K1 * (1 - B + B * (lens[k] / avg));
      const docIdx = subset[k];
      scores.set(docIdx, (scores.get(docIdx) ?? 0) + idf * ((f * (K1 + 1)) / (denom || 1)));
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([i]) => i);
}

/* ── 题集 ── */
const PHRASE = /[\u4e00-\u9fff]{4,8}/g;
const df = new Map();
for (const d of docs) for (const t of new Set(d.match(PHRASE) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const pool = [];
for (let i = 0; i < docs.length; i++) {
  const toks = [...new Set(docs[i].match(PHRASE) ?? [])].filter((t) => df.get(t) === 1);
  if (toks.length) pool.push({ q: toks[i % toks.length], gold: i, session: sessionOf(i) });
}

/* 两类问题：同会话 / 跨会话（提问的会话 ≠ gold 会话） */
const inSession = [];
const crossSession = [];
for (const c of pool) {
  if (inSession.length < 150) inSession.push(c);
  else if (crossSession.length < 100) crossSession.push({ ...c, askFrom: (c.session + 1) % sessions.size });
}

const K = 5;
const rate = (label, cases, pick) => {
  if (!cases.length) { console.log('  ' + label + '：无题'); return; }
  let hit = 0;
  for (const c of cases) if (pick(c).slice(0, K).includes(c.gold)) hit += 1;
  const rr = hit / cases.length;
  console.log('  ' + label + '：' + hit + '/' + cases.length + ' = ' + (rr * 100).toFixed(1) + '%');
};

const A = (c) => bm25(c.q, docs.map((_, i) => i));
const askingSession = (c) => (c.askFrom === undefined ? c.session : c.askFrom);
const Bonly = (c) => bm25(c.q, sessions.get(askingSession(c)));
const Conly = (c) => {
  const local = bm25(c.q, sessions.get(askingSession(c)));
  return local.length >= K ? local : bm25(c.q, docs.map((_, i) => i));
};

const allIdx = () => docs.map((_, i) => i);

/* C2：按分数回落 —— 本会话最高分 < 全局最高分 × 0.5 时，整批改用全局 */
const scoreMap = (q, subset) => {
  const order = bm25(q, subset);
  if (!order.length) return new Map();
  /* bm25 只返回 id 顺序，这里重算一次分数 */
  const qTokens = [...new Set(tokenize(q))];
  const toks = subset.map((i) => tokenize(docs[i]));
  const lens = toks.map((t) => t.length || 1);
  const avg = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
  const m = new Map();
  for (const t of qTokens) {
    const dfs = toks.map((tk) => tk.filter((x) => x === t).length);
    const df = dfs.filter((n) => n > 0).length;
    if (!df) continue;
    const idf = Math.log(1 + (subset.length - df + 0.5) / (df + 0.5));
    dfs.forEach((f, k) => {
      if (!f) return;
      const denom = f + K1 * (1 - B + B * (lens[k] / avg));
      const docIdx = subset[k];
      m.set(docIdx, (m.get(docIdx) ?? 0) + idf * ((f * (K1 + 1)) / (denom || 1)));
    });
  }
  return m;
};

const C2 = (c) => {
  const localSubset = sessions.get(askingSession(c));
  const local = scoreMap(c.q, localSubset);
  const glob = scoreMap(c.q, allIdx());
  const localTop = Math.max(0, ...local.values());
  const globeTop = Math.max(0, ...glob.values());
  const useGlobal = localTop < globeTop * 0.5;
  const m = useGlobal ? glob : local;
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([i]) => i);
};

/* C3：两侧合并 —— 各自按最高分归一到 0–1，再按归一分数合并去重 */
const C3 = (c) => {
  const local = scoreMap(c.q, sessions.get(askingSession(c)));
  const glob = scoreMap(c.q, allIdx());
  const norm = (m) => {
    const max = Math.max(1e-9, ...m.values());
    return new Map([...m.entries()].map(([k, v]) => [k, v / max]));
  };
  const merged = new Map();
  for (const [k, v] of norm(local)) merged.set(k, Math.max(merged.get(k) ?? 0, v));
  for (const [k, v] of norm(glob)) merged.set(k, Math.max(merged.get(k) ?? 0, v * 0.9));
  return [...merged.entries()].sort((a, b) => b[1] - a[1]).map(([i]) => i);
};
console.log('语料 ' + docs.length + ' 条 → ' + sessions.size + ' 个"会话"（每会话 ' + SESSION_SIZE + ' 块）');
console.log('A 同会话提问（' + inSession.length + ' 条）：');
rate('全局 only      ', inSession, A);
rate('会话 only      ', inSession, Bonly);
rate('会话+回落      ', inSession, Conly);
rate('会话+分数回落  ', inSession, C2);
rate('两侧合并       ', inSession, C3);

console.log('B 跨会话提问（' + crossSession.length + ' 条，gold 在别的会话）：');
rate('全局 only      ', crossSession, A);
rate('会话 only      ', crossSession, Bonly);
rate('会话+回落      ', crossSession, Conly);
rate('会话+分数回落  ', crossSession, C2);
rate('两侧合并       ', crossSession, C3);
