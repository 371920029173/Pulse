/*
 * 分量诊断（2026-12-06）：为什么 1.md 上只有 15.5%？
 *
 * 上一轮已经排除：查询形态（四种查询输出完全相同）、token 不可检索（小语料能命中）、
 * 组容量（引擎会自动分裂 part-N）。
 *
 * 这一步只回答一个问题：对一个失败的题，**gold 的三个分量各是多少**——
 *   lexicalScore  词法通道给了多少分
 *   finalScore    最终分（与阈值比）
 *   activation    结构激活有没有波及它
 *   rank          它排在整份返回列表的第几名（若 >20 说明根本没进候选池）
 *
 * 输出直接决定改哪里：lexical≈0 → 改词法打分；rank 很大 → 改候选生成。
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
  items.push(body);
  if (items.length >= 2000) break;
}

const dir = mkdtempSync(join(tmpdir(), 'she-diag-'));
const DB = join(dir, 'x.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 500, dormancyThresholdDays: 30,
  activationBudget: 200, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup('real');
const meta = [];
for (const body of items) {
  const first = body.split(/\r?\n/).find((l) => l.trim().length > 8) ?? body.slice(0, 60);
  const title = first.trim().slice(0, 120);
  const content = body.slice(0, 3000);
  const mem = engine.addMemoryMaintained(g.id, 'fact', title, content);
  store.putVector(mem.id, localEmbed(title + '\n' + content), 'local');
  meta.push({ id: mem.id, text: content });
}

const tokenRe = /[0-9a-f]{8,}|[A-Za-z0-9_\-]{8,}\.ts|\d{4,}/g;
const df = new Map();
for (const m of meta) for (const t of new Set(m.text.match(tokenRe) ?? [])) df.set(t, (df.get(t) ?? 0) + 1);

const cases = [];
for (let i = 0; i < meta.length && cases.length < 200; i++) {
  const toks = [...new Set(meta[i].text.match(tokenRe) ?? [])].filter((t) => t.length >= 6 && df.get(t) === 1);
  if (!toks.length) continue;
  cases.push({ token: toks[(i * 7) % toks.length], gold: meta[i].id });
}

console.log('语料 ' + items.length + ' 条，题 ' + cases.length + ' 条（token df==1）');

let shown = 0;
for (const c of cases) {
  const r = engine.query(c.token);
  const rank = r.nodes.findIndex((n) => n.id === c.gold);
  if (rank >= 0 && rank < 5) continue; /* 只看失败的 */
  const tr = r.traces.find((t) => t.nodeId === c.gold);
  const top = r.nodes[0];
  const topTr = top ? r.traces.find((t) => t.nodeId === top.id) : undefined;
  console.log('\n题：' + c.token);
  console.log('  返回条数 ' + r.nodes.length + '，扫描 ' + r.totalNodesScanned);
  console.log('  gold 排名 ' + (rank < 0 ? '未返回' : '#' + (rank + 1))
    + '  lexical=' + (tr?.lexicalScore?.toFixed?.(3) ?? 'n/a')
    + '  final=' + (tr?.finalScore?.toFixed?.(3) ?? 'n/a')
    + '  activation=' + (tr?.activationLevel?.toFixed?.(3) ?? 'n/a'));
  if (top) {
    console.log('  第 1 名：' + top.title.slice(0, 40)
      + '  final=' + (topTr?.finalScore?.toFixed?.(3) ?? 'n/a')
      + '  lexical=' + (topTr?.lexicalScore?.toFixed?.(3) ?? 'n/a'));
  }
  if (++shown >= 5) break;
}

store.close();
rmSync(dir, { recursive: true, force: true });
