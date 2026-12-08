/*
 * 真实语料评测（2026-12-06）：拿用户桌面的 1.md（真实对话记录）当语料。
 *
 * 为什么要它：合成集已经 100%，但那只能证明"引擎没有硬伤"。真实文本的难点不同 ——
 * 长度极不均匀、大量重复（同一段工具结果出现多次）、噪音多、术语密度高。
 *
 * 语料切分：按 `## USER` / `## ASSISTANT` / `## TOOL` 切块，只保留 ≥300 字符的块（短的没有信息量），
 * 去重（同一段正文只留一条），最多取 2000 条。
 *
 * 问题怎么来（关键是**不能自己编 gold**）：
 *   · 从块里挑一个**长数字/标识符**（sha、call_id、端口、日期、路径片段）——这类词在语料里天然稀有，
 *     用它提问，gold 就是那块；
 *   · 再混入 30 条**语料里不存在**的问题（问一个编造的项目名），看引擎会不会硬凑（弃权能力）。
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, localEmbed } from '../packages/kb/dist/index.js';

const src = '.she/tmp/real-conv.md';
const text = readFileSync(src, 'utf8');

const parts = text.split(/^## (USER|ASSISTANT|TOOL)$/m);
const blocks = [];
for (let i = 1; i + 1 < parts.length; i += 2) {
  const role = parts[i];
  const body = parts[i + 1].replace(/\r/g, '').trim();
  if (body.length < 300) continue;
  if (/\{\}\s*$/.test(body) && body.length < 400) continue; /* 空的工具结果 */
  blocks.push({ role, body });
}

/* 去重：同一段正文（前 200 字符做键）只留一条 —— 真实记录里重复极多。 */
const seen = new Set();
const uniq = [];
for (const b of blocks) {
  const key = b.body.slice(0, 200);
  if (seen.has(key)) continue;
  seen.add(key);
  uniq.push(b);
  if (uniq.length >= 2000) break;
}

const dir = mkdtempSync(join(tmpdir(), 'she-real-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 500, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g = engine.createGroup('real');
const ids = [];
const meta = [];
for (const b of uniq) {
  const first = b.body.split(/\r?\n/).find((l) => l.trim().length > 8) ?? b.body.slice(0, 60);
  const title = (b.role + ' · ' + first.trim()).slice(0, 120);
  const content = b.body.slice(0, 3000);
  const mem = engine.addMemoryMaintained(g.id, 'fact', title, content);
  ids.push(mem.id);
  store.putVector(mem.id, localEmbed(title + '\n' + content), 'local');
  meta.push({ id: mem.id, title, body: content });
}

/* 问题：只挑**在全部块里只出现一次**的 token（df==1），否则 gold 没有唯一答案。 */
const dfMap = new Map();
const tokenRe = /[0-9a-f]{8,}|[A-Za-z0-9_\-]{8,}\.ts|\d{4,}/g;
for (const m of meta) {
  const toks = new Set(m.body.match(tokenRe) ?? []);
  for (const t of toks) dfMap.set(t, (dfMap.get(t) ?? 0) + 1);
}

const cases = [];
for (let i = 0; i < meta.length && cases.length < 200; i++) {
  const m = meta[i];
  const toks = [...new Set(m.body.match(tokenRe) ?? [])].filter((t) => t.length >= 6 && dfMap.get(t) === 1);
  if (!toks.length) continue;
  const token = toks[(i * 7) % toks.length];
  cases.push({ kind: 'real-unique', q: '关于 ' + token + ' 那段是怎么处理的', gold: m.id });
}

/* 弃权：问语料里不存在的东西。 */
const fake = ['ZQX 项目的量子回滚协议', '阿尔法猎户座的缓存淘汰策略', '1997 年的三体部署脚本', 'Kubernetes 里的鲸鱼调度器'];
const abstain = [];
for (let i = 0; i < 30; i++) {
  abstain.push({ kind: 'abstain', q: fake[i % fake.length] + ' 第 ' + (i + 1) + ' 条', gold: null });
}

const K = 5;
const run = (name, pick, all) => {
  let hit = 0;
  for (const c of all) {
    const ranked = pick(c.q);
    if (c.gold && ranked.slice(0, K).includes(c.gold)) hit += 1;
  }
  const n = all.filter((c) => c.gold).length;
  if (!n) return;
  console.log(name + '：' + hit + '/' + n + ' recall@5 = ' + ((hit / n) * 100).toFixed(1) + '%');
};

console.log('语料：' + uniq.length + ' 条（去重后，来自 ' + blocks.length + ' 个 ≥300 字符的块）');
console.log('问题：' + cases.length + ' 条真实 token 题 + ' + abstain.length + ' 条弃权题');

run('结构通道        ', (q) => engine.query(q).nodes.map((n) => n.id), cases);
run('结构+向量        ', (q) => engine.fuseVectors(engine.query(q), localEmbed(q)).nodes.map((n) => n.id), cases);
run('结构+向量+重排   ', (q) => engine.rerankByLocalIdf(q, engine.fuseVectors(engine.query(q), localEmbed(q))).nodes.map((n) => n.id), cases);

/* 弃权：看"最高分"是否低到该说没有。这里只报数字，阈值留给下一步定。 */
let maxScores = [];
for (const c of abstain) {
  const r = engine.rerankByLocalIdf(c.q, engine.fuseVectors(engine.query(c.q), localEmbed(c.q)));
  const top = r.traces[0]?.finalScore ?? 0;
  maxScores.push(top);
}
maxScores.sort((a, b) => a - b);
const median = maxScores[Math.floor(maxScores.length / 2)];
console.log('弃权题的最高分中位数：' + median.toFixed(2) + '（真实题若普遍高于它，说明可用来定弃权地板）');

store.close();
rmSync(dir, { recursive: true, force: true });
