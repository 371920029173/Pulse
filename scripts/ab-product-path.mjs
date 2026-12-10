/*
 * 产品路径 A/B（2026-12-10）：不看引擎内部，走 `createKBTools → tools.execute('kb_query')`。
 *
 * 为什么必须这样测：前面所有数字都来自脚本直接调 engine。用户要的是"确实可用而且更好"，
 * 那就得量**模型真正看到的那个入口**：
 *   A  SHE_KB_LEXICAL_FIRST=0  （旧：结构共振 + 融合）
 *   B  SHE_KB_LEXICAL_FIRST=1  （新：词法优先，结构兜底）
 * 同一份语料、同一批四批题，只切环境变量。
 *
 * 判据仍然是 recall@5，按批次报最小值（用户：最低不能低于 96%）。
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../packages/kb/dist/index.js';
import { createKBTools } from '../packages/agent-runtime/dist/kb-tools.js';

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
  if (items.length >= 1200) break; /* 1200 条够看趋势，且跑得快 */
}

const dir = mkdtempSync(join(tmpdir(), 'ab-'));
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
const batches = [0, 1, 2, 3].map((b) => pool.slice(b * per, (b + 1) * per).slice(0, 60));

const tools = createKBTools(engine, {});
const K = 5;

async function measure(label) {
  const rates = [];
  for (const batch of batches) {
    let hit = 0;
    for (const c of batch) {
      const out = await tools.execute('kb_query', { query: c.q, limit: K });
      if (out.includes('[Node: ' + c.gold + ']')) hit += 1;
    }
    rates.push(batch.length ? hit / batch.length : NaN);
  }
  const valid = rates.filter((r) => !Number.isNaN(r));
  const floor = Math.min(...valid);
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
  console.log('  ' + label + ' ' + rates.map((r) => (r * 100).toFixed(1) + '%').join(' / ')
    + '  → 平均 ' + (avg * 100).toFixed(1) + '%  最低 ' + (floor * 100).toFixed(1) + '%'
    + (floor >= 0.96 ? '  ✅ ≥96%' : '  ❌ <96%'));
  return floor;
}

console.log('产品路径 A/B（kb_query 工具，' + items.length + ' 条语料，四批题各 ≤60）');

process.env.SHE_KB_LEXICAL_FIRST = '0';
await measure('A 旧（结构+融合）  ');

process.env.SHE_KB_LEXICAL_FIRST = '1';
await measure('B 新（词法优先+兜底）');

store.close();
rmSync(dir, { recursive: true, force: true });
