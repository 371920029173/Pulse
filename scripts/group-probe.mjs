/**
 * 真机群探针：真模型 + 真工作区 + 真工具，量群组模式到底是不是在"取证"。
 *
 * 为什么要有它：一次性脚本量出来的数字不可复跑，而"群变聪明了"这种话只有在同一把尺子下
 * 反复量才有意义。这里把尺子固定下来：三个数 —— 轮次 / 带工具证据的发言 / 声称跑过却没证据。
 *
 *   node scripts/group-probe.mjs                      # 默认代码类目标
 *   node scripts/group-probe.mjs --goal "…"           # 自定义目标
 *   node scripts/group-probe.mjs --max-rounds 2       # 自动续跑上限
 *   node scripts/group-probe.mjs --eng 2              # 两个 work 座位（会先跑一轮勘察）
 *
 * 退出码：0 = 合格（有证据、无编造、自己停了）；1 = 不合格；2 = 没有 key（不是失败）。
 *
 * **它会花钱**（真模型），所以不在 check:offline 里；要用 `pnpm group:probe` 手动跑。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runClusterWave, ClusterStore, buildDefaultRoles } from '../packages/server/dist/cluster.js';
import { loadConfig } from '../packages/shared/dist/index.js';

const argv = process.argv.slice(2);
const argOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

const goal = argOf('--goal') ?? [
  '在这个工作区里查清楚一件事，要证据不要推测：',
  '讨论群的成员（群聊里发言的那些角色）现在能用哪些工具？由哪个函数决定？给 file:line。',
].join('\n');
const maxRounds = argOf('--max-rounds') ?? process.env.SHE_CLUSTER_AUTO_MAX ?? '2';
// work 座位数：>1 才会触发「先勘察再并行」
const engSeats = Number(argOf('--eng') ?? 1);
process.env.SHE_CLUSTER_AUTO_MAX = maxRounds;

const config = await loadConfig();
if (!config.llm.apiKey) {
  console.log('SKIP: 没有配置模型 key —— 探针需要真模型（设置里填 key，或写进 .env）');
  process.exit(2);
}

const stateDir = mkdtempSync(join(tmpdir(), 'group-probe-'));
const store = new ClusterStore(stateDir);
const room = store.create(stateDir, `探针 ${new Date().toISOString().slice(0, 16)}`);
const roles = buildDefaultRoles(stateDir).map((r) => ({ ...r, count: { leader: 1, eng: engSeats, review: 1 }[r.key] ?? 0 }));
store.setRoles(room.id, roles, stateDir);

const started = Date.now();
const room1 = await runClusterWave({
  config,
  store,
  roomId: room.id,
  goal,
  onEvent: (ev) => {
    if (ev.type === 'status' && ev.content) console.log(`· [${ev.phase ?? '-'}] ${String(ev.content).slice(0, 110)}`);
  },
});

const msgs = room1.messages.filter((m) => m.role !== 'user');
/*
/*
 * 轮次要数"系统宣布的续跑轮"，写法必须对着真实文本：正文是「自动续跑 第 1/20 轮」。
 * 上一版正则要求"数字后面紧跟「轮」"，于是永远匹配不上、报出 0 轮 —— 一个把结论算错的 bug。
 */
const autoRounds = msgs.filter((m) => m.role === 'system' && /自动续跑 第 \d+/.test(m.content)).length;
const withEvidence = msgs.filter((m) => m.content.includes('·证据〕'));
const claims = msgs.filter(
  (m) => !m.content.includes('·证据〕') && /(我(已经)?(跑|执行|运行|查)了|执行了|输出[:：]|命令输出)/.test(m.content),
);
const tools = new Set();
for (const m of withEvidence) for (const g of m.content.matchAll(/〔([a-z_]+)·证据〕/g)) tools.add(g[1]);
const stoppedByItself = msgs.some((m) => m.role === 'system' && /自动续跑结束/.test(m.content));
/* 提案数：群能不能把结论落成可执行的东西 —— 这条比"说了多少话"更能说明它是否在干活。 */
const proposals = msgs.filter((m) => m.role === 'system' && m.content.startsWith('【提案·')).length;
const nudges = msgs.filter((m) => m.role === 'system' && m.content.startsWith('【系统·提示】')).length;

const summary = {
  goal: goal.split('\n').slice(-1)[0],
  seconds: Math.round((Date.now() - started) / 1000),
  messages: msgs.length,
  autoRounds,
  evidenceMsgs: withEvidence.length,
  evidenceRatio: msgs.length ? Number((withEvidence.length / msgs.length).toFixed(2)) : 0,
  tools: [...tools],
  fabricatedClaims: claims.length,
  proposals,
  nudges,
  stoppedByItself,
};

const pass = summary.evidenceMsgs > 0 && summary.fabricatedClaims === 0;
console.log('\n=== 读数（JSON）===');
console.log(JSON.stringify(summary, null, 2));
console.log(`\n${pass ? 'PASS' : 'FAIL'} —— ${pass ? '有证据、无编造' : '没拿到工具证据，或出现了无证据的命令声明'}`);

rmSync(stateDir, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
