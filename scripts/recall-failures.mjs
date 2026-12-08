/*
 * 拆失败样本（2026-12-06，n7）：短语题丢掉的那些，是"排第 6 名以后"还是"根本没召回"？
 *
 * 判定口径：
 *   rank 6–20   → 近失（调排序/候选深度可能救回）
 *   rank > 20   → 深失（进了候选池但排得太远）
 *   未返回      → 完全没召回（要动入口）
 *
 * 每条都打出 gold 的 lexical/final 分量与第 1 名是谁，便于判断"差距有多大"。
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

const dir = mkdtempSync(join(tmpdir(), 'fail-'));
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

const CJK = /[\u4e00-\u9fff]{4,8}/g;
const df = new Map();
for (const m of meta) for (const t of new Set(m.text.match(CJK) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const cases = [];
for (let i = 0; i < meta.length && cases.length < 200; i++) {
  const toks = [...new Set(meta[i].text.match(CJK) ?? [])].filter((t) => df.get(t) === 1);
  if (!toks.length) continue;
  cases.push({ q: toks[(i * 7) % toks.length], gold: meta[i].id });
}

console.log('语料 ' + items.length + ' 条，短语题 ' + cases.length + ' 条，来源 ' + src);

const buckets = { hit: 0, near: 0, deep: 0, absent: 0 };
const samples = [];
for (const c of cases) {
  const r = engine.query(c.q);
  const rank = r.nodes.findIndex((n) => n.id === c.gold);
  if (rank >= 0 && rank < 5) { buckets.hit += 1; continue; }
  if (rank >= 5 && rank < 20) buckets.near += 1;
  else if (rank >= 20) buckets.deep += 1;
  else buckets.absent += 1;
  const tr = r.traces.find((t) => t.nodeId === c.gold);
  samples.push({
    q: c.q,
    rank: rank < 0 ? '未返回' : '#' + (rank + 1),
    lex: tr?.lexicalScore?.toFixed?.(2) ?? '-',
    fin: tr?.finalScore?.toFixed?.(2) ?? '-',
    top: (r.nodes[0]?.title ?? '(空)').slice(0, 32),
    returned: r.nodes.length,
  });
}

console.log('命中 ' + buckets.hit + ' ｜近失(6–20) ' + buckets.near + ' ｜深失(>20) ' + buckets.deep + ' ｜完全没召回 ' + buckets.absent);
for (const s of samples.slice(0, 12)) {
  console.log('  「' + s.q + '」 gold=' + s.rank + ' lex=' + s.lex + ' fin=' + s.fin
    + ' 返回' + s.returned + '条 | 第1名=' + s.top);
}

store.close();
rmSync(dir, { recursive: true, force: true });
