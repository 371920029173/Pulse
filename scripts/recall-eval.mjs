/*
 * 召回评测（v2，2026-12-06）。
 *
 * v1 的教训：1000 条记忆只有 80 种标题，"词命中"类问题面对 12 条同名记忆，top-5 装不下 ——
 * 那 27% 不是引擎弱，是**题目没有唯一答案**。所以每条记忆给一个唯一主语，题目围绕主语改写。
 *
 * 四类问题（各 125 条，共 500）：
 *   exact  直接给主语（编号）
 *   words  主语 + 主题词（少一个词）
 *   para   主语改写成"伽阿-042 号" + 形态词同义替换  ← 当前引擎的弱项
 *   noisy  para + 无关前缀
 *
 * 指标：recall@5，以及"每 1000 题丢几条"（(1-recall)×1000）。
 * 用户的目标是每 1000 条只丢 0.1%（= 1 条），即 recall 99.9%。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../packages/kb/dist/index.js';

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

const dir = mkdtempSync(join(tmpdir(), 'she-eval-'));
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
  const mem = engine.addMemoryMaintained(g.id, 'fact', subj + ' ' + topic + ' ' + shape, subj + '：' + topic + shape + '，已记录第 ' + (i % 7 + 1) + ' 种处理办法。');
  ids.push(mem.id);
  meta.push({ subj, topic, shape });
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
const stat = new Map();
for (const c of cases) {
  const r = engine.query(c.q);
  const top = r.nodes.slice(0, K).map((n) => n.id);
  const s = stat.get(c.kind) ?? { n: 0, hit: 0 };
  s.n += 1;
  if (top.includes(c.gold)) s.hit += 1;
  stat.set(c.kind, s);
}

console.log('语料 ' + N + ' 条（唯一主语），问题 ' + cases.length + ' 条，指标 recall@' + K);
let all = { n: 0, hit: 0 };
for (const [kind, s] of stat) {
  const rr = s.hit / s.n;
  console.log('  ' + kind.padEnd(6) + ' ' + String(s.hit).padStart(3) + '/' + s.n + '  recall ' + (rr * 100).toFixed(1) + '%  → 每 1000 题丢 ' + ((1 - rr) * 1000).toFixed(0) + ' 条');
  all.n += s.n; all.hit += s.hit;
}
const total = all.hit / all.n;
console.log('  合计     ' + all.hit + '/' + all.n + '  recall ' + (total * 100).toFixed(1) + '%  → 每 1000 题丢 ' + ((1 - total) * 1000).toFixed(0) + ' 条');

store.close();
rmSync(dir, { recursive: true, force: true });
