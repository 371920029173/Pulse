/*
 * 证伪测试（2026-12-06）：100% 是不是"编号唯一"撑起来的？
 *
 * 上一步测得 结构+向量+重排 = 100.0%（para/noisy 全 100）。这进步太大，必须先证伪：
 * 如果抬升来自"唯一编号只有 gold 有"，那真实语料里编号不唯一时就会崩。
 *
 * 做法：语料里加 500 条**同编号干扰项**（同 subj、不同主题/形态/正文），问题仍只认 gold。
 * 这时编号不再是判别信号，重排还能不能顶住，才是真本事。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore, localEmbed } from '../packages/kb/dist/index.js';

const topics = ['构建', '网络', '数据库', '上下文', '工具', '费用', '发布', '回滚', '权限', '打包'];
const shapes = ['超时', '报错', '变慢', '丢失', '冲突', '越界', '重复', '被拦'];
const syllable = ['阿', '贝', '伽', '德', '艾', '泽', '塔', '伊', '欧', '西', '兰', '缪'];
const syn = [['构建', '编译'], ['打包', '出包'], ['超时', '等很久没反应'], ['报错', '挂掉'], ['变慢', '卡'], ['丢失', '不见'], ['冲突', '打架'], ['越界', '跑到工作区外'], ['重复', '又一遍'], ['被拦', '不让跑'], ['工具', '命令行']];
const swap = (s) => { let o = s; for (const [a, b] of syn) o = o.split(a).join(b); return o; };

const dir = mkdtempSync(join(tmpdir(), 'she-falsify-'));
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
const subjOf = (i) => syllable[i % syllable.length] + syllable[Math.floor(i / syllable.length) % syllable.length] + '-' + String(i + 1).padStart(3, '0');

for (let i = 0; i < N; i++) {
  const subj = subjOf(i);
  const topic = topics[i % topics.length];
  const shape = shapes[Math.floor(i / topics.length) % shapes.length];
  const mem = engine.addMemoryMaintained(g.id, 'fact', subj + ' ' + topic + ' ' + shape, subj + '：' + topic + shape + '，已记录第 ' + (i % 7 + 1) + ' 种处理办法。');
  ids.push(mem.id); meta.push({ subj, topic, shape });
  store.putVector(mem.id, localEmbed(subj + ' ' + topic + ' ' + shape), 'local');
}

/* 干扰项：同编号、不同主题/形态，正文也不一样 —— 编号不再是唯一判别信号。 */
const gd = engine.createGroup('distract');
for (let i = 0; i < 500; i++) {
  const subj = subjOf(i % N);
  const topic = topics[(i + 3) % topics.length];
  const shape = shapes[(i + 5) % shapes.length];
  const mem = engine.addMemoryMaintained(gd.id, 'fact', subj + ' ' + topic + ' ' + shape, subj + '：' + topic + shape + '，另一份记录第 ' + (i % 5 + 1) + ' 条。');
  store.putVector(mem.id, localEmbed(subj + ' ' + topic + ' ' + shape), 'local');
}

const cases = [];
for (let i = 0; i < 125; i++) { const k = (i * 8) % N; cases.push({ kind: 'exact', q: meta[k].subj, gold: ids[k] }); }
for (let i = 0; i < 125; i++) { const k = (i * 7 + 3) % N; cases.push({ kind: 'words', q: meta[k].subj + ' ' + meta[k].topic, gold: ids[k] }); }
for (let i = 0; i < 125; i++) { const k = (i * 11 + 5) % N; cases.push({ kind: 'para', q: meta[k].subj.replace('-', '号') + ' 那个项目' + swap(meta[k].shape) + '怎么弄', gold: ids[k] }); }
for (let i = 0; i < 125; i++) { const k = (i * 13 + 7) % N; cases.push({ kind: 'noisy', q: '顺便问一下，' + meta[k].subj.replace('-', '号') + ' 最近' + swap(meta[k].shape) + '了，你那边遇到过吗，大概怎么处理比较好', gold: ids[k] }); }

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
  let all = { n: 0, hit: 0 }; const parts = [];
  for (const kind of ['exact', 'words', 'para', 'noisy']) {
    const s = stat.get(kind); parts.push(kind + ' ' + ((s.hit / s.n) * 100).toFixed(1) + '%');
    all.n += s.n; all.hit += s.hit;
  }
  const t = all.hit / all.n;
  console.log(name + '：' + parts.join(' | ') + ' → 合计 ' + (t * 100).toFixed(1) + '%（每 1000 题丢 ' + ((1 - t) * 1000).toFixed(0) + ' 条）');
};

console.log('语料：1000 条 gold + 500 条同编号干扰项');
run('结构+向量        ', (q) => engine.fuseVectors(engine.query(q), localEmbed(q)).nodes.map((n) => n.id));
run('结构+向量+重排   ', (q) => engine.rerankByLocalIdf(q, engine.fuseVectors(engine.query(q), localEmbed(q))).nodes.map((n) => n.id));

store.close();
rmSync(dir, { recursive: true, force: true });
