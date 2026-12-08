/*
 * 召回评测（v3，2026-12-06）：加一条对照 —— 结构通道 vs 结构+本地向量。
 *
 * 为什么加：r1 调研发现我们的 para/noisy miss 集中在"主语形态变化"（伽阿-042 ↔ 伽阿号042）。
 * 字符 bigram 通道（localEmbed）本来就是为这种情况准备的，但**从没在评测集上量过它对召回的贡献**。
 * 不量就接进默认路径，等于重复"向量权重拍脑袋"的错误。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, localEmbed } from '../packages/kb/dist/index.js';

const topics = ['构建', '网络', '数据库', '上下文', '工具', '费用', '发布', '回滚', '权限', '打包'];
const shapes = ['超时', '报错', '变慢', '丢失', '冲突', '越界', '重复', '被拦'];
const syllable = ['阿', '贝', '伽', '德', '艾', '泽', '塔', '伊', '欧', '西', '兰', '缪'];
const syn = [
  ['构建', '编译'], ['打包', '出包'], ['超时', '等很久没反应'], ['报错', '挂掉'],
  ['变慢', '卡'], ['丢失', '不见'], ['冲突', '打架'], ['越界', '跑到工作区外'],
  ['重复', '又一遍'], ['被拦', '不让跑'], ['数据库', '库'], ['上下文', '会话'],
  ['权限', '审批'], ['回滚', '退回'], ['发布', '上线'], ['工具', '命令行'],
];
const swap = (s) => { let o = s; for (const [a, b] of syn) o = o.split(a).join(b); return o; };

const dir = mkdtempSync(join(tmpdir(), 'she-eval3-'));
const DB = join(dir, 'kb.sqlite');
const store = new KBStore(DB);
const engine = new GroupKBEngine(store, {
  dbPath: DB, maxChildrenBeforeSplit: 500, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const N = 1000;
const ids = [];
const meta = [];
const g = engine.createGroup('eval');
for (let i = 0; i < N; i++) {
  const subj = syllable[i % syllable.length] + syllable[Math.floor(i / syllable.length) % syllable.length] + '-' + String(i + 1).padStart(3, '0');
  const topic = topics[i % topics.length];
  const shape = shapes[Math.floor(i / topics.length) % shapes.length];
  const title = subj + ' ' + topic + ' ' + shape;
  const content = subj + '：' + topic + shape + '，已记录第 ' + (i % 7 + 1) + ' 种处理办法。';
  const mem = engine.addMemoryMaintained(g.id, 'fact', title, content);
  ids.push(mem.id);
  meta.push({ subj, topic, shape });
  store.putVector(mem.id, localEmbed(title + '\n' + content), 'local-char-ngram-256');
}

const cases = [];
for (let i = 0; i < 125; i++) { const k = (i * 8) % N; cases.push({ kind: 'exact', q: meta[k].subj, gold: ids[k] }); }
for (let i = 0; i < 125; i++) { const k = (i * 7 + 3) % N; cases.push({ kind: 'words', q: meta[k].subj + ' ' + meta[k].topic, gold: ids[k] }); }
for (let i = 0; i < 125; i++) {
  const k = (i * 11 + 5) % N;
  cases.push({ kind: 'para', q: meta[k].subj.replace('-', '号') + ' 那个项目' + swap(meta[k].shape) + '怎么弄', gold: ids[k] });
}
for (let i = 0; i < 125; i++) {
  const k = (i * 13 + 7) % N;
  cases.push({ kind: 'noisy', q: '顺便问一下，' + meta[k].subj.replace('-', '号') + ' 最近' + swap(meta[k].shape) + '了，你那边遇到过吗，大概怎么处理比较好', gold: ids[k] });
}

const K = 5;
const run = (name, pick) => {
  const stat = new Map();
  for (const c of cases) {
    const ranked = pick(c.q);
    const s = stat.get(c.kind) ?? { n: 0, hit: 0 };
    s.n += 1;
    if (ranked.slice(0, K).includes(c.gold)) s.hit += 1;
    stat.set(c.kind, s);
  }
  let all = { n: 0, hit: 0 };
  const parts = [];
  for (const kind of ['exact', 'words', 'para', 'noisy']) {
    const s = stat.get(kind);
    const rr = s.hit / s.n;
    parts.push(kind + ' ' + (rr * 100).toFixed(1) + '%');
    all.n += s.n; all.hit += s.hit;
  }
  const total = all.hit / all.n;
  console.log(name + '：' + parts.join(' | ') + ' → 合计 ' + (total * 100).toFixed(1)
    + '%（每 1000 题丢 ' + ((1 - total) * 1000).toFixed(0) + ' 条）');
};

run('结构通道        ', (q) => engine.query(q).nodes.map((n) => n.id));

run('结构+向量+重排 ', (q) => {
  const base = engine.query(q);
  const fused = engine.fuseVectors(base, localEmbed(q));
  return engine.rerankByLocalIdf(q, fused).nodes.map((n) => n.id);
});
run('结构+本地向量   ', (q) => {
  const base = engine.query(q);
  const fused = engine.fuseVectors(base, localEmbed(q));
  return fused.nodes.map((n) => n.id);
});

run('纯向量          ', (q) => engine.vectorNeighbours(localEmbed(q), 50).map((v) => v.id));

run('结构(分解)      ', (q) => engine.queryMulti(q).nodes.map((n) => n.id));

run('结构+向量(分解) ', (q) => {
  const base = engine.queryMulti(q);
  const fused = engine.fuseVectors(base, localEmbed(q));
  return fused.nodes.map((n) => n.id);
});

store.close();
rmSync(dir, { recursive: true, force: true });
