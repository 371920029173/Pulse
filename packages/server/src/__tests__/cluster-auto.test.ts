/**
 * Work groups keep going in automation mode when the leader's summary hands out work.
 *
 * Regression (room 55c2ec65, "寻找C盘的垃圾文件"): the leader closed the only wave with
 * "@研发1 @研发2 @研发3 开工 … @审查 准备终版复核" and the room went idle — `runClusterWave` ran one fixed
 * pass per user message and never read the summary. Also covers the shared group plan, the caps,
 * stop, and that the transcript stays append-only (DeepSeek prefix cache).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LLMMessage, LLMProvider, SheConfig, StreamChunk, ToolDefinition } from '@she/shared';
import { PlanStore } from '@she/agent-runtime';
import { ClusterStore, buildDefaultRoles, parseAssignments, runClusterWave, stopClusterRun } from '../cluster.js';
import {
  clusterAutoSettings,
  createGroupPlanTools,
  decideContinuation,
  groupPlanSession,
  isSubstantiveRound,
  mentionedMembers,
  type AutoMember,
} from '../cluster-auto.js';

let dir: string;
const ENV_KEYS = ['SHE_CLUSTER_AUTO', 'SHE_CLUSTER_AUTO_MAX', 'SHE_CLUSTER_AUTO_STALL', 'SHE_CLUSTER_PLAN'];
let savedEnv: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'she-cluster-auto-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const ROOM_55C2 = [
  { id: 'leader', name: '领导', phase: 'lead' },
  { id: 'eng#1', name: '研发1', phase: 'work' },
  { id: 'eng#2', name: '研发2', phase: 'work' },
  { id: 'eng#3', name: '研发3', phase: 'work' },
  { id: 'review', name: '审查', phase: 'review' },
] as AutoMember[];

describe('decideContinuation', () => {
  it('room 55c2ec65: the leader assigning work in the summary continues with exactly those members', () => {
    const d = decideContinuation({
      members: ROOM_55C2,
      roundStartedAt: Date.now(),
      roundMessages: [
        { role: 'user', name: '用户', content: '寻找C盘的垃圾文件' },
        { role: 'eng#1', name: '研发1', content: '【研发1 · 系统级只读扫描方案 v1】…' },
        { role: 'review', name: '审查', content: '【审查 · 安全分级与验收口径 v1】…' },
        {
          role: 'leader',
          name: '领导',
          content: '【领导 · 汇总与下一步裁决】\n**4. 交付与时间** 研发1/2/3 按上述口径重跑。\n'
            + '@研发1 @研发2 @研发3 开工，回报只贴：总大小、Top5 目录、被拒目录数、是否达标。@审查 准备终版复核。',
        },
      ],
    });
    assert.equal(d.proceed, true, d.reason);
    assert.deepEqual(d.targets.map((m) => m.name), ['研发1', '研发2', '研发3', '审查']);
  });

  it('stops on a question to the user, on 【收工】, and when nothing is assigned', () => {
    const base = { members: ROOM_55C2, roundStartedAt: Date.now() };
    const ask = decideContinuation({ ...base, roundMessages: [{ role: 'leader', name: '领导', content: '@研发1 扫哪个盘？' }] });
    assert.equal(ask.proceed, false);
    assert.match(ask.reason, /回答问题/);
    const done = decideContinuation({ ...base, roundMessages: [{ role: 'leader', name: '领导', content: '研发1：已完成。【收工】' }] });
    assert.equal(done.proceed, false);
    const idle = decideContinuation({ ...base, roundMessages: [{ role: 'leader', name: '领导', content: '总结：报告见上。' }] });
    assert.equal(idle.proceed, false);
  });

  it('a member promising more work is picked up even without a mention', () => {
    const d = decideContinuation({
      members: ROOM_55C2,
      roundStartedAt: Date.now(),
      roundMessages: [
        { role: 'eng#2', name: '研发2', content: '方案如上，我接下来去执行扫描并回填表格。' },
        { role: 'leader', name: '领导', content: '汇总：方向没问题。' },
      ],
    });
    assert.equal(d.proceed, true);
    assert.deepEqual(d.targets.map((m) => m.name), ['研发2']);
  });

  /**
   * 用户自己的 @ 必须有实际效果。
   *
   * 报告出来的是"单轮"观感：领导汇报而不分派（"总结：报告见上。"）时这一轮就结束了，目标没做完却
   * 要用户再来推一次。用户点名过的成员不该等这个——那是房间里最强的指令。
   */
  it('a user mention keeps the wave going when the leader only reports', () => {
    const workers = ROOM_55C2.filter((m) => m.phase !== 'lead');
    const mention = mentionedMembers('@研发1 复查 C 盘，顺便把日志贴出来', workers);
    assert.deepEqual(mention.map((m) => m.name), ['研发1'], '先证明 goal 里确实解析出了点名');

    const base = {
      members: ROOM_55C2,
      roundStartedAt: Date.now(),
      roundMessages: [{ role: 'leader', name: '领导', content: '总结：报告见上。' }],
    };
    // 没有点名时，仍然是原来的规则：没有分派就停。
    assert.equal(decideContinuation(base).proceed, false);
    // 点名后继续，且目标就是被点的人。
    const d = decideContinuation({ ...base, userDirective: mention });
    assert.equal(d.proceed, true, d.reason);
    assert.deepEqual(d.targets.map((m) => m.name), ['研发1']);
    assert.ok(d.why.some((w) => w.includes('用户点名')), d.why.join('；'));
  });

  it('a user mention adds to the leader\'s assignment instead of replacing it', () => {
    const workers = ROOM_55C2.filter((m) => m.phase !== 'lead');
    const d = decideContinuation({
      members: ROOM_55C2,
      roundStartedAt: Date.now(),
      roundMessages: [{ role: 'leader', name: '领导', content: '@研发3 接着跑。' }],
      userDirective: mentionedMembers('@研发1 你也看一下', workers),
    });
    assert.equal(d.proceed, true);
    // 顺序按成员表来（不是按插入顺序）：研发1 在研发3 之前。
    assert.deepEqual(d.targets.map((m) => m.name), ['研发1', '研发3']);
  });

  /**
   * 点名的效力不能盖过明确收口，否则一次点名会让房间一直跑到轮数上限。
   */
  it('a user mention does NOT override 收工 or a question to the user', () => {
    const workers = ROOM_55C2.filter((m) => m.phase !== 'lead');
    const directive = mentionedMembers('@研发1 去做', workers);
    const done = decideContinuation({
      members: ROOM_55C2,
      roundStartedAt: Date.now(),
      roundMessages: [{ role: 'leader', name: '领导', content: '全部完成。【收工】' }],
      userDirective: directive,
    });
    assert.equal(done.proceed, false, done.reason);
    assert.match(done.reason, /收工/);
    const ask = decideContinuation({
      members: ROOM_55C2,
      roundStartedAt: Date.now(),
      roundMessages: [{ role: 'leader', name: '领导', content: '先清理哪个目录？' }],
      userDirective: directive,
    });
    assert.equal(ask.proceed, false, ask.reason);
    assert.match(ask.reason, /回答问题/);
  });
});

describe('mentionedMembers', () => {
  const seats = ROOM_55C2.filter((m) => m.phase !== 'lead');
  it('a role name addresses every seat; a seat name only that seat', () => {
    assert.deepEqual(mentionedMembers('@研发 继续', seats).map((m) => m.name), ['研发1', '研发2', '研发3']);
    assert.deepEqual(mentionedMembers('@研发2 补扫', seats).map((m) => m.name), ['研发2']);
    assert.deepEqual(mentionedMembers('@全体 开工', seats).length, seats.length);
  });
  it('a 分工 row counts, a row reporting a finished result does not', () => {
    assert.deepEqual(mentionedMembers('- 研发1：补扫 Prefetch', seats).map((m) => m.name), ['研发1']);
    assert.deepEqual(mentionedMembers('- 研发1：已完成，清单已交付', seats), []);
  });
});

describe('isSubstantiveRound', () => {
  it('acknowledgements and repeats are not progress; new work is', () => {
    const earlier = [{ role: 'eng#1', name: '研发1', content: '系统临时目录合计 3.2GB，Top5 如下：……（很长的一段具体结果）' }];
    assert.equal(isSubstantiveRound([{ role: 'eng#1', name: '研发1', content: '收到，我会按口径重跑。' }], earlier, ROOM_55C2), false);
    assert.equal(isSubstantiveRound([{ ...earlier[0] }], earlier, ROOM_55C2), false);
    assert.equal(
      isSubstantiveRound([{ role: 'eng#1', name: '研发1', content: '重跑完成：C:\\Windows\\Temp 1.1GB，Temp 2.0GB，被拒目录 3 个，达标。' }], earlier, ROOM_55C2),
      true,
    );
  });
});

describe('clusterAutoSettings', () => {
  it('follows automation mode and the env caps', () => {
    assert.equal(clusterAutoSettings({ automationMode: true }, {}).enabled, true);
    assert.equal(clusterAutoSettings({ automationMode: true }, {}).maxRounds, 20);
    assert.equal(clusterAutoSettings({ automationMode: false }, {}).enabled, false);
    assert.equal(clusterAutoSettings({ automationMode: true }, { SHE_CLUSTER_AUTO: '0' }).enabled, false);
    assert.equal(clusterAutoSettings({ automationMode: true }, { SHE_CLUSTER_AUTO_MAX: '3' }).maxRounds, 3);
  });
});

describe('createGroupPlanTools', () => {
  it('scopes plans to the room', async () => {
    const other = new PlanStore(dir, 'chat-1').create('别的会话', ['a']);
    const tools = createGroupPlanTools(dir, 'r1');
    assert.deepEqual(tools.definitions.map((d) => d.name).sort(), ['plan_add_steps', 'plan_create', 'plan_get', 'plan_update']);
    assert.match(await tools.execute('plan_update', { step_id: 's1', status: 'done' }), /还没有计划/);
    assert.match(await tools.execute('plan_create', { title: 'G', steps: ['研发：扫描', '审查：复核'] }), /Created plan/);
    assert.match(await tools.execute('plan_create', { title: 'G2', steps: ['x'] }), /已经有进行中的计划/);
    /*
     * 别的会话的计划 id 在群里**查不到**，而不是"查到了然后拒绝"。
     *
     * 2026-09-27 起计划按会话分文件：群计划存在 `groupPlanSession('r1')` 那个会话的目录里，chat-1 的
     * 计划在另一个文件。所以拿 chat-1 的 plan_id 来改，报的是"计划不存在"——旧断言（"不是本群的计划"）
     * 属于"一份文件 + 读时过滤"的时代，那时只能靠比较 sessionId 才挡得住。
     */
    assert.match(await tools.execute('plan_update', { plan_id: other.id, step_id: 's1', status: 'done' }), /plan not found/);
    assert.match(await tools.execute('plan_update', { step_id: 's1', status: 'done' }), /已更新/);
    assert.equal(tools.current()?.sessionId, groupPlanSession('r1'));
    assert.equal(tools.current()?.steps[0].status, 'done');
    // 群动不了别的会话的计划：它还在自己的文件里，状态没被改。
    assert.equal(new PlanStore(dir, 'chat-1').get(other.id)?.steps[0].status, 'active');
  });
});

// ─── runClusterWave with a scripted model ───────────────────────────────────

interface Call { name: string; phase: string; user: string; tools?: ToolDefinition[] }
type Script = (c: Call, n: number, msgs: LLMMessage[]) => Partial<LLMMessage> | Promise<Partial<LLMMessage>>;

function fakeFactory(script: Script, calls: Call[]) {
  const perMember = new Map<string, number>();
  return (): LLMProvider => ({
    name: 'fake',
    async chat(messages, tools, onChunk?: (c: StreamChunk) => void) {
      const sys = String(messages[0]?.content ?? '');
      const name = /你是：([^（\n]+)（/.exec(sys)?.[1] ?? '?';
      const phase = /阶段：([^\n]+)/.exec(sys)?.[1] ?? '?';
      const call = { name, phase, user: String(messages[1]?.content ?? ''), tools };
      // Only the first request of a member turn counts as a turn (tool follow-ups do not).
      if (messages.length === 2) calls.push(call);
      const n = perMember.get(name) ?? 0;
      if (messages.length === 2) perMember.set(name, n + 1);
      const out = await script(call, messages.length === 2 ? n : n - 1, messages);
      if (out.content) onChunk?.({ type: 'text', content: out.content });
      return { role: 'assistant', content: out.content ?? '', tool_calls: out.tool_calls };
    },
  });
}

function setup(roles: Record<string, number> = { leader: 1, eng: 1, review: 1 }) {
  const store = new ClusterStore(dir);
  const room = store.create(dir, 't');
  const all = buildDefaultRoles(dir).map((r) => ({ ...r, count: roles[r.key] ?? 0 }));
  store.setRoles(room.id, all, dir);
  const config = {
    llm: { apiKey: 'k', provider: 'openai', model: 'm', baseUrl: 'http://x', maxTokens: 1, temperature: 0 },
    workspace: { root: dir },
    automationMode: true,
  } as unknown as SheConfig;
  return { store, roomId: room.id, config };
}

const OUTPUTS = [
  '系统临时目录：C:\\Windows\\Temp 共 1.2GB，其中 7 天前的文件 980MB，可安全清理。',
  '用户缓存：Chrome Cache 640MB、Edge Cache 210MB、缩略图缓存 90MB，均可重建。',
  '更新残留：SoftwareDistribution\\Download 2.3GB；Windows.old 不存在；CBS 日志 150MB。',
  '大文件 Top5：hiberfil.sys 6.4GB（KEEP）、pagefile.sys 4GB（KEEP）、D3DSCache 300MB（SAFE）。',
  '重复文件线索：Downloads 下 3 组安装包重复，合计 1.1GB，需用户确认后处理。',
];
const work = (i: number) => OUTPUTS[(i - 1) % OUTPUTS.length];

  /*
   * 证据板：一个成员查到的东西，后面的成员在提示里看得到。
   *
   * 这条判据针对的是真实发生过的浪费——同一件事被三个人各查一遍，或者三个人都没查，
   * 因为"谁查到了什么"只散落在几千字的聊天记录里。
   */
  /*
   * 空转判据：连续两轮"只有推演、没有一条工具证据"就叫停。
   *
   * 真实事故是 2026-11-08 的一场群：七个成员十几轮讨论"项目在哪个目录"，每轮都写得很长很正式，
   * 但没有一条 file:line、没有一个命令输出，而 stallRounds 默认 0 所以没人喊停。
   * 这条判据看的是"有没有证据"——比"写得像不像产出"难伪造得多。
   */
  it('连续两轮零工具证据就停（不靠 stallRounds）', async () => {
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: '看看这个项目',
      providerFactory: fakeFactory((c) => {
        if (c.name === '领导') return { content: '裁决：@研发 继续把方案写细一点，@审查 跟上。' };
        // 长、正式、像产出，但没有任何工具调用 —— 就是空转的样子。
        return { content: `${c.name}：我建议从三个方向推进，第一是边界，第二是接口，第三是验收口径，`.repeat(4) };
      }, calls),
    });
    const sys = room.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    assert.match(sys, /没有任何工具证据/);
    assert.ok(calls.filter((c) => c.name === '研发').length <= 3, '不该一路转到上限');
  });

  /*
   * 多座位去重：领导点了名，没被点到的人这一轮不说话。
   *
   * 依据是真群里的原样——领导写清 "@研发1 做适配层"，但每个 work 座位都被叫起来，
   * 于是没被分到的人照样写出完整方案，三份互相不兼容，还要再花一轮对齐。
   */
  /*
   * 先勘察、再并行：两个 work 座位时，第一波是"勘察"（只交发现），第二波才是"并行产出"。
   * 快照式并行看不到彼此正在写什么，所以把事实先攒到证据板上，方案波从同一份事实出发。
   */
  it('两个 work 座位：先来一轮勘察，再并行出方案', async () => {
    const { store, roomId, config } = setup({ leader: 1, eng: 2, review: 1 });
    const calls: Call[] = [];
    await runClusterWave({
      config, store, roomId, goal: 'x',
      providerFactory: fakeFactory((c) => {
        if (c.phase === '汇总与下一步') return { content: '【收工】' };
        return { content: `${c.name} 勘察/方案` };
      }, calls),
    });
    const phases = calls.filter((c) => c.phase !== '拆解与分工' && c.phase !== '汇总与下一步').map((c) => c.phase);
    assert.ok(phases.includes('勘察'), '必须有一轮勘察');
    assert.ok(phases.indexOf('勘察') < phases.indexOf('并行产出'), '勘察要排在方案波之前');
    // 勘察波的 system 里必须写清"只交发现，不写方案"
    const reconCall = calls.find((c) => c.phase === '勘察');
    assert.ok(reconCall, '勘察轮要真的发生');
  });

  it('提案：成员能用 propose_change 把结论写成系统消息', async () => {
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: 'x',
      providerFactory: fakeFactory((c, n, msgs) => {
        if (c.phase === '汇总与下一步') return { content: '【收工】' };
        if (c.name === '研发' && msgs.length === 2) {
          return {
            content: '',
            tool_calls: [{ id: 'p1', type: 'function', function: { name: 'propose_change', arguments: JSON.stringify({ file: 'packages/server/src/cluster.ts', why: '群里没有写权限', how: '加 propose_change 工具' }) } }],
          } as Partial<LLMMessage>;
        }
        return { content: `${c.name} 完成` };
      }, calls),
    });
    const prop = room.messages.find((m) => m.role === 'system' && m.content.includes('【提案·'));
    assert.ok(prop, '提案要落成系统消息');
    assert.match(prop!.content, /文件：packages\/server\/src\/cluster\.ts/);
    assert.match(prop!.content, /为什么：/);
    assert.match(prop!.content, /怎么做：/);
  });

  it('多座位去重：没被分到的 work 座位这一轮不说话', async () => {
    const { store, roomId, config } = setup({ leader: 1, eng: 2, review: 1 });
    const work = store.get(roomId)!.members.filter((m) => m.phase === 'work').map((m) => m.name);
    assert.equal(work.length, 2, '这个用例需要两个 work 座位');
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: 'x',
      providerFactory: fakeFactory((c) => {
        if (c.phase === '拆解与分工') return { content: `@${work[0]} 做A` };
        if (c.phase === '汇总与下一步') return { content: '【收工】' };
        return { content: `${c.name} 完成` };
      }, calls),
    });
    const spoken = new Set(calls.map((c) => c.name));
    assert.ok(spoken.has(work[0]), '被分到的人要发言');
    assert.ok(!spoken.has(work[1]), '没被分到的人这一轮不该发言');
    const sys = room.messages.find((m) => m.role === 'system' && m.content.includes('先不说话'));
    assert.ok(sys, '分工消息要写明谁这轮不说话');
    assert.ok(sys!.content.includes(work[1]!), '分工消息要点名没被分到的那个人');
  });

  it('证据板：一个人查到的，后面的人看得到（谁 / 用什么 / 查到了什么）', async () => {
    const { store, roomId, config } = setup();
    (config as unknown as { sandbox: unknown }).sandbox = { allowAllCommands: false };
    const calls: Call[] = [];
    await runClusterWave({
      config, store, roomId, goal: '看看这个项目',
      providerFactory: fakeFactory((c, n, msgs) => {
        if (c.name === '研发') {
          if (msgs.length === 2) {
            return {
              content: '',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fs_list', arguments: '{"path":"."}' } }],
            } as Partial<LLMMessage>;
          }
          return { content: '目录已列，见证据。' };
        }
        return { content: `${c.name}：收到。` };
      }, calls),
    });
    const review = calls.find((c) => c.name === '审查');
    assert.ok(review, '审查必须发过言');
    assert.match(review!.user, /本轮已有的证据/, '后面的成员必须拿到证据板');
    assert.match(review!.user, /研发 用 fs_list/, '证据板要写清谁用什么查到了什么');
  });

describe('领导分工（parseAssignments）', () => {
  it('把 @名字 后面的任务切给对应的人，不把下一句带进来', () => {
    const m = parseAssignments('裁决：@研发1 做适配层。@研发2 做数据流，@审查 出验收口径。', ['研发1', '研发2', '审查']);
    assert.equal(m.get('研发1'), '做适配层。');
    assert.equal(m.get('研发2'), '做数据流，');
    assert.equal(m.get('审查'), '出验收口径。');
  });

  it('【关键】长名字优先：@研发1 不会被 @研发 抢走', () => {
    const m = parseAssignments('@研发1 做适配层 @研发 其余人待命', ['研发', '研发1']);
    assert.equal(m.get('研发1'), '做适配层');
    assert.equal(m.get('研发'), '其余人待命');
  });

  it('分工文本去掉首尾引号/括号（真机跑出来过 「研发→\" 抢在」）', () => {
    const m = parseAssignments('@研发 "抢在这块，别动别人的"；@审查 「核对白名单」', ['研发', '审查']);
    assert.equal(m.get('研发'), '抢在这块，别动别人的');
    assert.equal(m.get('审查'), '「核对白名单」'.replace(/^「|」$/g, ''));
  });

  it('没点名的返回空表，不猜', () => {
    assert.equal(parseAssignments('大家各自看看吧。', ['研发1', '研发2']).size, 0);
  });

  it('分工落成一条追加的系统消息（全群可见，不塞进提示，前缀缓存不破）', async () => {
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: 'x',
      providerFactory: fakeFactory((c) => {
        if (c.phase === '拆解与分工') return { content: '分工：@研发 做A；@审查 复核B。' };
        if (c.phase === '汇总与下一步') return { content: '【收工】' };
        return { content: `${c.name} 做完了。` };
      }, calls),
    });
    const sys = room.messages.find((m) => m.role === 'system' && m.content.includes('【系统·分工】'));
    assert.ok(sys, '必须有分工消息');
    // 分号是任务边界，所以任务文本里不会带上它（分工消息里换了行，更清楚）
    assert.match(sys!.content, /- 研发 → 做A\n/);
    assert.match(sys!.content, /- 审查 → 复核B。/);
  });
});

describe('runClusterWave automation', () => {
  it('continues after the leader assigns work, only with the assignee, until 【收工】 — append-only', async () => {
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    let summaries = 0;
    let afterRound1: string[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: '寻找C盘的垃圾文件',
      providerFactory: fakeFactory((c, n) => {
        if (c.name === '领导' && c.phase === '汇总与下一步') {
          summaries++;
          if (summaries === 1) {
            afterRound1 = store.get(roomId)!.messages.map((m) => m.id);
            return { content: '裁决如下。@研发 开工，回报总大小。' };
          }
          return { content: '全部完成【收工】' };
        }
        if (c.name === '研发') return { content: work(n + 1) };
        return { content: `${c.name} 的意见：验收口径 A、B、C，逐条复核路径 C:\\x。` };
      }, calls),
    });
    assert.equal(room.status, 'idle');
    const seq = calls.map((c) => `${c.name}/${c.phase}`);
    assert.deepEqual(seq, [
      '领导/拆解与分工', '研发/并行产出', '审查/并行审查', '领导/汇总与下一步',
      '研发/并行产出', '领导/汇总与下一步',
    ]);
    // Append-only: everything from round 1 is still there, in order, unchanged.
    assert.deepEqual(room.messages.slice(0, afterRound1.length).map((m) => m.id), afterRound1);
    assert.ok(room.messages.some((m) => m.role === 'system' && m.content.includes('自动续跑 第 1/20 轮')));
    // Prefix cache: the member's second prompt extends its first.
    const [p1, p2] = calls.filter((c) => c.name === '研发').map((c) => c.user);
    assert.ok(p2.startsWith(p1.slice(0, p1.lastIndexOf('\n\n'))), 'second prompt must extend the first');
  });

  it('automation mode off keeps the single wave', async () => {
    const { store, roomId, config } = setup();
    (config as { automationMode: boolean }).automationMode = false;
    const calls: Call[] = [];
    await runClusterWave({
      config, store, roomId, goal: 'g',
      providerFactory: fakeFactory((c) => ({ content: c.name === '领导' ? '@研发 开工' : work(1) }), calls),
    });
    assert.equal(calls.length, 4);
  });

  /**
   * 用户 "@名字" 的端到端效果：领导只汇报、不分派时，被点名的成员仍然开工。
   *
   * 修之前这里只会跑 1 轮（4 次调用），也就是"我不管就没人会去执行"。
   */
  it('keeps working for a user-mentioned member even when the leader only reports', async () => {
    process.env.SHE_CLUSTER_AUTO_MAX = '1';
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: '@研发 扫一遍 C 盘的垃圾文件',
      providerFactory: fakeFactory((c, n) => {
        if (c.name === '领导') return { content: '总结：报告见上。' };
        return { content: work(n + 1) };
      }, calls),
    });
    assert.equal(room.status, 'idle');
    // 单轮是 4 次调用（拆解/产出/审查/汇总）；多出来的一轮说明点名生效。
    assert.ok(calls.length > 4, `点名后应有自动续跑，实际只有 ${calls.length} 次调用`);
    assert.equal(calls.filter((c) => c.name === '研发').length, 2);
    assert.ok(room.messages.some((m) => m.content.includes('用户点名')), '续跑说明里要写明是用户点名');
    assert.match(room.messages[room.messages.length - 1].content, /自动续跑结束/);
  });

  it('stops after two rounds without substantive output —— 仅在显式开启时', async () => {
    /*
     * 这条行为现在是**显式开启**的（SHE_CLUSTER_AUTO_STALL=2）。默认不启用：
     * 判断"有没有进展"是模型自己的事，轮级门限会把"正在验证、还没出结果"的那几轮掐掉。
     */
    process.env.SHE_CLUSTER_AUTO_STALL = '2';
    try {
      const { store, roomId, config } = setup();
      const calls: Call[] = [];
      const room = await runClusterWave({
        config, store, roomId, goal: 'g',
        providerFactory: fakeFactory((c) => ({ content: c.name === '领导' ? '@研发 继续' : '收到，马上做。' }), calls),
      });
      assert.equal(calls.filter((c) => c.name === '研发').length, 3); // wave + 2 auto rounds
      assert.match(room.messages[room.messages.length - 1].content, /连续 2 轮没有新的实质产出/);
    } finally {
      delete process.env.SHE_CLUSTER_AUTO_STALL;
    }
  });

  it('默认不因为"看起来没进展"而停下（由轮数上限兜住）', async () => {
    process.env.SHE_CLUSTER_AUTO_MAX = '3';
    try {
      const { store, roomId, config } = setup();
      const calls: Call[] = [];
      const room = await runClusterWave({
        config, store, roomId, goal: 'g',
        providerFactory: fakeFactory((c) => ({ content: c.name === '领导' ? '@研发 继续' : '收到，马上做。' }), calls),
      });
      assert.ok(
        calls.filter((c) => c.name === '研发').length >= 3,
        '默认应继续跑（不被 stall 门限掐掉）',
      );
      assert.doesNotMatch(
        room.messages[room.messages.length - 1].content,
        /没有新的实质产出/,
        '默认不该出现 stall 停止原因',
      );
    } finally {
      delete process.env.SHE_CLUSTER_AUTO_MAX;
    }
  });

  it('respects SHE_CLUSTER_AUTO_MAX', async () => {
    process.env.SHE_CLUSTER_AUTO_MAX = '1';
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: 'g',
      providerFactory: fakeFactory((c, n) => ({ content: c.name === '领导' ? '@研发 继续' : work(n + 1) }), calls),
    });
    assert.equal(calls.filter((c) => c.name === '研发').length, 2);
    assert.match(room.messages[room.messages.length - 1].content, /上限 1 轮/);
  });

  it('a group plan drives the next rounds to the step owners', async () => {
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: 'g',
      providerFactory: fakeFactory((c, n, msgs) => {
        const followUp = msgs.length > 2;
        if (c.name === '领导' && c.phase === '拆解与分工' && !followUp) {
          assert.ok(c.tools?.some((t) => t.name === 'plan_create'), 'leader gets plan tools');
          return {
            tool_calls: [{
              id: 't1', type: 'function',
              function: { name: 'plan_create', arguments: JSON.stringify({ title: '盘点', steps: ['研发：扫描', { title: '审查：复核', dependsOn: ['s1'] }] }) },
            }],
          };
        }
        if (c.name === '领导') return { content: followUp ? '计划已建。' : '按计划推进。' };
        if (followUp) return { content: `${c.name} 已更新计划。` };
        if (c.name === '研发' && n >= 1) {
          return { tool_calls: [{ id: 'u1', type: 'function', function: { name: 'plan_update', arguments: '{"step_id":"s1","status":"done"}' } }] };
        }
        if (c.name === '审查' && n >= 1) {
          return { tool_calls: [{ id: 'u2', type: 'function', function: { name: 'plan_update', arguments: '{"step_id":"s2","status":"done"}' } }] };
        }
        return { content: work(n + 1) };
      }, calls),
    });
    const seq = calls.map((c) => `${c.name}/${c.phase}`);
    assert.deepEqual(seq.slice(4), [
      '研发/并行产出', '领导/汇总与下一步', // s1 runnable → its owner
      '审查/并行审查', '领导/汇总与下一步', // s2 runnable → its owner
    ]);
    const plan = new PlanStore(dir, groupPlanSession(roomId)).mine();
    assert.equal(plan, undefined, 'plan is closed');
    assert.ok(room.messages.some((m) => m.content.includes('〔plan_create〕')));
  });

  it('stopClusterRun interrupts a running wave cleanly', async () => {
    const { store, roomId, config } = setup();
    const calls: Call[] = [];
    const room = await runClusterWave({
      config, store, roomId, goal: 'g',
      providerFactory: fakeFactory((c) => {
        if (c.name === '研发') {
          stopClusterRun(roomId);
          return { content: work(1) };
        }
        return { content: '@研发 开工' };
      }, calls),
    });
    assert.equal(room.status, 'idle');
    assert.equal(room.messages[room.messages.length - 1].content, '（已中断）');
    assert.ok(!calls.some((c) => c.phase === '汇总与下一步'));
  });
});
