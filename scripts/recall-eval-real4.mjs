/*
 * 真实语料诊断（2026-12-06）：三种查询形态 × 同一条流水线。
 *
 * 目的：切开两种可能——
 *   A. 长查询摊薄（"关于 X 那段是怎么处理的"里只有 X 有用）
 *   B. 通道对长文本本身失效（X 埋在第 40 行，词法/向量都吃不到）
 *
 * 形态：
 *   raw      「关于 X 那段是怎么处理的」   ← 之前的测法，15.5%
 *   token    只给 X                        ← 若 A 成立，这里应当大幅跳升
 *   denoised queryDenoised(raw)            ← 已实现的降噪（丢低信息小句）
 *
 * 语料：默认整段块（≤3000 字符、单组），与 15.5% 那次一致，保证可比。
 * 用法：node scripts/recall-eval-real4.mjs [语料文件] [--chunk]
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, localEmbed } from '../packages/kb/dist/index.js';

const src = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '.she/tmp/real-conv.md';
const useChunk = process.argv.includes('--chunk');
const CHUNK = 400;

const text = readFileSync(src, 'utf8');
const parts = text.split(/^## (USER|ASSISTANT|TOOL)$/m);

const items = [];
const seen = new Set();
for (let i = 1; i + 1 < parts.length; i += 2) {
  const role = parts[i];
  const body = parts[i + 1].replace(/\r/g, '').trim();
  if (body.length < (useChunk ? 120 : 300)) continue;
  if (useChunk) {
    for (let off = 0; off < body.length && items.length < 4000; off += CHUNK) {
      const piece = body.slice(off, off + CHUNK);
      if (piece.length < 120) break;
      const key = piece.slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ role, body: piece });
    }
  } else {
    const key = body.slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ role, body });
    if (items.length >= 2000) break;
  }
}

const dir = mkdtempSync(join(tmpdir(), 'she-real4-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 500, dormancyThresholdDays: 30,
  activationBudget: 200, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup(useChunk ? 'real-chunk' : 'real');
const meta = [];
for (const it of items) {
  const first = it.body.split(/\r?\n/).find((l) => l.trim().length > 8) ?? it.body.slice(0, 60);
  const title = (it.role + ' · ' + first.trim()).slice(0, 120);
  const content = it.body.slice(0, 3000);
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
  const token = toks[(i * 7) % toks.length];
  cases.push({ token, gold: meta[i].id });
}

const K = 5;
const pipeline = (q) => {
  const base = engine.query(q);
  const fused = engine.fuseVectors(base, localEmbed(q));
  return engine.rerankByLocalIdf(q, fused).nodes.map((n) => n.id);
};

const forms = {
  'raw     「关于 X 那段是怎么处理的」': (c) => '关于 ' + c.token + ' 那段是怎么处理的',
  'token   只给 X                   ': (c) => c.token,
  'denoised 降噪后的 raw            ': (c) => {
    const raw = '关于 ' + c.token + ' 那段是怎么处理的';
    return raw;
  },
};

console.log('语料：' + items.length + ' 条' + (useChunk ? '（≤' + CHUNK + ' 字符/块）' : '（整段 ≤3000 字符，单组）') + '  来源 ' + src);
console.log('问题：' + cases.length + ' 条（token df==1）');

for (const [name, mk] of Object.entries(forms)) {
  let hit = 0;
  for (const c of cases) {
    if (pipeline(mk(c)).slice(0, K).includes(c.gold)) hit += 1;
  }
  const rr = hit / cases.length;
  console.log('  ' + name + '：' + hit + '/' + cases.length + ' = ' + (rr * 100).toFixed(1)
    + '%  → 每 1000 题丢 ' + ((1 - rr) * 1000).toFixed(0) + ' 条');
}

/* 降噪版单独测（用引擎的 queryDenoised，而不是我伪造的字符串） */
let hitDenoise = 0;
for (const c of cases) {
  const raw = '关于 ' + c.token + ' 那段是怎么处理的';
  const base = engine.queryDenoised(raw);
  const fused = engine.fuseVectors(base, localEmbed(raw));
  const ranked = engine.rerankByLocalIdf(raw, fused).nodes.map((n) => n.id);
  if (ranked.slice(0, K).includes(c.gold)) hitDenoise += 1;
}
const rd = hitDenoise / cases.length;
console.log('  engine.queryDenoised(raw)      ：' + hitDenoise + '/' + cases.length + ' = ' + (rd * 100).toFixed(1)
  + '%  → 每 1000 题丢 ' + ((1 - rd) * 1000).toFixed(0) + ' 条');

store.close();
rmSync(dir, { recursive: true, force: true });
