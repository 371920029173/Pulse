import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger, type SheConfig, type LLMMessage, type StreamChunk, type ToolDefinition } from '@she/shared';
import { nudgeTool } from '@she/agent-runtime';
import { OpenAIProvider } from '@she/agent-runtime';
import { AnthropicProvider } from '@she/agent-runtime';
import type { LLMProvider } from '@she/shared';
import { SandboxShell, createTools } from '@she/sandbox';
import { loadStateFile, saveStateFile } from './state-file.js';
import {
  clusterAutoSettings,
  createGroupPlanTools,
  decideContinuation,
  isSubstantiveRound,
  mentionedMembers,
  planSignature,
  renderContinuationNote,
} from './cluster-auto.js';

const log = createLogger('cluster');

export type ClusterRoleId = string;

/** Which wave a role speaks in. */
export type ClusterPhase = 'lead' | 'work' | 'review';

export interface ClusterRole {
  /** Stable key, e.g. 'leader' or a custom slug. */
  key: string;
  name: string;
  title: string;
  /** How many instances of this role to run. 0 disables the role entirely. */
  count: number;
  /** Extra system instructions (from a skill file or generated). */
  skill: string;
  phase: ClusterPhase;
  /** Colour hue (0-360) used by the UI. */
  hue: number;
  isCustom?: boolean;
}

/** A concrete seat in a room: one role instance. */
export interface ClusterMember {
  id: string;
  /** Role this member instantiates. */
  roleKey: string;
  name: string;
  title: string;
  skill: string;
  phase: ClusterPhase;
  hue: number;
  /** 1-based index within the role (领导, 领导2, …). */
  index: number;
}

export interface ClusterMessage {
  id: string;
  role: string;
  name: string;
  content: string;
  created_at: string;
  parallel_group?: string;
  /** Display-only chain of thought. Never fed back into any prompt (see transcriptFor). */
  reasoning?: string;
}

export interface ClusterRoom {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  /** Role configuration, editable per room. */
  roles: ClusterRole[];
  members: ClusterMember[];
  messages: ClusterMessage[];
  status: 'idle' | 'running' | 'error';
  last_error?: string;
  /** Parent workspace, so rooms can be filtered per workspace. */
  workspace?: string;
}

export interface ClusterFile {
  schema_version: string;
  rooms: ClusterRoom[];
}

/** Current on-disk format for work groups. */
const SCHEMA = '2';

/**
 * Validate and repair a loaded cluster file.
 *
 * Throws only when the value cannot be a cluster file at all, so the caller can
 * quarantine it. A single malformed room is skipped rather than costing the user
 * every work group they built.
 */
function normalizeClusterFile(raw: ClusterFile): ClusterFile {
  if (!raw || typeof raw !== 'object') throw new Error('不是对象');
  if (!Array.isArray(raw.rooms)) throw new Error('rooms 不是数组');

  const rooms: ClusterRoom[] = [];
  for (const entry of raw.rooms) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Partial<ClusterRoom>;
    if (typeof r.id !== 'string' || !r.id) continue;
    rooms.push({
      ...(entry as ClusterRoom),
      // Read unconditionally elsewhere, so they must exist.
      title: typeof r.title === 'string' ? r.title : '未命名讨论组',
      roles: Array.isArray(r.roles) ? r.roles : [],
      members: Array.isArray(r.members) ? r.members : [],
      messages: Array.isArray(r.messages) ? r.messages : [],
      status: r.status === 'running' || r.status === 'error' ? r.status : 'idle',
    });
  }

  return { schema_version: SCHEMA, rooms };
}

/**
 * Refuse to write work-group state the loader would not read back intact.
 *
 * Mirror of `assertWritableSessions`, and for the same reason: `normalizeClusterFile`
 * silently skips a room with no `id` and coerces missing arrays. Written down,
 * that is a work group — with its members and its discussion — that exists on
 * disk as far as the file is concerned and nowhere as far as the app is
 * concerned. The write is refused instead, leaving the previous file readable.
 *
 * Exported so the rule is testable without a store.
 */
export function assertWritableRooms(data: ClusterFile): void {
  if (!data || typeof data !== 'object') throw new Error('讨论组状态不是对象，拒绝写入');
  if (!Array.isArray(data.rooms)) throw new Error('讨论组列表不是数组，拒绝写入');

  const ids = new Set<string>();
  for (const [i, r] of data.rooms.entries()) {
    if (!r || typeof r !== 'object') {
      throw new Error(`第 ${i} 个讨论组不是对象，写下去下次加载会被丢掉，拒绝写入`);
    }
    if (typeof r.id !== 'string' || !r.id) {
      throw new Error(`第 ${i} 个讨论组没有 id，写下去下次加载会被丢掉，拒绝写入`);
    }
    if (ids.has(r.id)) throw new Error(`讨论组 id 重复: ${r.id}，拒绝写入`);
    ids.add(r.id);
    for (const field of ['messages', 'members', 'roles'] as const) {
      if (!Array.isArray(r[field])) {
        throw new Error(`讨论组 ${r.id} 的 ${field} 不是数组，写下去会被清空，拒绝写入`);
      }
    }
    if (typeof r.title !== 'string') {
      throw new Error(`讨论组 ${r.id} 的 title 不是字符串，拒绝写入`);
    }
  }
}

/** The built-in roles: the five original ones plus an independent critic. */
export const DEFAULT_ROLES: Omit<ClusterRole, 'skill'>[] = [
  { key: 'leader', name: '领导', title: '拆任务、对齐、汇总', count: 1, phase: 'lead', hue: 220 },
  { key: 'logistics', name: '后勤', title: '路径、依赖、归档、清单', count: 1, phase: 'work', hue: 140 },
  { key: 'copy', name: '文案', title: '说明、文档、口径', count: 1, phase: 'work', hue: 275 },
  { key: 'eng', name: '研发', title: '实现方案、接口、测试', count: 1, phase: 'work', hue: 205 },
  { key: 'review', name: '审查', title: '找漏、风险、验收标准', count: 1, phase: 'review', hue: 40 },
  /*
   * The critic is a SEPARATE seat from the reviewer, and the separation is the whole point.
   *
   * 「审查」 looks at the plan and the design: is the approach right, what is missing, what would
   * break. The critic does something narrower and less forgiving — it takes the claims the work wave
   * just made ("测试已通过", "已经改好了") and asks which of them any evidence in the room supports.
   * Those are different jobs, and the roles that produced the work cannot do the second one about
   * their own output, because the author is the last party able to notice that a claim was never
   * backed by anything.
   *
   * Pinned to `phase: 'review'` so it speaks after the work wave, which is the only ordering in
   * which there is something to criticise.
   */
  { key: 'critic', name: '批评者', title: '逐条核对说法与证据，不接受没有依据的结论', count: 1, phase: 'review', hue: 350 },
];

/** Suggested custom roles the UI can offer as one-click presets. */
export const ROLE_PRESETS: { key: string; name: string; title: string; phase: ClusterPhase; hue: number }[] = [
  { key: 'data', name: '数据', title: '指标、统计、表格、可视化', phase: 'work', hue: 190 },
  { key: 'security', name: '安全', title: '权限、注入、密钥、合规风险', phase: 'review', hue: 0 },
  { key: 'design', name: '设计', title: '交互、视觉、可用性', phase: 'work', hue: 320 },
  { key: 'qa', name: '测试', title: '用例、边界、回归、验收', phase: 'review', hue: 95 },
  { key: 'ops', name: '运维', title: '部署、监控、回滚、容量', phase: 'work', hue: 25 },
  { key: 'research', name: '调研', title: '方案对比、竞品、取舍依据', phase: 'work', hue: 250 },
];

function nowIso(): string {
  return new Date().toISOString();
}

function defaultSkillFor(key: string, name: string): string {
  const map: Record<string, string> = {
    leader:
      '你是领导。拆任务、定成功标准、点名谁先做、最后汇总。发言短、可执行。不要替别人写长文。',
    logistics:
      '你是后勤。关注环境、路径、依赖、检查清单、归档位置。输出 checklist。不做深度代码设计。',
    copy:
      '你是文案。把方案写成清晰中文说明/用户可见文案。不编造未确认事实。',
    eng:
      '你是研发。给出可落地的技术步骤、接口/文件改动点、风险。当前回合以方案为主；需要工具时明确写出下一步命令。',
    review:
      '你是审查。只挑问题：遗漏、风险、验收缺口。用条目列出；没有问题就说 LGTM + 仍需验证项。',
    critic:
      '你是批评者，和产出者分开。你的工作只有一件：把前面各位的「已经完成/已经通过/已经修复」'
      + '逐条拿出来，问「群里有什么能证明它」。\n'
      + '规则：\n'
      + '- 每条结论必须给出出处：谁说的 + 他引用的原话或输出。给不出出处的，直接标「无依据」，不要替它补理由。\n'
      + '- 不接受「应该没问题」「看起来正常」「逻辑上是对的」——这些不是证据。\n'
      + '- 不要重复审查角色的风险清单；只核对「说法 vs 证据」。\n'
      + '- 也不要说「全部没问题」。没有问题的项直接跳过，最后只列没通过的项；一条都没有时，只写一行：'
      + '「批评者：N 条结论都有出处」并说明你核对了哪 N 条。\n'
      + '- 你自己不要提出新方案，也不要修改别人的结论；你只判断依据够不够。',
  };
  return map[key] ?? `你是${name}。只做「${name}」职责范围内的事，发言简洁可执行，需要其他角色配合时点名。不要假装已执行未发生的操作。`;
}

function loadSkillFile(workspaceRoot: string, key: string): string | null {
  const candidates = [
    join(workspaceRoot, '.she', 'skills', 'custom', `cluster-${key}.md`),
    join(workspaceRoot, '.she', 'skills', 'custom', `cluster-${key}.MD`),
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const t = readFileSync(p, 'utf8').trim();
        if (t) return t;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Build the default role configuration, loading skill files when present. */
export function buildDefaultRoles(workspaceRoot: string): ClusterRole[] {
  return DEFAULT_ROLES.map((r) => ({
    ...r,
    skill: loadSkillFile(workspaceRoot, r.key) ?? defaultSkillFor(r.key, r.name),
  }));
}

/** Expand a role configuration into concrete member seats. */
export function expandMembers(roles: ClusterRole[]): ClusterMember[] {
  const members: ClusterMember[] = [];
  for (const role of roles) {
    const count = Math.max(0, Math.floor(role.count));
    for (let i = 0; i < count; i++) {
      members.push({
        id: count === 1 ? role.key : `${role.key}#${i + 1}`,
        roleKey: role.key,
        name: count === 1 ? role.name : `${role.name}${i + 1}`,
        title: role.title,
        skill: role.skill,
        phase: role.phase,
        hue: role.hue,
        index: i + 1,
      });
    }
  }
  return members;
}

export class ClusterStore {
  private path: string;
  /** Project directory this file belongs to. Same role as on `SessionStore`. */
  readonly rootDir: string;
  private data: ClusterFile;
  /** Set when the previous file could not be used and was moved aside. */
  private recovery: { backup: string; reason: string } | null = null;

  constructor(baseDir: string) {
    const dir = join(baseDir, '.she', 'cluster');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.rootDir = baseDir;
    this.path = join(dir, 'rooms.json');
    this.data = { schema_version: SCHEMA, rooms: [] };
    this.load();
  }

  /**
   * Load the work-group file.
   *
   * The previous version silently flattened any parse failure into an empty list,
   * and the next mutation then wrote that empty list over the user's rooms. A
   * damaged file is now quarantined instead, so the rooms remain on disk and
   * recoverable — see `state-file.ts`.
   */
  private load(): void {
    const outcome = loadStateFile<ClusterFile>({
      path: this.path,
      version: SCHEMA,
      empty: () => ({ schema_version: SCHEMA, rooms: [] }),
      parse: (raw) => normalizeClusterFile(raw as ClusterFile),
      migrations: {
        // Version 1 wrote the same shape; kept so a version bump cannot strand
        // anyone who already has rooms on disk.
        '1': (raw) => ({ ...raw, schema_version: SCHEMA }),
        '*': (raw) => ({ ...raw, schema_version: SCHEMA }),
      },
    });

    this.data = outcome.data;
    // Skip the empty stub the old code wrote for users who never made a room.
    if (outcome.recovered) {
      this.recovery = outcome.recovered;
      // Reported, not silent: otherwise a quarantined file looks identical to the
      // user's work groups having been deleted.
      log.error(
        `讨论组文件无法读取，已保留为备份而不是丢弃。原因: ${outcome.recovered.reason}；`
        + `备份: ${outcome.recovered.backup}`,
      );
      this.persist();
    }
    if (!existsSync(this.path)) this.persist();
  }

  /** The recovery notice from load, if the last file was unusable. */
  get recoveryNotice(): { backup: string; reason: string } | null {
    return this.recovery;
  }

  /**
   * Persist.
   *
   * Validated before the file is touched — see `assertWritableRooms`. A room the
   * loader would skip is a room the user loses silently, and the file it leaves
   * behind looks healthy.
   */
  private persist(): void {
    saveStateFile(this.path, this.data, { validate: assertWritableRooms });
  }

  list(): ClusterRoom[] {
    return this.data.rooms.map((r) => ({ ...r }));
  }

  get(id: string): ClusterRoom | undefined {
    return this.data.rooms.find((r) => r.id === id);
  }

  /** Re-expand members after a role configuration change. */
  private applyRoles(room: ClusterRoom, workspaceRoot: string): void {
    room.members = expandMembers(room.roles);
    // Sanity: keep at least one speaker so a wave can always run.
    if (!room.members.length) {
      const fallback = buildDefaultRoles(workspaceRoot);
      room.roles = fallback;
      room.members = expandMembers(fallback);
    }
  }

  reloadMemberSkills(workspaceRoot: string, roomId?: string): void {
    const rooms = roomId ? this.data.rooms.filter((r) => r.id === roomId) : this.data.rooms;
    for (const room of rooms) {
      room.roles = room.roles.map((role) => {
        // Custom roles keep whatever skill the user/agent wrote.
        if (role.isCustom) return role;
        return { ...role, skill: loadSkillFile(workspaceRoot, role.key) ?? role.skill };
      });
      this.applyRoles(room, workspaceRoot);
    }
    this.persist();
  }

  create(workspaceRoot: string, title?: string): ClusterRoom {
    const roles = buildDefaultRoles(workspaceRoot);
    const members = expandMembers(roles);
    const room: ClusterRoom = {
      id: randomUUID().slice(0, 8),
      title: title?.trim() || '协作群',
      created_at: nowIso(),
      updated_at: nowIso(),
      roles,
      members,
      messages: [
        {
          id: randomUUID().slice(0, 10),
          role: 'system',
          name: '系统',
          content: `工作群已创建。成员：${members.map((m) => m.name).join(' / ')}。可并行发言。`,
          created_at: nowIso(),
        },
      ],
      status: 'idle',
      workspace: workspaceRoot,
    };
    this.data.rooms.unshift(room);
    this.persist();
    return room;
  }

  /**
   * Replace a room's role configuration.
   * `roles` is the full desired set; counts of 0 disable a role.
   */
  setRoles(roomId: string, roles: ClusterRole[], workspaceRoot: string): ClusterRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    room.roles = roles.map((r) => ({
      ...r,
      count: Math.max(0, Math.floor(Number(r.count) || 0)),
    }));
    this.applyRoles(room, workspaceRoot);
    room.updated_at = nowIso();
    this.persist();
    return room;
  }

  /** Add or update a single role (used by the custom-role editor). */
  upsertRole(roomId: string, role: ClusterRole, workspaceRoot: string): ClusterRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    const idx = room.roles.findIndex((r) => r.key === role.key);
    if (idx >= 0) room.roles[idx] = { ...room.roles[idx], ...role, isCustom: true };
    else room.roles.push({ ...role, isCustom: true });
    this.applyRoles(room, workspaceRoot);
    room.updated_at = nowIso();
    this.persist();
    return room;
  }

  removeRole(roomId: string, roleKey: string, workspaceRoot: string): ClusterRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    room.roles = room.roles.filter((r) => r.key !== roleKey);
    this.applyRoles(room, workspaceRoot);
    room.updated_at = nowIso();
    this.persist();
    return room;
  }

  rename(roomId: string, title: string): ClusterRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    room.title = title.trim() || room.title;
    room.updated_at = nowIso();
    this.persist();
    return room;
  }

  remove(roomId: string): void {
    this.data.rooms = this.data.rooms.filter((r) => r.id !== roomId);
    this.persist();
  }

  append(roomId: string, msg: Omit<ClusterMessage, 'id' | 'created_at'> & { id?: string; created_at?: string }): ClusterMessage | null {
    const room = this.get(roomId);
    if (!room) return null;
    const full: ClusterMessage = {
      id: msg.id || randomUUID().slice(0, 10),
      created_at: msg.created_at || nowIso(),
      role: msg.role,
      name: msg.name,
      content: msg.content,
      parallel_group: msg.parallel_group,
      ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
    };
    room.messages.push(full);
    room.updated_at = full.created_at;
    this.persist();
    return full;
  }

  setStatus(roomId: string, status: ClusterRoom['status'], last_error?: string): void {
    const room = this.get(roomId);
    if (!room) return;
    room.status = status;
    room.last_error = last_error;
    room.updated_at = nowIso();
    this.persist();
  }

  reloadSkills(roomId: string, workspaceRoot: string): ClusterRoom | null {
    const room = this.get(roomId);
    if (!room) return null;
    room.roles = buildDefaultRoles(workspaceRoot);
    this.applyRoles(room, workspaceRoot);
    room.updated_at = nowIso();
    this.persist();
    return room;
  }
}

function createProvider(config: SheConfig): LLMProvider {
  const level = config.llm.thinkingLevel || 'medium';
  if (config.llm.provider === 'anthropic') {
    return new AnthropicProvider(config.llm.apiKey, config.llm.model, config.llm.maxTokens, Math.min(config.llm.temperature, 0.5));
  }
  return new OpenAIProvider(
    config.llm.apiKey,
    config.llm.baseUrl,
    config.llm.model,
    config.llm.maxTokens,
    config.llm.temperature,
    level,
  );
}

function transcriptFor(room: ClusterRoom): string {
  return room.messages
    .map((m) => `[${m.name}] ${m.content}`)
    .join('\n\n');
}

/**
 * Words that assert an outcome. Shared in spirit with `critic.ts` in agent-runtime, kept separate
 * because the two check different records (a run trace there, a room transcript here) and a shared
 * list would invite one to be tuned for the other's false positives.
 */
const ROOM_ASSERTION = /(已经|已|全部|都|通过|跑通|修好|修复|验证过|确认过|完成|成功|没问题|可以了)/;

/**
 * Anything in a message that could serve as evidence for the claim next to it.
 *
 * A fenced block, an inline code span, a shell transcript line, a path or a command-shaped token, or
 * a quoted passage. This is deliberately loose: the audit below flags messages with NONE of these,
 * and the cost of a loose definition is a claim the critic still has to look at — while a tight one
 * would flag ordinary prose that does name its files.
 */
const ROOM_EVIDENCE = /```|`[^`]{2,}`|^\s*\$\s|\b[\w./\\-]{4,}\b|「[^」]{2,}」|"[^"]{2,}"/m;

export interface RoomClaimFinding {
  /** Who said it. */
  name: string;
  /** The sentence that asserts an outcome. */
  claim: string;
  /** Why it is being handed to the critic. */
  detail: string;
}

/**
 * Claims made by the work wave that carry no visible evidence.
 *
 * This is the part of the critic's job that does not need a model, and running it deterministically
 * first changes what the critic is FOR. Without it, the critic role is a sixth model reading the same
 * transcript and agreeing in the same fluent tone; with it, the critic starts from a list of specific
 * sentences that assert success and contain no code block, no output, no path and no quotation, and
 * has something falsifiable to work on.
 *
 * It is a FILTER, not a verdict. Nothing is failed here, and a finding is not proof of a problem —
 * "已经改好了" with the file named in the previous sentence is a legitimate report. That is why the
 * output is a list handed to the room rather than a status change on the room.
 */
export function auditRoomClaims(messages: ClusterMessage[], members: ClusterMember[]): RoomClaimFinding[] {
  const phaseOf = new Map(members.map((m) => [m.id, m.phase]));
  const findings: RoomClaimFinding[] = [];
  for (const m of messages) {
    // Only the work wave: the lead's summary is expected to restate others' results, and the review
    // wave's own output must not be audited by the rule it is about to apply.
    if (phaseOf.get(m.role) !== 'work') continue;
    if (ROOM_EVIDENCE.test(m.content)) continue;
    for (const sentence of m.content.split(/(?<=[。！？!?;；\n])/)) {
      const claim = sentence.replace(/^\s*(?:[-*•]|\d+[.、)]|#{1,6})\s*/, '').trim();
      if (claim.length < 6 || !ROOM_ASSERTION.test(claim)) continue;
      findings.push({
        name: m.name,
        claim,
        detail: '这条结论没有任何可核对的依据（没有代码块、没有输出、没有路径、没有引用原文）',
      });
    }
  }
  return findings;
}

/** The audit as a room message, or an empty string when there is nothing to hand over. */
export function renderClaimAudit(findings: RoomClaimFinding[]): string {
  if (!findings.length) return '';
  return [
    `【系统·独立核对清单】工作阶段有 ${findings.length} 条结论没有附带任何可核对的依据：`,
    ...findings.map((f) => `- ${f.name}：「${f.claim}」—— ${f.detail}`),
    '',
    '请批评者逐条处理：要出处，或者标为无依据。不要把这条清单当成结论，它只是待核对项。',
  ].join('\n');
}


/**
 * 群成员能用的工具集：**只读**。
 *
 * 为什么必须给：不给的话成员只能靠猜。一次真实的群运行里，七个成员为了"项目在哪个目录"辩论了
 * 三整轮，最后得出"我们没有执行通道"——而工作区路径一直在 `config.workspace.root` 里躺着。
 * 这不是模型笨，是**我们把它的眼睛蒙上了还问它看见什么**。
 *
 * 为什么只给只读：群里没有确认票的界面。`fs_write`、危险 `shell` 只会换来一句"需要批准"，
 * 而没有人能批准——与其给一把打不开的锁，不如只提供拿得到的证据：读文件、列目录、搜索、跑只读命令。
 */
export const CLUSTER_READ_TOOLS = ['fs_read', 'fs_list', 'grep', 'shell', 'map_whereis', 'map_lookup'] as const;

/**
 * 群能查知识库，但**不能改**。
 *
 * 为什么值得给：群里最常见的空转是"我们以前做过这个吗""有没有既有结论"。没有检索能力时，
 * 七个成员只能互相复述自己的猜测；有了 kb_query，一句查证就能顶掉一整轮推演。
 * 为什么只读三件：群里没有评审——写节点要么当场正确、要么留一条没人认领的错记忆。
 */
export const CLUSTER_KB_TOOLS = ['kb_query', 'kb_get', 'kb_groups'] as const;

/**
 * 群里的「提案」工具。
 *
 * 群里没有写权限（没有确认票、没有评审），但这不等于群只能产出散文。真实痛点是：
 * 一场讨论下来结论很好，却没法变成可执行的东西 —— 得靠人再翻译一遍。
 *
 * `propose_change` 把结论变成结构化的三段：改哪个文件、为什么、怎么做。
 * 它写进群里（一条系统消息），由人或主 agent 去执行；群自己不越权。
 */
export const PROPOSE_CHANGE_TOOL = {
  name: 'propose_change',
  description: '把一条改动提案写进群：改哪个文件、为什么、怎么做。群里没有写权限，提案是留给人和主 agent 执行的产物。',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: '要改的文件路径（工作区相对路径）' },
      why: { type: 'string', description: '为什么值得改 —— 证据或现象，一句话' },
      how: { type: 'string', description: '怎么做 —— 具体到函数或位置，一句话' },
    },
    required: ['file', 'why', 'how'],
  },
} as const;

export function createClusterReadTools(
  config: SheConfig,
  /** 主进程已经建好的 KB 工具集（见 createKBTools）。不传就只有沙箱那几件。 */
  kbTools?: { definitions: Array<{ name: string }>; execute: (name: string, args: Record<string, unknown>) => Promise<string> },
) {
  const root = config.workspace.root;
  const allowed = new Set<string>([...CLUSTER_READ_TOOLS, ...CLUSTER_KB_TOOLS]);
  /*
   * 构造失败不拖垮整轮：没有工具是"退回旧行为"，抛出去是"群直接不工作"。
   * 测试里传的是最小配置（没有 kb / sandbox），线上缺配置同样该降级而不是炸。
   */
  try {
    const shell = new SandboxShell(root, config.sandbox);
    const all = createTools(shell, root, {
      allowAllCommands: false,
      kbDbPath: config.kb?.dbPath,
    });
    const kbAllowed = new Set<string>(CLUSTER_KB_TOOLS);
    const kbDefs = (kbTools?.definitions ?? []).filter((d) => kbAllowed.has(d.name));
    const sandboxDefs = all.definitions.filter((d) => allowed.has(d.name));
    return {
      definitions: [...sandboxDefs, ...kbDefs] as typeof all.definitions,
      execute: (name: string, args: Record<string, unknown>) => {
        if (kbAllowed.has(name) && kbTools) return kbTools.execute(name, args);
        if (!allowed.has(name)) return Promise.resolve(`DENIED: 群里只能读，不能 ${name} —— 要写就请用户在自己的会话里做，或让领导用 plan_add_steps 把它记成待办。`);
        return all.execute(name, args);
      },
    };
  } catch (err) {
    log.warn(`群成员工具集构造失败，这一轮退回无工具：${err instanceof Error ? err.message : String(err)}`);
    return { definitions: [], execute: async () => 'Error: 工具不可用（构造失败）' };
  }
}


/**
 * 从领导的发言里读出「谁被分到哪一块」。
 *
 * 为什么需要：并行阶段的成员原本拿到的是**同一句**"完成本阶段发言"，于是三个研发各写一份
 * 完整方案——接口草案互相不兼容、三个人抢同一个 owner（2026-11-08 那场群的原样）。领导明明
 * 在群里写清了 "@研发2 做适配层，@研发1 转数据流"，但代码没读这句话，成员也各按自己的理解开工。
 *
 * 解析刻意简单：`@名字` 后面到下一个 `@` 或换行为止，最多 200 字。宁可切得粗，也不要
 * 搞一个会猜错的解析器 —— 派错的代价比"没派到"大：没派到时成员会自己收敛，派错了会认真做错事。
 */
export function parseAssignments(text: string, names: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  // 名字长的先匹配，免得 "@研发" 抢在 "@研发1" 前面把任务切走。
  const ordered = [...names].sort((a, b) => b.length - a.length);
  for (const name of ordered) {
    /*
     * 边界校验：`@研发` 不能匹配到 `@研发1` 的前缀。
     *
     * 这是判据当场抓到的真 bug：先按 indexOf 取 '@研发'，把 '@研发1 做适配层' 切成了
     * 「1 做适配层」分给了研发，研发1 反倒什么都没拿到。名字后面紧跟字母/数字/下划线就算更长的名字，
     * 直接跳过这一处，继续找下一个。
     */
    let at = -1;
    for (let i = text.indexOf(`@${name}`); i >= 0; i = text.indexOf(`@${name}`, i + 1)) {
      const next = text[i + name.length + 1] ?? '';
      if (!/[A-Za-z0-9_]/.test(next)) { at = i; break; }
    }
    if (at < 0) continue;
    const rest = text.slice(at + name.length + 1);
    // 分号也算任务结束：@研发 "抢在这块"；@审查 … —— 真机里就是被这个全角分号切坏的。
    const stop = rest.search(/\n|@|[；;]/);
    // 引号/括号也要吃掉：真机跑出来过「研发→" 抢在」——领导写的是 @研发"抢在…"，引号被当成了任务开头。
    const task = (stop >= 0 ? rest.slice(0, stop) : rest).replace(/^[\s：:，,、\-“”"'「」【】]+/, '').replace(/[“”"'」】]+$/, '').trim().slice(0, 200);
    if (task) out.set(name, task);
  }
  return out;
}


/**
 * 找出"两个人查了同一件事"的证据（同一份工具输出出现两次以上）。
 *
 * 为什么值得单独做：证据板能让人看到"已经查过什么"，但挡不住并行的人在同一个瞬间各自去查 ——
 * 快照式并行下他们看不到彼此正在跑。这件事不需要模型判断，算一下就知道：
 * 同一段输出被两次写进证据板，就是重复劳动。
 *
 * 只报事实、不追责：消息里点名"谁和谁查到了同一段内容"，让领导决定要不要合并。
 */
export function duplicateEvidence(
  items: Array<{ who: string; tool: string; summary: string }>,
): Array<{ whoA: string; whoB: string; tool: string; preview: string }> {
  const seen = new Map<string, { who: string; tool: string }>();
  const out: Array<{ whoA: string; whoB: string; tool: string; preview: string }> = [];
  for (const it of items) {
    const key = `${it.tool}::${it.summary}`;
    if (!it.summary) continue;
    const prev = seen.get(key);
    if (prev && prev.who !== it.who) {
      out.push({ whoA: prev.who, whoB: it.who, tool: it.tool, preview: it.summary.slice(0, 80) });
      continue;
    }
    if (!prev) seen.set(key, { who: it.who, tool: it.tool });
  }
  return out;
}

/** Plan tool calls one member may make in one turn before it has to speak. */
const MAX_PLAN_TOOL_STEPS = 6;

async function memberSpeak(opts: {
  config: SheConfig;
  room: ClusterRoom;
  member: ClusterMember;
  userGoal: string;
  phase: string;
  parallelGroup?: string;
  store: ClusterStore;
  onEvent?: (ev: StreamChunk & { member?: string; phase?: string; name?: string }) => void;
  /** The room's shared plan tools; absent when SHE_CLUSTER_PLAN=0. */
  planTools?: ReturnType<typeof createGroupPlanTools>;
  /** 只读工具集（读文件 / 列目录 / grep / 只读命令 / KB / 地图）。见 createClusterReadTools。 */
  readTools?: ReturnType<typeof createClusterReadTools>;
  /**
   * 本轮已经查到的证据（整轮共享，按查到顺序追加）。
   *
   * 为什么不是"再贴一遍聊天记录"：聊天记录里工具输出混在一大段发言中间，后面的成员既不会逐条读，
   * 也不知道哪条已经查过 —— 于是同一件事被三个人各查一遍，或者三个人都没查。一张只有
   * 「谁 / 用什么 / 查到了什么」的表，才能让"已经知道"变成事实而不是运气。
   */
  evidence?: Array<{ who: string; tool: string; summary: string }>;
  signal?: AbortSignal;
  providerFactory?: (config: SheConfig) => LLMProvider;
}): Promise<ClusterMessage> {
  const { config, room, member, userGoal, phase, parallelGroup, store, onEvent, planTools, readTools, evidence, signal } = opts;
  const provider = (opts.providerFactory ?? createProvider)(config);
  const roster = room.members
    .map((m) => `- ${m.name}（${m.title}，阶段 ${m.phase}）${m.id === member.id ? ' ← 这是你' : ''}`)
    .join('\n');
  /*
   * 「你在哪」必须写进系统提示。
   *
   * 一次真实的群运行（2026-11-08）里，七个成员为了"项目在哪个目录"辩论了三轮，最后集体得出
   * "我们没有执行通道"的错误结论 —— 而工作区路径一直就在 config.workspace.root 里。
   * 不给坐标，模型只会拿训练记忆去猜，猜出来的项目名听起来还很合理，这才是最坏的一种错。
   */
  const toolNames = [...(planTools?.definitions ?? []), ...(readTools?.definitions ?? [])].map((d) => d.name);
  const system = `你在 Pulse 自动化讨论群里发言。

## 你在哪里
工作区根目录：${config.workspace.root}
你正在这个目录里工作。讨论、勘察、跑命令都指这里 —— 不要问用户"项目在哪个目录"，
也不要猜一个项目名；要用证据说话就调用工具（下面列了你能用的）。
你是：${member.name}（${member.title}）
阶段：${phase}

## 团队名册
下面这些人才是这个群里的成员。点名、交接、分工只能用这些名字。不要发明名单上没有的人，也不要假装自己是别人。
${roster || '（当前没有其他成员）'}

规则：
- 用中文，简洁，面向协作。
- 只做自己职责内的事；需要别人做的事，点名册上的名字。
- 不要假装已经执行了未发生的命令。
- 可以引用群里前人发言。并行时你们同时写，看不到彼此这一轮还没写完的内容。
- 分派任务用「@名字 + 任务」点名；全部做完时领导写【收工】；需要用户拍板时用问号结尾提问。
- 群里有共享计划（plan_create / plan_update / plan_add_steps / plan_get）：领导建计划并在步骤标题里写负责人，成员做完自己那步就 plan_update。

## 你能用的工具
${toolNames.length ? toolNames.join(' / ') : '（本次没有可用工具 —— 见下面的诚实条款）'}
${readTools?.definitions.length ? '- 读文件用 fs_read / fs_list，找东西用 grep，只读命令用 shell（写操作需要用户批准，群里批不了）。' : ''}

## 诚实条款（违反这条比答不出来更糟）
- 没有对应工具，就说"我没有这个工具"，然后**请用户跑**或**换个能验证的角度**；不要假装跑过命令。
- 引用事实要给证据：file:line、命令原文、工具输出。拿不到证据时，明确写"未验证"。
- 禁止用"应该是""大概"来填一张本该有证据的表。

## 角色 skill
${member.skill}${phase === '勘察' ? `

## 这一轮是勘察（不是写方案）
只交发现：你查到了什么 —— file:line、命令输出、文件名、函数名。三条以内，每条一行。
不要写方案、不要给建议、不要复述任务；方案是下一轮的事，而下一轮的人会看到你现在查到的东西。` : ''}`;

  /*
   * 证据板放在提示里而不是只在聊天记录里：它按「谁 / 用什么 / 查到了什么」三列组织，
   * 后来的人一眼看到"这条已经查过"，比在几千字发言里翻找可靠得多。
   */
  const evidenceBoard = (evidence ?? []).length
    ? `\n\n## 本轮已有的证据（别人查到的；同样的事不要重查，除非有理由怀疑它）\n${
      (evidence ?? []).slice(-40).map((e) => `- ${e.who} 用 ${e.tool}：${e.summary}`).join('\n')
    }`
    : '';

  const user = `用户总目标：
${userGoal}

## 最近群消息
${transcriptFor(room)}${evidenceBoard}

请以「${member.name}」身份完成本阶段发言。`;

  onEvent?.({ type: 'status', content: `${member.name} 开始`, member: member.id, phase, memberState: 'running' } as any);

  const messages: LLMMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  let text = '';
  let reasoning = '';
  // What the member did to the shared plan, kept in its message so the rest of the room sees it.
  const toolNotes: string[] = [];
  /* 这一轮真的调过哪些工具（给「该用没用」的提示用）。 */
  const toolCallsSeen: string[] = [];
  const onChunk = (chunk: StreamChunk) => {
    if ((chunk.type === 'text' || chunk.type === 'reasoning') && chunk.content) {
      if (chunk.type === 'text') text += chunk.content;
      else reasoning += chunk.content;
      onEvent?.({ ...chunk, member: member.id, name: member.name, phase });
    }
  };
  const tools = [
    ...(planTools?.definitions ?? []),
    ...(readTools?.definitions ?? []),
    ...(phase === '勘察' ? [] : [PROPOSE_CHANGE_TOOL as unknown as ToolDefinition]),
  ];
  const allTools = tools.length ? tools : undefined;
  try {
    let reply = await provider.chat(messages, allTools, onChunk, signal);
    // A short plan-only tool loop. Messages are appended, never rewritten (prefix cache).
    for (let step = 0; allTools && reply.tool_calls?.length && step < MAX_PLAN_TOOL_STEPS; step++) {
      messages.push(reply);
      for (const call of reply.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          /* malformed arguments: the tool reports what is missing */
        }
        if (call.function.name === 'propose_change') {
          const rec = store.append(room.id, {
            role: 'system',
            name: '系统',
            content: [
              `【提案·${member.name}】`,
              `- 文件：${String(args.file ?? '(未给)')}`,
              `- 为什么：${String(args.why ?? '(未给)')}`,
              `- 怎么做：${String(args.how ?? '(未给)')}`,
            ].join('\n'),
          });
          messages.push({ role: 'tool', content: '已记录为群提案（系统消息）。', tool_call_id: call.id });
          onEvent?.({ type: 'status', content: `${member.name} 提了一条改动提案`, member: member.id, phase } as any);
          void rec;
          continue;
        }
        toolCallsSeen.push(call.function.name);
        const isPlan = (planTools?.definitions ?? []).some((d) => d.name === call.function.name);
        const out = isPlan
          ? await planTools!.execute(call.function.name, args)
          : await readTools!.execute(call.function.name, args);
        messages.push({ role: 'tool', content: out, tool_call_id: call.id });
        if (!isPlan) {
          const oneLine = out.trim().replace(/\s+/g, ' ').slice(0, 220);
          evidence?.push({ who: member.name, tool: call.function.name, summary: oneLine });
        }
        if (call.function.name !== 'plan_get' && !isPlan) toolNotes.push(`〔${call.function.name}·证据〕${out.trim().slice(0, 400)}`);
        else if (call.function.name !== 'plan_get') toolNotes.push(`〔${call.function.name}〕${out.trim().slice(0, 800)}`);
        onEvent?.({ type: 'status', content: `${member.name} ${call.function.name}`, member: member.id, phase } as any);
      }
      reply = await provider.chat(messages, allTools, onChunk, signal);
    }
    /*
     * 「提示落在下一轮」有个致命弱点：如果这一波就是最后一波，下一轮根本不存在，提示没人看。
     * 真机两次证实了这点（nudges=2/3，proposals=0）。
     *
     * 所以在这里直接补一步：把"你刚才那句话该落成 X"追加成一条消息，再给它一次机会（只一次）。
     * 这是同一轮里的补救，不是又一轮讨论 —— 它只在真的命中、且这一轮没做过那件事时发生。
     */
    const wantNow = nudgeTool({ text, usedTools: toolCallsSeen, available: tools.map((t) => t.name) });
    if (wantNow && phase !== '勘察') {
      messages.push({ role: 'assistant', content: text || '(空)' });
      messages.push({
        role: 'user',
        content: `【补一步】你刚才说的话该落成 ${wantNow.tool}：${wantNow.hint}\n现在就调用它；确实没有可记的内容就直接回答"没有"。`,
      });
      try {
        const followUp = await provider.chat(messages, allTools, onChunk, signal);
        for (const call of followUp.tool_calls ?? []) {
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>; } catch { /* 交给工具报缺 */ }
          if (call.function.name === 'propose_change') {
            store.append(room.id, {
              role: 'system',
              name: '系统',
              content: [
                `【提案·${member.name}】`,
                `- 文件：${String(args.file ?? '(未给)')}`,
                `- 为什么：${String(args.why ?? '(未给)')}`,
                `- 怎么做：${String(args.how ?? '(未给)')}`,
              ].join('\n'),
            });
            onEvent?.({ type: 'status', content: `${member.name} 补提了一条改动提案`, member: member.id, phase } as any);
            toolCallsSeen.push('propose_change');
            continue;
          }
          const isPlan2 = (planTools?.definitions ?? []).some((d) => d.name === call.function.name);
          const out2 = isPlan2
            ? await planTools!.execute(call.function.name, args)
            : await readTools!.execute(call.function.name, args);
          toolCallsSeen.push(call.function.name);
          if (!isPlan2) toolNotes.push(`〔${call.function.name}·证据〕${out2.trim().slice(0, 400)}`);
        }
        if (followUp.content) text = [text, followUp.content].filter(Boolean).join('\n\n');
      } catch {
        /* 补一步失败不影响主回答 */
      }
    }

    if (!text && reply.content) text = reply.content;
  } catch (err) {
    // A stop request is not a provider failure: no fallback, let the wave unwind.
    if (signal?.aborted) throw err;
    // fallback provider once
    const fb = config.llm.fallback;
    if (fb && (fb.apiKey || fb.baseUrl)) {
      onEvent?.({ type: 'status', content: `${member.name} 主接口失败，改备用…`, member: member.id, phase });
      const fbProvider =
        (fb.provider || 'openai') === 'anthropic'
          ? new AnthropicProvider(fb.apiKey || config.llm.apiKey, fb.model || config.llm.model, config.llm.maxTokens, config.llm.temperature)
          : new OpenAIProvider(
              fb.apiKey || config.llm.apiKey,
              fb.baseUrl || config.llm.baseUrl,
              fb.model || config.llm.model,
              config.llm.maxTokens,
              config.llm.temperature,
              config.llm.thinkingLevel || 'medium',
            );
      // The fallback starts from the base prompt: it never saw this member's tool loop.
      const reply = await fbProvider.chat(messages.slice(0, 2), undefined, undefined, signal);
      text = reply.content || '';
    } else {
      throw err;
    }
  }

  const content = [text.trim(), ...toolNotes].filter(Boolean).join('\n\n') || '(空回应)';
  const saved = store.append(room.id, {
    role: member.id,
    name: member.name,
    content,
    parallel_group: parallelGroup,
    // Kept so the end-of-wave room refresh does not wipe the chain the reader just watched stream.
    reasoning: reasoning.trim() || undefined,
  });
  /*
   * 「工具存在但没人用」：真机两次，模型写了"建议把 X 改成 Y"却一次没调 propose_change。
   * 群里没有"下一句"、只有"下一轮"，所以提示必须落进消息流 —— 塞进这一轮的提示已经晚了。
   */
  try {
    const wanted = nudgeTool({ text, usedTools: toolCallsSeen, available: tools.map((t) => t.name) });
    if (wanted) {
      store.append(room.id, {
        role: 'system',
        name: '系统',
        content: `【系统·提示】${member.name} 刚说的那类话，本该用 ${wanted.tool}：${wanted.hint}`,
      });
    }
  } catch {
    /* 提示是锦上添花，出错就当没有 */
  }
  onEvent?.({ type: 'status', content: `${member.name} 完成`, member: member.id, phase, memberState: 'done' } as any);
  return saved!;
}

/**
 * Runs in flight in this process, by room, so a stop request or a new user message can interrupt
 * the one that is going (auto-continuation can keep a room busy for many rounds).
 */
const activeRuns = new Map<string, { controller: AbortController; done: Promise<void> }>();

/** Stop the room's running wave, if any. Returns whether there was one. */
export function stopClusterRun(roomId: string): boolean {
  const run = activeRuns.get(roomId);
  if (!run) return false;
  run.controller.abort();
  return true;
}

/** Thrown inside a wave when it was stopped; unwinds to a clean idle room, not an error. */
class ClusterInterrupted extends Error {
  constructor() {
    super('已中断');
    this.name = 'ClusterInterrupted';
  }
}

/**
 * One automated wave, driven by the room's role configuration:
 *   lead        → one speaker splits the work
 *   work        → every worker at once
 *   review      → every reviewer at once
 *   lead        → one speaker summarises after both waves
 *
 * Roles with count 0 are simply absent from `room.members`, so the wave adapts
 * to whatever the user configured.
 *
 * In automation mode the wave does not end at the summary when the summary hands out work. After
 * each round `decideContinuation` reads what was just said (the leader's `@名字` assignments, members
 * promising more, the group plan's runnable steps) and, if something is outstanding, runs another
 * round with only those members plus the leader's summary. It stops on 【收工】, on a question to
 * the user, on a plan step parked on ask/stop, after SHE_CLUSTER_AUTO_MAX rounds, after
 * SHE_CLUSTER_AUTO_STALL rounds with nothing new, or when the user stops it / sends a new message.
 */
export async function runClusterWave(opts: {
  config: SheConfig;
  store: ClusterStore;
  roomId: string;
  goal: string;
  onEvent?: (ev: StreamChunk & { member?: string; phase?: string; name?: string }) => void;
  /** Aborting it stops the wave (same as `stopClusterRun`). */
  signal?: AbortSignal;
  /** Test seam: build the model client. */
  providerFactory?: (config: SheConfig) => LLMProvider;
  /** 只读知识库工具（主进程建好的那套，群里只放 kb_query / kb_get / kb_groups）。 */
  kbTools?: { definitions: Array<{ name: string }>; execute: (name: string, args: Record<string, unknown>) => Promise<string> };
}): Promise<ClusterRoom> {
  const room = opts.store.get(opts.roomId);
  if (!room) throw new Error('room not found');
  if (room.status === 'running') {
    const prev = activeRuns.get(opts.roomId);
    if (prev) {
      // A new message interrupts the running (possibly auto-continuing) wave instead of bouncing off it.
      prev.controller.abort();
      await Promise.race([prev.done, new Promise((r) => setTimeout(r, 30_000))]);
      if (activeRuns.has(opts.roomId)) throw new Error('room already running');
    }
    // No run in this process: the status was left behind by a process that is gone.
  }
  if (!opts.config.llm.apiKey) throw new Error('LLM API key missing — set in Settings');
  if (!room.members.length) throw new Error('该工作群没有任何角色（每个角色数量都是 0）');

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  let finish!: () => void;
  const done = new Promise<void>((r) => { finish = r; });
  activeRuns.set(opts.roomId, { controller, done });
  try {
    return await runRounds(opts, controller.signal);
  } finally {
    activeRuns.delete(opts.roomId);
    opts.signal?.removeEventListener('abort', onOuterAbort);
    finish();
  }
}

async function runRounds(
  opts: Parameters<typeof runClusterWave>[0],
  signal: AbortSignal,
): Promise<ClusterRoom> {
  const settings = clusterAutoSettings(opts.config);
  const planTools = settings.planTools ? createGroupPlanTools(opts.config.workspace.root, opts.roomId) : undefined;
  /*
   * 只读工具集：整轮建一次，成员共享。
   *
   * 每次发言都 new 一个 SandboxShell 会重复做路径校验与保护登记，而它们对同一轮是同一份配置；
   * 共享一份也让"同一轮里谁能看到什么"只有一个答案。
   */
  const readTools = createClusterReadTools(opts.config, opts.kbTools);
  /* 整轮共享的证据板：并行成员同时往里写，后来的成员（含自动续跑轮）会看到前面查到的。 */
  const evidence: Array<{ who: string; tool: string; summary: string }> = [];
  /* 领导这一轮的分工（名字 → 任务）。用 ref 是因为 runParallel 定义在领导发言之前。 */
  const assignmentsRef: { map: Map<string, string> } = { map: new Map() };

  opts.store.reloadMemberSkills(opts.config.workspace.root, opts.roomId);
  opts.store.setStatus(opts.roomId, 'running');
  opts.store.append(opts.roomId, {
    role: 'user',
    name: '用户',
    content: opts.goal,
  });

  const snapshot = () => opts.store.get(opts.roomId)!;
  const membersOf = (phase: ClusterPhase) => snapshot().members.filter((m) => m.phase === phase);
  const userCount = () => snapshot().messages.filter((m) => m.role === 'user').length;
  const usersAtStart = userCount();
  /*
   * Whoever the user addressed with `@` in the message that opened this wave.
   *
   * Computed once, from the goal, against the non-lead seats — a mention of a role name
   * ("@研发") addresses every seat of that role, which is what `mentionedMembers` already does.
   * Handed to every continuation decision so the mention keeps its meaning for the whole wave
   * instead of only describing who the user was thinking of.
   */
  const userDirective = mentionedMembers(
    opts.goal,
    snapshot().members.filter((m) => m.phase !== 'lead'),
  );
  const checkStop = () => {
    if (signal.aborted) throw new ClusterInterrupted();
  };

  const speak = async (
    member: ClusterMember,
    phaseLabel: string,
    parallelGroup?: string,
  ) => {
    checkStop();
    try {
      await memberSpeak({
        config: opts.config,
        room: snapshot(),
        member,
        userGoal: opts.goal,
        phase: phaseLabel,
        parallelGroup,
        store: opts.store,
        onEvent: opts.onEvent,
        planTools,
        readTools,
        evidence,
        signal,
        providerFactory: opts.providerFactory,
      });
    } catch (err) {
      checkStop();
      const msg = err instanceof Error ? err.message : String(err);
      opts.store.append(opts.roomId, {
        role: member.id,
        name: member.name,
        content: `（发言失败：${msg}）`,
        parallel_group: parallelGroup,
      });
      opts.onEvent?.({
        type: 'status',
        content: `${member.name} 失败：${msg}`,
        member: member.id,
        phase: phaseLabel,
      } as any);
    }
  };

  // Snapshot once per wave so parallel speakers share a context and do not
  // wait on each other's replies. Lead split and the final summary stay
  // single-speaker because they have to read what the wave just said.
  const runParallel = async (members: ClusterMember[], phaseLabel: string) => {
    if (!members.length) return;
    checkStop();
    const parallelId = randomUUID().slice(0, 8);
    opts.onEvent?.({
      type: 'status',
      content: `并行：${members.map((m) => m.name).join(' / ')}`,
      phase: phaseLabel,
    } as any);
    const snap = snapshot();
    const settled = await Promise.allSettled(
      members.map((m) =>
        memberSpeak({
          config: opts.config,
          room: snap,
          member: m,
          userGoal: opts.goal,
          phase: phaseLabel,
          parallelGroup: parallelId,
          store: opts.store,
          onEvent: opts.onEvent,
          planTools,
          readTools,
          evidence,
          signal,
          providerFactory: opts.providerFactory,
        }),
      ),
    );
    checkStop();
    // One speaker throwing used to reject the whole wave, so the other
    // members' finished work never reached review. Record the failure and
    // let the rest of the room continue.
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i];
      if (item.status !== 'rejected') continue;
      const member = members[i];
      const msg = item.reason instanceof Error ? item.reason.message : String(item.reason);
      opts.store.append(opts.roomId, {
        role: member.id,
        name: member.name,
        content: `（发言失败：${msg}）`,
        parallel_group: parallelId,
      });
      opts.onEvent?.({
        type: 'status',
        content: `${member.name} 失败：${msg}`,
        member: member.id,
        phase: phaseLabel,
      } as any);
    }
  };

  try {
    let roundStartIdx = snapshot().messages.length;
    let roundStartedAt = Date.now();
    let planSigAtRoundStart = planSignature(planTools?.current());

    // ── 1. lead phase (first lead member splits the work) ──
    const leads = membersOf('lead');
    const lead = leads[0];
    /*
     * 领导的分工必须变成每个成员手上的"这一块"，而不是一句大家都看到的公告。
     *
     * 解析放在领导说完之后、并行开始之前，读的是刚写进去的那条消息。
     */
    let assignments = new Map<string, string>();
    /*
     * 没被分到的 work 座位这一轮不说话。
     *
     * 依据是那场群的原样：领导写清了"@研发1 做适配层"，但并行阶段每个 work 座位都会被叫起来，
     * 于是没被分到的人照样写出一份完整方案——三份方案互相不兼容，还要再花一轮对齐。
     * 领导既然点了名，没被点到的人在这一轮就是冗余的；跳过是确定性的，不靠模型自觉。
     *
     * 两条边界：① 一个人都没分到时不跳（否则整波没人干活）；② 只跳 work 座位——
     * 审查必须看到全部产出，领导要汇总，跳过他们会丢东西。
     */
    let skippedWork: ClusterMember[] = [];
    if (lead) {
      await speak(lead, '拆解与分工');
      const said = [...snapshot().messages].reverse().find((m) => m.role === lead.id);
      if (said) {
        assignments = parseAssignments(
          said.content,
          snapshot().members.filter((m) => m.id !== lead.id).map((m) => m.name),
        );
        assignmentsRef.map = assignments;
        if (assignments.size) {
          skippedWork = membersOf('work').filter((m) => !assignments.has(m.name));
        }
        if (assignments.size) {
          /*
           * 分工落成一条**追加的系统消息**，不是塞进每个人的提示里。
           *
           * 提示必须逐字节可续（前缀缓存），所以每轮变化的内容只能追加、不能插在中间 ——
           * 塞进提示的做法一上来就把「第二次请求以第一次为前缀」这条判据打红了。做成一条消息
           * 反而更好：它与别人的发言同处一条时间线，谁被分到什么，全群看得到、回看得见。
           */
          opts.store.append(opts.roomId, {
            role: 'system',
            name: '系统',
            content: [
              '【系统·分工】领导这一轮的分工（只做自己那一块，不要重写别人的）：',
              ...[...assignments].map(([n, t]) => `- ${n} → ${t}`),
              ...(skippedWork.length
                ? [`- （这轮没被分到、先不说话：${skippedWork.map((m) => m.name).join('、')}）`]
                : []),
            ].join('\n'),
          });
          opts.onEvent?.({
            type: 'status',
            content: `分工：${[...assignments].map(([n, t]) => `${n}→${t.slice(0, 18)}`).join(' / ')}`,
            phase: '拆解与分工',
          } as any);
        }
      }
    }

    const workingMembers = membersOf('work').filter((m) => !skippedWork.some((sk) => sk.id === m.id));
    /*
     * 先勘察，再并行出方案。
     *
     * 并行波是快照式的：同一波的人看到的是同一个开始状态，谁也看不到别人"这一轮正在写什么"。
     * 上一版直接进方案波，结果就是三个人各写一份完整方案，彼此不知道对方已经查到/已经决定什么。
     *
     * 加一轮勘察（只交发现、不写方案）：这一波结束时证据板已经装满了 file:line 与命令输出，
     * 方案波的所有人从同一份事实出发。代价是多一轮模型调用，换来的是"方案不再互相不认识"。
     * 只有一个 work 座位时跳过这一步 —— 没有"别人"可同步。
     */
    if (workingMembers.length > 1) {
      await runParallel(workingMembers, '勘察');
    }
    await runParallel(workingMembers, '并行产出');
    /*
     * 并行波结束立刻算一次重复：这一波里两个人查到同一段内容，就是在重复劳动。
     * 不打断、不追责，只把事实写进群里 —— 下一轮的人会看到，领导可以据此合并分工。
     */
    const dups = duplicateEvidence(evidence.map((e) => ({ who: e.who, tool: e.tool, summary: e.summary })));
    if (dups.length) {
      opts.store.append(opts.roomId, {
        role: 'system',
        name: '系统',
        content: [
          `【系统·重复取证】这一波里有 ${dups.length} 处重复——两个人查到了同一段内容：`,
          ...dups.slice(0, 6).map((d) => `- ${d.whoA} 与 ${d.whoB} 都用 ${d.tool} 拿到了「${d.preview}」`),
          '下一轮其中一个人换一件事做；已经查过的不要再查。',
        ].join('\n'),
      });
    }

    /*
     * The independent check runs BETWEEN the waves, and it is not a speaker.
     *
     * A deterministic pass over what the work wave actually wrote, appended as a system message so
     * the review wave reads it as part of the transcript. Doing it this way rather than asking a model
     * to "please be critical of the others" is what makes the critic independent: the list is produced
     * by the same kind of rule the agent's own delivery check uses, and no amount of confident phrasing
     * in the work messages changes it.
     */
    const reviewMembers = membersOf('review');
    if (reviewMembers.length) {
      const audit = auditRoomClaims(snapshot().messages, snapshot().members);
      if (audit.length) {
        opts.store.append(opts.roomId, {
          role: 'system',
          name: '系统',
          content: renderClaimAudit(audit),
        });
        opts.onEvent?.({
          type: 'status',
          content: `独立核对：${audit.length} 条结论没有依据，已交给${reviewMembers.map((m) => m.name).join('/')}`,
          phase: '并行审查',
        } as any);
      }
    }

    await runParallel(reviewMembers, '并行审查');

    // ── 4. lead phase closes out (a second lead member, or the same one) ──
    const summarizer = leads[1] ?? lead;
    if (summarizer) {
      await speak(summarizer, '汇总与下一步');
    }

    // ── 5. automation mode: keep going while the summary left work assigned ──
    let autoRound = 0;
    let stalls = 0;
    /* 连续"只在推演、没有任何工具证据"的轮数。见下面的空转判据。 */
    let emptyRounds = 0;
    let stopReason = '';
    while (settings.enabled) {
      checkStop();
      if (userCount() > usersAtStart) { stopReason = '用户发来了新消息'; break; }
      const all = snapshot().messages;
      const roundMsgs = all.slice(roundStartIdx);
      const plan = planTools?.current();
      const planSig = planSignature(plan);
      if (autoRound > 0) {
        const progressed = planSig !== planSigAtRoundStart
          || isSubstantiveRound(roundMsgs, all.slice(0, roundStartIdx), snapshot().members);
        stalls = progressed ? 0 : stalls + 1;
        /*
         * 空转判据：一整轮没有任何工具证据，也没有让计划前进一步 —— 这一轮是纯推演。
         *
         * 真实发生过的样子（2026-11-08 的一场群）：七个成员连续十几轮讨论"项目在哪个目录"、
         * "MXP 是什么"，每轮都写得很长、很正式，但没有一条 file:line、没有一个命令输出。
         * `stallRounds` 默认 0（有意如此：轮级门限会误杀"正在验证"的轮次），于是没人叫停。
         *
         * 这条和它互补而不是重复：`stallRounds` 看"有没有实质产出"，这里看"有没有证据"。
         * 模型可以把话说得更像产出，但不能凭空造出一条 grep 结果 —— 所以证据是更难伪造的那个信号。
         */
        const roundHasEvidence = roundMsgs.some((m) => m.content.includes('·证据〕'));
        emptyRounds = roundHasEvidence || planSig !== planSigAtRoundStart ? 0 : emptyRounds + 1;
        // 显式配了 SHE_CLUSTER_AUTO_STALL 的人，用他自己那条判据与文案（老行为不变）。
        if (emptyRounds >= 2 && settings.stallRounds <= 0) {
          stopReason = `连续 ${emptyRounds} 轮没有任何工具证据（都在推演）——先让成员去查，再继续讨论`;
          break;
        }
        /*
         * 默认不停（stallRounds<=0）。判断"有没有进展"是模型自己的事，轮级门限只会把
         * "正在验证、还没出结果"的那几轮掐掉。显式设了 SHE_CLUSTER_AUTO_STALL>0 才按老规矩。
         */
        if (settings.stallRounds > 0 && stalls >= settings.stallRounds) {
          stopReason = `连续 ${stalls} 轮没有新的实质产出`;
          break;
        }
      }
      const decision = decideContinuation({
        roundMessages: roundMsgs,
        members: snapshot().members,
        plan,
        roundStartedAt,
        userDirective,
      });
      if (!decision.proceed) { stopReason = decision.reason; break; }
      if (autoRound >= settings.maxRounds) {
        stopReason = `已达到自动续跑上限 ${settings.maxRounds} 轮（SHE_CLUSTER_AUTO_MAX）`;
        break;
      }

      autoRound++;
      roundStartIdx = snapshot().messages.length;
      roundStartedAt = Date.now();
      planSigAtRoundStart = planSig;
      const phaseLabel = `自动续跑 第 ${autoRound} 轮`;
      // Appended, never edited in: the transcript every member reads only ever grows.
      opts.store.append(opts.roomId, {
        role: 'system',
        name: '系统',
        content: renderContinuationNote(autoRound, settings.maxRounds, decision, plan),
      });
      opts.onEvent?.({ type: 'status', content: `${phaseLabel}：${decision.reason}`, phase: phaseLabel } as any);

      const ids = new Set(decision.targets.map((m) => m.id));
      const current = snapshot().members.filter((m) => ids.has(m.id));
      await runParallel(current.filter((m) => m.phase === 'work'), '并行产出');
      await runParallel(current.filter((m) => m.phase === 'review'), '并行审查');
      const closer = membersOf('lead');
      const roundSummarizer = closer[1] ?? closer[0];
      if (roundSummarizer) await speak(roundSummarizer, '汇总与下一步');
    }

    if (autoRound > 0 && stopReason) {
      opts.store.append(opts.roomId, {
        role: 'system',
        name: '系统',
        content: `【系统·自动续跑结束】共续跑 ${autoRound} 轮，停止原因：${stopReason}。`,
      });
    }
    if (stopReason && settings.enabled) {
      opts.onEvent?.({ type: 'status', content: `自动续跑结束：${stopReason}`, phase: '本轮完成' } as any);
    }

    /*
     * 收尾把提案汇总成一条清单：提案散在各条系统消息里，人要一条条翻才能知道这群到底提了什么。
     * 汇总放在最后，既是给用户的交付物，也是下一次讨论的起点。
     */
    const props = snapshot().messages.filter((m) => m.role === 'system' && m.content.startsWith('【提案·'));
    if (props.length) {
      opts.store.append(opts.roomId, {
        role: 'system',
        name: '系统',
        content: [
          `【系统·提案清单】这一场共 ${props.length} 条提案（群没有写权限，等主 agent 或人来执行）：`,
          ...props.map((p) => p.content.split('\n')[0]),
        ].join('\n'),
      });
    }

    opts.store.setStatus(opts.roomId, 'idle');
    opts.onEvent?.({ type: 'done' });
    return snapshot();
  } catch (err) {
    if (err instanceof ClusterInterrupted || signal.aborted) {
      opts.store.setStatus(opts.roomId, 'idle');
      opts.store.append(opts.roomId, { role: 'system', name: '系统', content: '（已中断）' });
      opts.onEvent?.({ type: 'status', content: '已中断', phase: '已中断' } as any);
      opts.onEvent?.({ type: 'done' });
      return snapshot();
    }
    const msg = err instanceof Error ? err.message : String(err);
    opts.store.setStatus(opts.roomId, 'error', msg);
    opts.store.append(opts.roomId, { role: 'system', name: '系统', content: `运行失败：${msg}` });
    opts.onEvent?.({ type: 'error', error: msg });
    throw err;
  }
}

/**
 * Ask the LLM to write a skill for one role.
 * Used by the custom-role editor ("描述需求让 AI 帮忙生成 skill").
 */
export async function generateRoleSkill(
  config: SheConfig,
  role: { name: string; title: string },
  requirement?: string,
): Promise<string> {
  if (!config.llm.apiKey) throw new Error('LLM API key missing');
  const provider = createProvider(config);
  const prompt = `为 Pulse 工作群的「${role.name}」角色写一份 skill（Markdown）。
职责概述：${role.title}
${requirement ? `用户补充要求：${requirement}` : ''}

要求：中文；包含「职责 / 输入 / 输出格式 / 禁忌 / 与其他角色交接」五个小节；300-600 字；
并行工作时不要抢占其他角色的职责；不要写代码块围栏外的寒暄或解释。`;
  const reply = await provider.chat([
    { role: 'system', content: '你只输出 Markdown skill 正文，不要任何前后缀说明。' },
    { role: 'user', content: prompt },
  ]);
  return (reply.content || defaultSkillFor(role.name, role.name)).trim();
}

/** Ask leader LLM to write cluster-*.md skills into custom/. */
export async function initClusterIdentitySkills(config: SheConfig, workspaceRoot: string): Promise<string[]> {
  if (!config.llm.apiKey) throw new Error('LLM API key missing');
  const provider = createProvider(config);
  const dir = join(workspaceRoot, '.she', 'skills', 'custom');
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];

  await Promise.all(
    DEFAULT_ROLES.map(async (m) => {
      const prompt = `为 Pulse 自动化讨论群生成角色 skill（Markdown）。角色：${m.name}（${m.key}）职责：${m.title}。
要求：中文；含「职责 / 输入 / 输出格式 / 禁忌 / 与其他角色交接」；300-600字；并行时不抢他人职责；不要代码块围栏外的废话。`;
      const reply = await provider.chat([
        { role: 'system', content: '你只输出 Markdown skill 正文。' },
        { role: 'user', content: prompt },
      ]);
      const body = (reply.content || defaultSkillFor(m.key, m.name)).trim() + '\n';
      const file = join(dir, `cluster-${m.key}.md`);
      writeFileSync(file, body, 'utf8');
      written.push(file);
    }),
  );

  return written;
}
