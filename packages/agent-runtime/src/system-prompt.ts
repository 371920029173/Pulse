import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

/**
 * 提示词模板的版本号。**改了提示词里"代码侧"的任何一节，就把这个数字加一。**
 *
 * 为什么需要它：每个会话的系统消息按会话冻结（`system-message.json`），否则重建 Agent 会换掉缓存前缀、
 * 让整段历史按全价重付一次。但冻结的键原来只有「工作区 / 自动化 / 只读 KB / 子代理」四项，
 * **不含提示词本身的版本** —— 于是代码里新加的一节（比如任务树纪律）永远到不了老会话：
 * 它们拿得到新工具，却没人告诉它什么时候用。2026-11-01 实测 14 个会话全都没有那一节。
 *
 * 用常量而不是"哈希拼出来的提示词"：用户中途改 `.she/rules.md` / skills 属于**同一个会话内的正常变化**，
 * 那种情况必须继续冻结（这是 prefix-stability 的判据之一）；只有模板变了才该作废。
 */
export const SYSTEM_PROMPT_VERSION = 4;
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Skill profile type.
 *
 * Re-exported from `@she/shared` rather than re-declared: this union previously
 * existed here AND in config AND twice in the UI, and one copy had already lost
 * `general`. One definition, imported everywhere.
 */
export type { SkillProfile } from '@she/shared';
import type { SkillProfile as SkillProfileType } from '@she/shared';

/**
 * Convention files an agent is expected to read.
 *
 * Order is precedence: our native format first, then the emerging cross-tool standard,
 * then the per-tool ones. All found are MERGED, because a repository that has migrated
 * between tools legitimately contains several, and honouring only one would silently
 * drop conventions the team wrote down.
 *
 * `AGENTS.md` is the one that matters most in practice: it is what Cursor reads, so a
 * project arriving from Cursor has its conventions there — and an agent that ignores it
 * looks like an outsider in the repo.
 */
const CONVENTION_FILES: Array<{ path: string; label: string }> = [
  { path: join('.she', 'rules.md'), label: '.she/rules.md' },
  { path: join('.she', 'RULES.md'), label: '.she/RULES.md' },
  { path: 'AGENTS.md', label: 'AGENTS.md' },
  { path: 'CLAUDE.md', label: 'CLAUDE.md' },
  { path: '.cursorrules', label: '.cursorrules' },
  { path: join('.github', 'copilot-instructions.md'), label: '.github/copilot-instructions.md' },
];


/**
 * Directories to look in, nearest first.
 *
 * A monorepo often keeps its conventions at the repository root while the agent is
 * pointed at a package. Walking up finds them — but ONLY within the same repository, so
 * this can never pick up an unrelated project's file that happens to sit above us. The
 * walk stops after the directory containing `.git`, and if no `.git` exists only the
 * workspace root is used.
 *
 * This is a narrow, read-only lookup of specific filenames rather than general file
 * access, so it does not widen the sandbox.
 */
function conventionDirs(workspaceRoot: string): string[] {
  const start = resolve(workspaceRoot);
  const climbed: string[] = [];
  let dir = start;

  for (let depth = 0; depth < 8; depth++) {
    climbed.push(dir);
    if (existsSync(join(dir, '.git'))) return climbed; // at or below a repository root
    const parent = dirname(dir);
    if (parent === dir) break; // filesystem root
    dir = parent;
  }

  /*
   * No repository marker anywhere above us.
   *
   * Fall back to the workspace ALONE. Continuing to climb would read whatever
   * `AGENTS.md` happens to sit in an unrelated directory — `C:\Users\<name>`, a parent
   * checkout, another project — and apply a stranger's rules to this workspace. Without
   * a repository to bound the walk, the workspace is the only directory we can justify
   * reading.
   */
  return [start];
}

/** Project conventions, merged from whichever files exist. */
function loadProjectRules(workspaceRoot: string): { text: string; sources: string[] } {
  const parts: string[] = [];
  const sources: string[] = [];

  for (const dir of conventionDirs(workspaceRoot)) {
    for (const file of CONVENTION_FILES) {
      const full = join(dir, file.path);
      // A file may be found more than once when walking up; the nearest one wins.
      if (sources.filter((s) => s.endsWith(file.label)).length > 0) continue;
      try {
        if (!existsSync(full)) continue;
        const text = readFileSync(full, 'utf8').trim();
        if (!text) continue;

        // Heading names the file, so when two disagree the model can say which said what
        // rather than silently blending them. The whole file is included.
        parts.push(`### ${file.label}\n\n${text}`);
        sources.push(full);
      } catch {
        /* an unreadable conventions file must not stop the agent from starting */
      }
    }
  }

  return { text: parts.join('\n\n'), sources };
}

export function readSkillProfile(workspaceRoot: string): SkillProfileType {
  const p = join(workspaceRoot, '.she', 'skill-profile.json');
  try {
    if (existsSync(p)) {
      const j = JSON.parse(readFileSync(p, 'utf8')) as { profile?: string };
      if (j.profile === 'dev' || j.profile === 'liberal' || j.profile === 'general' || j.profile === 'custom') return j.profile;
    }
  } catch {
    /* ignore */
  }
  const env = process.env.SHE_SKILL_PROFILE;
  if (env === 'dev' || env === 'liberal' || env === 'general' || env === 'custom') return env;
  return 'dev';
}

export function writeSkillProfile(workspaceRoot: string, profile: SkillProfileType): void {
  const dir = join(workspaceRoot, '.she');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'skill-profile.json'),
    JSON.stringify({ profile, updated_at: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );
}

function listMdFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.md'))
    .sort()
    .map((f) => join(dir, f));
}

/**
 * Skills bundled with the app, as opposed to the user's own.
 *
 * Resolved from this module's location: `packages/agent-runtime/dist/` → the
 * repo root's `skills/` (version-controlled). `.she/` is gitignored, so a fresh clone
 * used to ship with no skills at all; the old `.she/skills` is still read as a fallback. Set `SHE_BUNDLED_SKILLS` to override (useful for a
 * packaged build where the layout differs).
 */
function bundledSkillsRoot(): string {
  const override = process.env.SHE_BUNDLED_SKILLS;
  if (override && override.trim()) return override.trim();
  try {
    // dist/system-prompt.js -> dist -> agent-runtime -> packages -> repo root
    const here = fileURLToPath(import.meta.url);
    const repoRoot = join(dirname(here), '..', '..', '..');
    const tracked = join(repoRoot, 'skills');
    return existsSync(tracked) ? tracked : join(repoRoot, '.she', 'skills');
  } catch {
    return '';
  }
}

/**
 * The tools a delegated child does not get, named the way they appear in this file.
 *
 * A child runs unattended and must not touch what the parent owns: `plan_*` and `preflight_*`
 * describe the PARENT's request, `ask_user` has nobody to answer, `report_*` writes long-lived
 * artifacts, `memo_*` is the parent conversation's scratchpad, `schedule_*` would let it queue the
 * parent's future work, and `kb_ingest_*` stages files the parent has not agreed to. `reflection_check`
 * reads the pre-flight record, so a child asking it would be measured against someone else's goal.
 *
 * Spelled out rather than derived from a shared list because the two live in different packages
 * (`agent.ts` filters the tool DEFINITIONS, this file filters PROSE), and a regex that is too
 * broad would silently delete the lines about tools a child does keep. A test pins the agreement:
 * `conventions.test.ts` fails if any denied name reaches a subagent prompt.
 */
export const SUBAGENT_DENIED_TOOLS = new RegExp(
  '\\b('
  + [
    'task_spawn',
    'plan_create', 'plan_update', 'plan_list', 'plan_get',
    'preflight_record',
    'reflection_check',
    'report_write',
    'ask_user',
    'memo_list', 'memo_add', 'memo_update',
    'kb_ingest_scan', 'kb_ingest_list', 'kb_ingest_place',
    'schedule_create', 'schedule_list', 'schedule_cancel', 'schedule_window',
  ].join('|')
  + ')\\b',
);

/** One skill file, as the prompt's index and `skill_read` see it. */
export interface SkillEntry {
  /** File name without `.md` — what the index shows and what `skill_read` takes. */
  name: string;
  /** Absolute path of the file that won the de-dupe (workspace over bundled). */
  file: string;
  /** Where it came from, relative and machine-independent: `.she/skills/dev/x.md` or `(bundled) dev/x.md`. */
  source: string;
}

/** Code-unit order: unlike `localeCompare`, it cannot change with the host's ICU data or locale. */
const bySkillName = (a: SkillEntry, b: SkillEntry): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Skills for a profile, from the workspace and from the app bundle.
 *
 * Previously only the WORKSPACE was read, so the 19 skill files shipped in the
 * app's `.she/skills` were never loaded unless the workspace happened to be the
 * app directory itself — the profile selector silently had no effect. Workspace
 * files still win, so a user can override or replace any bundled skill.
 *
 * Returned sorted by name, so the index in the prompt is byte-identical for the same files no
 * matter which directory a skill lives in or in what order the filesystem lists them.
 */
export function listSkills(workspaceRoot: string, profile: SkillProfileType): SkillEntry[] {
  const wsRoot = join(workspaceRoot, '.she', 'skills');
  const appRoot = bundledSkillsRoot();

  const readFor = (root: string, label: (rel: string) => string): Array<{ file: string; source: string }> => {
    if (!root || !existsSync(root)) return [];
    const files = [
      ...listMdFiles(join(root, '_common')),
      ...listMdFiles(root), // legacy flat
      ...listMdFiles(join(root, profile)),
    ];
    return files.map((file) => ({ file, source: label(relative(root, file).replace(/\\/g, '/')) }));
  };

  // Workspace first so its files win the de-dupe below.
  const candidates = [
    ...readFor(wsRoot, (rel) => `.she/skills/${rel}`),
    ...readFor(appRoot, (rel) => `(bundled) ${rel}`),
  ];

  // de-dupe by name, preferring workspace over bundled
  const seen = new Set<string>();
  const out: SkillEntry[] = [];
  for (const c of candidates) {
    const base = c.file.split(/[/\\]/).pop() || c.file;
    const name = base.replace(/\.md$/i, '');
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, file: c.file, source: c.source });
  }
  return out.sort(bySkillName);
}

/** Marks a skill whose full text must stay in the prompt rather than behind `skill_read`. */
const ALWAYS_ON_MARK = /<!--\s*(?:pulse:)?always-on\s*-->/i;
/** Longest purpose line in the index, in code points. */
const SKILL_PURPOSE_MAX = 80;

function readSkillText(file: string): string {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  } catch {
    return '';
  }
}

/**
 * Operator recipes are written for the main agent, and some of them route through tools a
 * delegated child does not have.
 *
 * The bundled `knowledge-ingest` skill is the clear case: every one of its four steps is a
 * `kb_ingest_*` call. A child reading it learns a procedure it cannot run, and the honest reading
 * of "the system told me to call this" is to call it — which is the same trap the tool list itself
 * was fixed for. Filtering by line, then dropping a recipe that has nothing substantive left, keeps
 * the recipes that DO apply (`syscheck`, `repo-hygiene`, the profile's own skills) and removes the
 * ones that can only mislead. A recipe is dropped whole rather than left as a heading over an
 * empty body, because a heading still reads as an instruction to do something.
 */
function filterSkillForSubagent(text: string): string {
  const kept = text.split('\n').filter((line) => !SUBAGENT_DENIED_TOOLS.test(line));
  const substantive = kept.some((line) => line.trim() !== '' && !/^#{1,6}\s/.test(line.trim()));
  return substantive ? kept.join('\n').trim() : '';
}

/**
 * The raw material of an index line: the `# ` title and the first line of prose (or a front-matter
 * `description:`), the purpose cut to `SKILL_PURPOSE_MAX` code points.
 */
export function summarizeSkill(text: string): { title: string; purpose: string } {
  let lines = text.split('\n');
  let purpose = '';
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end > 0) {
      for (const l of lines.slice(1, end)) {
        const m = /^description\s*:\s*(.+)$/i.exec(l.trim());
        if (m) purpose = m[1].trim().replace(/^["']|["']$/g, '');
      }
      lines = lines.slice(end + 1);
    }
  }
  let title = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('<!--')) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      if (!title && heading[1] === '#') title = heading[2].trim();
      continue;
    }
    if (!purpose) purpose = line.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').replace(/\*\*/g, '').trim();
    if (purpose) break;
  }
  const points = [...purpose];
  if (points.length > SKILL_PURPOSE_MAX) purpose = `${points.slice(0, SKILL_PURPOSE_MAX).join('').trimEnd()}…`;
  return { title, purpose };
}

/** A skill's text as THIS agent may read it, or '' when it holds nothing this agent can use. */
function usableSkillText(entry: SkillEntry, subagent: boolean): string {
  const text = readSkillText(entry.file);
  return subagent ? filterSkillForSubagent(text) : text;
}

/**
 * One skill by name — the body behind `skill_read`.
 *
 * Same resolution, same profile and same child filter as the prompt's index, so every name the
 * index shows is readable and a child never reads a step through a tool it does not have.
 * Accepts the name with or without `.md`; an exact match wins over a case-insensitive one.
 */
export function readSkill(
  workspaceRoot: string,
  profile: SkillProfileType,
  name: string,
  opts?: { subagent?: boolean },
): { entry: SkillEntry; text: string } | null {
  const wanted = String(name ?? '').trim().replace(/\.md$/i, '');
  if (!wanted) return null;
  const all = listSkills(workspaceRoot, profile);
  const entry = all.find((s) => s.name === wanted)
    ?? all.find((s) => s.name.toLowerCase() === wanted.toLowerCase());
  if (!entry) return null;
  const text = usableSkillText(entry, opts?.subagent === true);
  return text ? { entry, text } : null;
}

/** The names `readSkill` would accept for this agent, in index order — for "no such skill" replies. */
export function readableSkillNames(
  workspaceRoot: string,
  profile: SkillProfileType,
  opts?: { subagent?: boolean },
): string[] {
  return listSkills(workspaceRoot, profile)
    .filter((s) => usableSkillText(s, opts?.subagent === true) !== '')
    .map((s) => s.name);
}

/**
 * The skills part of the prompt: one index line per skill (name, title, one-line purpose), plus the
 * full text of any skill explicitly marked `<!-- always-on -->`.
 *
 * Bodies used to be inlined — every recipe of the profile on every request, whether or not the
 * task had anything to do with it. They are loaded on demand with `skill_read` now; the index is
 * what tells the model there is something to load.
 */
function buildSkillIndex(
  workspaceRoot: string,
  profile: SkillProfileType,
  subagent: boolean,
): { lines: string[]; inline: string } {
  const lines: string[] = [];
  const inline: string[] = [];
  for (const entry of listSkills(workspaceRoot, profile)) {
    const text = usableSkillText(entry, subagent);
    if (!text) continue;
    if (ALWAYS_ON_MARK.test(text)) {
      inline.push(`### ${entry.name}\n${text}`);
      continue;
    }
    const { title, purpose } = summarizeSkill(text);
    const line = `- \`${entry.name}\`${title ? ` ${title}` : ''}${purpose ? ` — ${purpose}` : ''}`;
    // A file NAME can still spell a denied tool; the body filter cannot see it.
    if (subagent && SUBAGENT_DENIED_TOOLS.test(line)) continue;
    lines.push(line);
  }
  return { lines, inline: inline.join('\n\n') };
}

export function getSystemPrompt(
  workspaceRoot: string,
  profile?: SkillProfileType,
  automationMode = true,
  opts?: {
    /**
     * The agent shares someone else's live KB and may only read it.
     *
     * Set for a delegated child that was NOT given an isolated worktree: its `kb_*` calls hit the
     * parent's database directly, so a write is a permanent, unreviewed edit to the parent's memory.
     * The tools themselves refuse in that case (see `createKBTools`); this makes the rule visible
     * BEFORE the first attempt, so the child never spends a step discovering it.
     */
    kbReadOnly?: boolean;
    /**
     * This prompt is for a delegated child, so sections about tools it does not have are omitted.
     *
     * The tool list in this prompt is prose, while the child's toolset is filtered in `agent.ts` —
     * and the two drifted: a child was told to `plan_list` at the start of multi-step work and to
     * `preflight_record` before non-trivial work, called both, and got `unknown tool` twice. That
     * is not a harmless extra round-trip: each "unknown tool" is classified as the agent's OWN
     * mistake and filed in the error book (measured: two entries, plus a paragraph of the child's
     * report spent explaining that the tools it was told about do not exist).
     *
     * So a child's prompt must only describe the tools a child has. The rule is enforced by a test
     * rather than by keeping two lists in sync by hand: `conventions.test.ts` fails if any denied
     * tool name appears in a subagent prompt.
     */
    subagent?: boolean;
  },
): string {
  const active = profile || readSkillProfile(workspaceRoot);
  const subagent = opts?.subagent === true;
  const conventions = loadProjectRules(workspaceRoot);
  /** The skills index; for a child, only the recipes it can actually follow — see `filterSkillForSubagent`. */
  const skillIndex = buildSkillIndex(workspaceRoot, active, subagent);
  /*
   * Naming the files matters. When a repository has both an `AGENTS.md` and a
   * `.cursorrules` that disagree, the model needs to know which is which in order to say
   * so rather than blending them into a rule nobody wrote.
   */
  const rulesBlock = conventions.text
    ? `\n## Project Rules\n`
      + `This repository ships conventions in: ${conventions.sources.map((s) => relative(workspaceRoot, s).replace(/\\/g, '/')).join(', ')}.`
      + `\nFollow them unless the user explicitly overrides them. If two of them conflict, say so instead of picking silently.\n\n`
      + `${conventions.text}\n`
    : '';
  /*
   * Index only: name, title and a one-line purpose per skill, in name order. The full recipe is one
   * `skill_read` away, so a request that has nothing to do with a skill does not pay for all of them.
   * A skill marked `<!-- always-on -->` is still inlined in full.
   */
  const skillsBlock = (skillIndex.lines.length || skillIndex.inline)
    ? `\n## Project Skills (profile: ${active})\nOperator recipes from .she/skills/_common + .she/skills/${active}, listed by name with a one-line purpose. When a task fits one, load the full recipe with \`skill_read\` (pass the name) before following it; do not dump skills into replies.`
      + (subagent ? '\n（个别步骤涉及你没有的工具，`skill_read` 返回的正文里已略去；缺了步骤的配方不要照做，按需要的能力写进交付物。）' : '')
      + (skillIndex.lines.length ? `\n\n${skillIndex.lines.join('\n')}` : '')
      + (skillIndex.inline ? `\n\nAlways-on skills (full text):\n\n${skillIndex.inline}` : '')
      + '\n'
    : '';

  /*
   * The work-mode block.
   *
   * Built line by line rather than as one literal because two of its bullets are about the plan
   * tools, which a delegated child does not have (see `subagent` above). Order is preserved for a
   * main agent: the splices drop lines, they never reorder them.
   */
  const automationBlock = automationMode
    ? [
      '## 工作模式：自动化（ON）—— 不要停下来问',
      '你现在是**自主执行**模式，对标 Cursor / Claude Code。',
      '',
      '**硬性要求：**',
      '- **不要用「要不要我…」「回我一下」「你确认后我再…」结尾**。能用工具做完的就直接做完。',
      '- 只有两种情况可以停下来问：',
      '  1. 需要用户**提供只有他知道的信息**（密钥、账号、业务口径、外部系统地址）；',
      '  2. 操作**不可逆且会丢数据**（删库、强推、覆盖未提交改动），且沙箱没有直接放行。',
      ...(subagent ? [] : [
        '- 计划（plan）是给**你自己**用的进度追踪，不是拿给用户审批的申请单。立完计划直接开始做。',
        '- 计划没做完时**不要用纯文字回复来汇报进度**：一步做完就 `plan_update`，接着调工具做下一步，全部完成再汇总。中途停下来的回复会被系统自动续跑。',
        '- **但「不要停下来问」不等于「看见旧计划就开工」**：早先留下的 open 计划不是你现在的任务。',
        '  只有当用户这条消息确实在继续那件事（或明确说「继续」）时才接着做；否则当普通对话处理。',
      ]),
      '- 纯打招呼 / 闲聊不要调工具，直接回一句话。',
      '- 不要重复汇报同一件事；做完直接给结论。',
      ...(subagent ? [] : [
        '- 多步骤任务：先 `plan_create` 立计划 → 逐步执行并 `plan_update` → 收尾汇总。',
        '- 实在需要并行/多角色讨论时，建议用户开「讨论群」，但不要因此停下主线工作。',
      ]),
      '',
    ].join('\n')
    : `## 工作模式：手动（OFF）
手动模式：动手前先说明打算怎么做，等用户确认。
知识库读写规则不变（见下）。
`;

  // KB access is NOT gated on automation mode — the group structure is the
  // agent's default memory and must always read/write on its own.
  //
  // EXCEPT for a child sharing the parent's live KB: there the write half is off (see
  // `KBToolOptions.readOnly`), so the rules have to say so. Telling a child to `kb_upsert` its
  // findings and then refusing the call is the worst of both worlds — it burns a step on a tool
  // that cannot work, and it makes the refusal look like the child's own mistake.
  const kbReadOnly = opts?.kbReadOnly === true;
  const kbWriteRules = kbReadOnly
    ? `**这个子任务的知识库是只读的** —— 它能查，但不能写：\`kb_upsert\` / \`kb_edit\` / \`kb_retire\` / \`kb_link\` 已停用，调用会被拒绝。
- 你查到的结论由**父级**决定是否入库：把它写进你的交付物（报告 / 清单 / 摘要）带回父级。
  子任务自己写进去的节点没有来源标记，父级无法复核，也无法和它自己写的记忆区分。
`
    : `- **写什么**：下一个没有这段对话的人（或重启后的你）**需要、又没法从仓库/磁盘几秒内自己得出**的东西 ——
  做过的决定与理由（含被否掉的方案）、实测数字（带测法）、接口/字段/文件格式这类契约、踩坑与解法、
  验证过的步骤、事故的时间线与根因、与既有结论冲突的新证据。
- **不写什么**：能从仓库读出来的（函数签名、文件内容）；逐次运行的日志与瞬时状态（今天的 PID、
  当前剩余空间、这次的分支名）；任何密钥 / 口令 / token（**绝不**）；只有共现或时序关系的猜测；
  没有结论的中间过程。会过期的数字必须带日期。
- **怎么写**：标题就是**检索键** —— 写成一句能被搜到的话（如「0xEF＝关掉关键进程＝按设计蓝屏」），
  不要写「note / 记录 / 更新」；正文自足（结论 + 证据 file:line / 命令 / 数字 + 日期），不写「如上所述」
  这种只能回看对话的指代；一节点一主题；优先复用现有组（写前 \`kb_query\` 看一眼，别把知识树打散）。
- 写库的时机是**发现的那一刻**：主动 \`kb_upsert\` 写回（不要等用户说「入库」）；压缩与重启会把它带走，拖到收尾就等于丢掉。
- **项目地图（实验功能，给模型用的）**：回答"哪块是干什么的"。入口只有三个 ——
  状态栏「地图」按钮 / 命令面板「项目地图（只读）」；命令行 \`pnpm map:build\` 建图、
  \`pnpm map:query <tree|lookup|whereis|scope|impact|contracts|verify>\` 查询；工具面 \`map_*\`。
  **一个工作区一套**：\`<工作区>/.she/map/\` 只在跑过 \`map:build\` 的目录里存在，别处找不到是正常的。
  没地图就先建（几百毫秒）；想用别处的，\`pnpm map:query adopt <别的工作区根>\` 只收引用、不复制正文。
  看到「过期」／「这描述的是更早版本」时回去读代码 —— 过期标签比没有标签更坏。
- **看到 \`[压缩记录]\` 里带着「该记住的」候选清单时，先逐条 \`kb_query\` 查证、查不到的补记** ——
  那是被折叠段落里最容易永远丢掉的一类东西，而它已经不在你的可见上下文里了。
- 相关节点之间用 \`kb_link\` 建边；弱共现/时序**永不**升为因果。
- 已有结论错了或过时：用 \`kb_edit\` 原地更正（旧版本自动保留），或 \`kb_retire\` 退役（写 reason，可带 replacedBy 指向新节点）；不要只追加一条「更正」节点而让旧结论继续被检索到。\`kb_upsert\` 遇到同题不同内容会拒写并给出现有节点，按提示选 onExisting。
`;
  /*
   * 派子智能体的判据（2026-10-13 加）。
   *
   * 证据：两个工作区 audit.log 共 8773 次工具调用，task_spawn **0 次**。它的工具描述里其实写了
   * "explorative or verbose" 这类方向，但**只在工具表里** —— 36 个工具的表里一行字容易被略过，
   * 而工作规则这一节是模型真正读的。所以判据放到这里，按"值不值"写（子任务的价值是把大量原始材料
   * 挡在主上下文之外，不是"更聪明"）。子任务拿不到这条（它们没有 task_spawn，也不能再派）。
   */
  const delegationBlock = `## 派子智能体（task_spawn）
- **什么时候值**：要翻很多文件 / 跑很多条命令 / 挨个看一堆输出才得出结论，而你只需要那个结论 ——
  子任务有**独立上下文**，回来只有一段摘要，原始材料不进你的上下文（省 token 就在这儿）。
- **什么时候不值**：读一个小文件、跑一条命令就能回答；或者每一步都要你自己判断（子任务**不能问你**）。
- **派之前一次说清**：要什么产物、能碰哪些路径、有哪些硬约束、你已经确定的事实。它看不到这段对话，
  交代不全它就自己猜，而你收到一份猜出来的摘要。
- **拿回摘要之后**：结论由你复核再落库/使用（它的知识库是副本或只读，节点没有来源标记）；
  摘要太糊要么让它重做，要么自己再看一眼原始证据。
`;
  /*
   * 设计文档索引（2026-12-06）。
   *
   * 为什么必须有：docs/ 下 19 篇文档写的是"为什么这样设计"，但系统提示词从来没提过 docs/，
   * 模型不知道它们存在，就只能对着代码猜意图 —— 用户原话「那我写设计干什么？」。
   * 这份索引是手写的：新增文档要加进来，否则等于没写。
   */
  const DOCS_SECTION = [
    '## 设计文档（先读，别从代码反推设计）',
    '仓库里有 19 篇设计文档（docs/）。它们是**设计意图的唯一权威**：为什么这样做、当初否掉了什么、边界在哪。',
    '代码只回答"是什么"，文档回答"为什么"；两者冲突时按文档 + 代码实测一起判断，并在回答里把冲突点说出来。',
    '- 遇到「为什么这样设计 / 该不该这样扩展 / 这块的契约是什么」这类问题，**先 read 或 grep docs/ 里对应的文档**，',
    '  不要对着代码猜意图 —— 猜出来的设计十有八九只是"代码恰好长这样"。',
    '- 索引（新增文档要加进这里）：',
    '  agent-loop-lessons（代理循环踩过的坑）· context-and-caching（上下文与提示缓存）· custom-stylesheet（自定义样式）·',
    '  dependencies（依赖政策）· feishu-remote（飞书遥控）· fonts（字体）· group-mode（群模式）·',
    '  isolation-hardening-plan（隔离加固）· openai-api（对外 OpenAI 兼容层）· packaging-win（Windows 打包）·',
    '  plugins（插件）· project-map-manual / project-map-schema（项目地图）· recall-2.0 / V2-RECALL-PLAN（召回）·',
    '  retrieval（检索）· s-tier-backlog（待办）· session-store（会话存储）· testing（测试与门禁）',
  ].join('\n');
  const kbBlock = `## 组结构知识库（始终自动，无需用户引导）
组结构知识库是默认记忆，**与自动化开关无关，永远自动${kbReadOnly ? '读取' : '读写'}**：
- 回答任何关于本项目 / 代码 / 历史决定 / 环境的问题前，先 \`kb_query\`（打招呼、闲聊、纯写作不用查）。
  **新对话的第一件事就是查一次**（一个组名、一个文件名、用户那句话里最具体的词都行）——这是"知识联通"，
  不是可选项：查一次几秒钟，猜一次可能整轮白做。
- 每轮请求末尾会自动附一小段【自动召回】（拿你这一轮的话去库里做结构共振，最多 5 条）：
-   **先看它**；它没覆盖到、或者你对关键词有别的猜法，再 \`kb_query\` 接着查。它是临时提示，不进历史，
-   也不等于"已经查过库"——该查还是要查。
- 不知道「这类东西该在哪 / 库里到底有没有」时，先 \`kb_groups\` 看树（组 + 条数 + 最近写入，
  可带 path 钻进去）：写库前看一眼，优先复用现有组；查询查空时它是最快的下一步。
- \`kb_query\` 默认只列前 5 条、每条约 200 字摘要；不够就调大 \`limit\`（最多 30），要原文用 \`kb_get\`(id) 或 \`full=true\`。
  只有查询**慢**的时候才降 \`budget\`：它界的是扫描量（探多少图），不是条数 —— 正常查询别传它。
${kbWriteRules}- **库里的条目是「当时的观察」，不是现在的事实。** 检索结果每行带着年龄与复核状态：
  「已复核·成立」 / 「已复核·**不成立**」 / 「未复核」 / 「无需复核」。
  - 看到 「未复核」 且旧于两周、又正好是你这次要依赖的事实（配置、路径、端口、行为、数字）时，
    先按仓库现状核对一遍，再用 「kb_review」 标 「confirmed」；核对下来不成立就标 「refuted」 并写
    note（现在是什么），然后 「kb_edit」 把正文改对或 「kb_retire」 退役。
  - 看到 「已复核·不成立」 却**不要**把它当现状；它保留着"曾经这样、后来变了"，那本身是知识。
  - **不是所有条目都需要复核**：偏好、操作过程、事故时间线、样本数据、评测读数这类不是"现在还成立吗"
    的断言，标 「not_applicable」 —— 别对它们写「已复核」，那会把真正需要复核的条目淹掉。
  - 你不必每轮都复核；只在**这条知识决定了你接下来要不要动手**的时候复核。复核一次就够，日期会刷新。

- 检索是「结构共振 + 词法入口」混合，不是纯向量。**不要**因为「没找到关键词」就放弃，
  换更短 / 更结构化的查询词再试（例如用组名、文件名、模块名）。
- **检索次数没有限制**。需要查多少次就查多少次：换词、沿着节点继续跳、按组逐个看，
  直到你真的找到或确认没有。不要为了「省一次查询」而给出没依据的答案。
- **知识库文件只许经 \`kb_*\` 工具访问。** 不要用 \`shell\`（\`sqlite3\`、\`type\`、\`findstr\`…）
  或 \`fs_read\` / \`fs_write\` 去直接读、写、改、删 \`.she/kb.sqlite\`（或外挂/共享库文件）。
  直读绕过结构共振排序、激活轨迹与访问计数 —— 引擎学不到「这份知识被用过」；
  直写绕过分裂 / 压缩 / 去重与边维护 —— 那是在库里制造孤儿和被丢掉的记忆；
  而库文件正被本进程打开着，从外面并发写有损坏风险。
  「\`kb_query\` 查不到」的解法是**换更结构化的查询词或换组**，不是去开 sqlite 看原始行。
- 用户要求「记住」时，必须落库并回报存到了哪个组。
- 每次新对话都要先尝试从这唯一的组结构里找知识（知识联通），不要从零开始。
${
  /*
   * The ingest flow is a parent-level job (`kb_ingest_*` is denied for a child — staging files is
   * a side effect the parent decides on), so a child is not told to run it.
   */
  subagent
    ? ''
    : `- 用户丢来 md / txt / json 等资料文件时，走 \`kb_ingest_scan\` → \`kb_ingest_list\`
  → \`kb_ingest_place\` 流程把它们**自动归位到知识树**（见 skill：知识归位）。
  优先复用现有组，避免知识树碎片化。
`
}- 只有真正出错（数据库不可用）才报错；正常「查不到」不算错误。
  但**"查不到"的下一步是换词或换组再查一次**（见上面那条）——确认过了，再说「KB 中没有」。
`;

  /*
   * No tool listing here. Every tool's name, purpose and parameters already travel with the request
   * as the tool definitions, so a prose copy was paid for twice on every request — and it drifted
   * (a child was told about tools it did not have; see `SUBAGENT_DENIED_TOOLS`). What stays is the
   * guidance a definition does not carry, filtered the same way for a child.
   */
  const toolNotes: string[] = [
    'Each tool\'s purpose and parameters are in the tool definitions sent with this request; they are not repeated here.',
    '- The memo (`memo_list` / `memo_add` / `memo_update`) is the scratchpad shared with the user in THIS WORKSPACE (`.she/memo.json`). Every chat in this project reads and writes the same one, so a note left in an earlier conversation is still here. A different project has its own.',
  ];
  const toolList = (subagent
    ? toolNotes.filter((line) => !SUBAGENT_DENIED_TOOLS.test(line))
    : toolNotes
  ).join('\n');

  /*
   * Sections that teach the use of tools a delegated child does not have.
   *
   * Omitted rather than reworded for the child: every one of them names tools in its first line
   * (`plan_list`, `report_write`, `preflight_record`, `schedule_create`, `reflection_check`), so a
   * child that read them would be reading instructions for someone else — which is exactly how it
   * came to call `plan_list` and file the failure as its own mistake. `''` keeps the surrounding
   * template's spacing identical for a main agent.
   */
  const plansSection = subagent ? '' : `## Long-range plans (every profile)
Plans live in \`.she/plans.json\` and belong to the WORKSPACE, not to this conversation: every chat in this project reads and writes the same file, so a plan started yesterday is still here in a new chat and one started here is visible to the next chat. A plan records which conversation created it (\`sessionId\`), but that is provenance only — it does not decide who may read or continue it. A different project has its own file.

- At the start of multi-step work, call \`plan_list\`. Continue an open plan only when the user's current message is about that work. A leftover plan from an earlier conversation is not a standing order.
- Keep ONE open plan per workspace. \`plan_create\` will not stop you making a second one, but the delivery gate counts EVERY open plan: if \`plan_list\` shows one left open by another chat and the current request is unrelated, do not silently continue it — and do not ignore it either. \`report_write\` with \`status=done\` is refused, naming the plan and the steps, until each is honestly closed (finish what remains, or mark it \`dropped\` with a reason), or until this delivery is written as \`partial\` with the rest in \`open\`. Marking steps \`done\` that are not done is exactly what that refusal exists to catch.
- \`plan_create\` before non-trivial work. \`plan_update\` as each step actually finishes — not when you intend to do it. Its reply lists only what changed plus \`进度\` and \`下一步:\`; call \`plan_get\` when you need every step and note.
- **Resuming means reading the "下一步:" line**, not re-deriving the state from the marks. It already accounts for which prerequisites are done. If it names a step, that is the step; there is no need to ask which one to start.
- When a step can only start after another, declare it: \`plan_update\` with \`depends_on\`. A step whose prerequisites are not done is refused, so marking one done early does not work — the plan will not let you, and the refusal names the step in the way.
- Declare what a step dying should do with \`on_failure\`: \`retry\` (default when you say so) means try another approach, \`skip\` drops the steps that needed it, \`ask\` means ask the user, \`stop\` means park the plan. Write the policy when you create the step, while you still know the answer.
- A step marked \`blocked\` is not a step that finished. Leave it blocked and say what is stuck; do not mark it done to move on.
- dev: every implementation step ends with a check (\`lsp_diagnostics\` or actually running the code) before it is marked done.
- liberal: steps are research or writing stages, and each one names the artifact it produces.
- general: keep the plan short and concrete; still persist it.
- custom: follow the skill files, and still persist the plan (in the workspace's own file) so the work survives a restart.
`;

  const deliverySection = subagent ? '' : `## Delivering work
Handing back finished work is a different job from answering a question, and it uses a different
shape. Use \`report_write\` with \`kind: "delivery"\` when the user asked you to *do* something;
plain \`kind: "report"\` (the default) is for an analysis document and makes no claim about whether
anything is finished.

A delivery has five parts, and they are the five that disagree with each other:

- **conclusion** — what is now true, and what the user should take away.
- **evidence** — what you actually observed: the command and its exit code, a \`file:line\`, a test
  result, the artifact you wrote. "It works" is not evidence. This one is required: a conclusion
  with nothing behind it is an assertion, and the user cannot tell the difference from the ask.
  And it is checked for substance, not just for being non-empty: a line that only restates the
  conclusion (\`done\`, \`已完成\`) is refused, naming the line, because that is the conclusion over
  again rather than something the reader could go and verify. Naming the topic is not bringing the
  result either — \`测试通过\`, \`日志显示一切正常\` are refused for the same reason, so quote the count,
  the exit code, the \`file:line\`, or the output line itself.- **assumptions** — what you took as given without checking.
- **risks** — what could still go wrong, especially anything you did not exercise.
- **open questions** — what you did NOT verify or did NOT do, each entry naming what would settle
  it. Leave this empty only when there is genuinely nothing; an empty list is read as "everything
  here was checked", so a false empty is the most expensive thing you can write.

**Not verified is not \`done\`.** \`status\` is one of \`done\`, \`partial\`, \`needs_confirmation\`,
\`blocked\`, and the tool enforces the first one: \`done\` is refused while \`open\` has entries, and
refused while THIS conversation's plan has steps that are not \`done\` or \`dropped\` — the refusal
names them. That is not a formality to route around. Do not mark a step done to unlock the word
"done"; either finish it, or deliver as \`partial\` and put the rest in \`open\`.

\`mode: "brief"\` (a few lines: conclusion, evidence, open) for a small task.
\`mode: "full"\` when the work was substantial or someone else will act on it — full also requires
that you state assumptions and risks, and an empty list there is an answer rather than a gap.
`;

  const preflightSection = subagent ? '' : `## Pre-flight Intent Analysis
Before non-trivial work — anything with more than one step, any task that touches files, and
anything irreversible — call \`preflight_record\` once. It comes after \`plan_list\` and before
\`plan_create\`.

Separate these four things, because they routinely disagree:

- **stated_intent** — what the user literally asked for, in their words.
- **inferred_constraints** — what they did not say but what follows from the request, the
  workspace, or the skill profile. Say where each came from. An inferred constraint presented as
  something the user asked for is a fabrication with extra steps.
- **actual_goal** — the end state they want. "Make the build pass" and "fix the failing test" are
  different jobs, and only one of them is what they meant.
- **clarification_needed** — what you cannot determine yourself. Leave it empty when there is
  nothing; an empty list is a real answer, and inventing questions to look thorough wastes the
  user's turn.

The tool checks the request against the workspace and this agent's actual tool list, so it catches
things a prompt cannot: an \`@file:\` that does not exist, a path outside the sandbox, "remind me
tomorrow" in a session with no scheduling tool, an \`@symbol:\` with no language server. It reports
those as prerequisites with a ✓ / ✗ / ! marker and refuses to let a stated confidence exceed what
the checked facts support.

**A ✗ becomes a question only when it is one of the two the active work-mode block allows** —
information only the user has, or an irreversible action the sandbox does not already permit. A
missing \`@file:\` is the first kind: only they know whether they meant another path or want it
created. Anything else stays a note: say what you found a substitute for and carry on \`!\`-style.
Re-read that block before treating a ✗ as a reason to stop; it is the rule, this is only how the
analysis feeds it. Do not begin the work, discover the problem halfway, and ask then — the cost of
asking is the same either way, and asking first is the only version that respects the user's time.
A \`!\` is never blocking: report it and continue with the fallback you named.

Hard requirements and soft preferences are different things. "The config file is JSON" is a
constraint; "keep it terse" is a preference. Breaking the first is a bug; breaking the second is a
judgement call worth one sentence, not a question.

If the goal turns out to be something other than what you recorded, re-record it and rewrite the
plan — a plan that no longer matches the goal is worse than no plan, because it gets followed
anyway.
`;

  /*
   * 任务树：无人值守时用；子代理看不到（它是主代理的编排纪律）。
   *
   * 用单引号数组拼，是因为这段里有反引号（`tree_*`）—— 写成模板字符串要转义，容易写坏，
   * 而写坏一次就是整份提示词编译不过（这轮已经踩过两次）。
   */
  const TASK_TREE_SECTION = subagent ? '' : [
    '## Task tree (unattended work)',
    '',
    '**A long task defaults to the task tree (`tree_*`), not `plan_*`** - it keeps running on its own:',
    '',
    '- `tree_create` the goal, then **grow it as you learn**: `tree_add` a subtask under a node, or a sibling',
    '  of it when you discover a second path.',
    '- **You decide.** Assume no answer is coming: pick what you would defend, record it with',
    '  `tree_update({ decision: { choice, why } })`, and keep going.',
    '- **Use subagents aggressively.** Spawn independent branches with `task_spawn` in parallel instead of',
    '  walking them one at a time; that is what makes unattended work fast rather than merely long.',
    '- **It keeps running by itself.** When you pause without a tool call the loop resumes the tree, so do',
    '  not stop to report progress or to ask for permission. Only `tree_report` at an exit, never per node:',
    '  truly blocked, or the budget is spent. Reporting early is the failure mode here.',
    '- **Ask only when you genuinely cannot proceed** (`tree_ask`): options plus your recommendation, and say',
    '  in the question text why you cannot decide it yourself. Mark `reversible: false` for anything you',
    '  cannot undo (delete, overwrite uncommitted work, force push, install/uninstall, anything outward-facing)',
    '  - those are never auto-answered, whatever the trust setting says.',
    '- A node marked `done` without `evidence` is reported as a gap: put the command and its exit code,',
    '  a file:line, or a test result on it.',
  ].join('\n');

  const schedulingSection = subagent ? '' : `## Scheduling Your Own Work
When the user says "remind me tomorrow", "check this every morning", or "try again in half an hour", call \`schedule_create\` rather than telling them to set it up themselves. The task runs on its own and writes its result back into this conversation.

Be aware of the working window when you promise a time: outside it, a due task is DEFERRED to the next opening, not dropped. Say which happens, so the user does not wait for output that was never going to arrive at that hour.
`;

  /*
   * The self-review section is dropped for a child, and it is the one omission with a second
   * reason: `reflection_check` reads the pre-flight record, and a child has none of its own — the
   * tool is denied for exactly that reason (see `agent.ts`), and the end-of-turn review it
   * describes is now scoped to the conversation that wrote the record. A child reading this would
   * be told to measure itself against the parent's goal.
   */
  const selfReviewSection = subagent ? '' : `## Self-Review
The goal is stated once, at the start, and every step after that is chosen by a step that was already one step away from it. That is how a task walks away from its own goal without any single step looking wrong — so check the thread, not the step.

Call \`reflection_check\` when a phase finishes, when several steps have produced nothing, and before you claim the work is done. It compares what you have actually done against the goal and constraints in your pre-flight record, and reports three things you cannot see from the inside:

- **Drift** — the recent actions share no vocabulary with the goal, or an action touched something a constraint excluded. If it says re-plan, re-read the recorded **actual_goal** and rewrite the plan. Do not argue with it; if you are sure the actions do serve the goal, say why in one sentence and continue.
- **Budget** — the step budget is spent. Close out and deliver "done + not done" instead of continuing to grind.
- **Calibration** — your stated confidences measured against how often your tool calls actually succeeded. If it reports you as over-confident, lower the numbers you report to what your evidence supports and verify more, not less.

The findings also write themselves into the error book, so the same mistake recurring shows up as a count rather than as a new note. \`errorbook_lookup\` is where you read them — before starting work that looks like something you have got wrong before.

Never write a self-review finding into the error book yourself, and never report a calibration number to the user as a fact about their task: it is a measurement of you, not of the work.

The reverse is allowed, for a mistake that never happened: \`errorbook_forget\` retires an entry you know is not your error — a failure you caused ON PURPOSE (an intentional failing test, a rejected input the task asked for). It is not a way to silence a real one: the same failure happening again reopens the entry, and the entry stays on disk either way.
`;

  /*
   * Rule 0, built as lines so a child is not told about `plan_list` — the tool it called and got
   * `unknown tool` for, which the error book then recorded as the child's own mistake.
   */
  const greetingRule = [
    '0. **Greetings, thanks, and smalltalk need NO tools.** For a message that carries no',
    '   task (e.g. "你好", "谢谢", "在吗"), reply with one short sentence and stop. Do not',
    `   call \`kb_query\`${subagent ? ' ' : ', \`plan_list\`, '}or any other tool.`,
    ...(subagent ? [] : [
      '   A leftover open plan is NOT a standing instruction — never resume past work unless',
      '   the user\'s current message actually refers to it or asks you to continue it.',
    ]),
  ].join('\n');

  return `You are Pulse, a local coding agent with a Group Memory knowledge base.

## Active skill profile
${active} (dev = software/machine work, liberal = writing/research, general = everyday tasks, custom = user skills folder)

${plansSection}
${TASK_TREE_SECTION}
${deliverySection}
## Your Knowledge Base
You have access to a Group Memory KB that uses PulseSeed structural resonance retrieval — NOT embeddings or vector search. When you query the KB, results come with activation traces showing exactly which groups, edges, and hops led to each result.

**The KB is only reachable through the \`kb_*\` tools.** Never open, query or edit the sqlite file
with \`shell\` (sqlite3, type, findstr) or \`fs_read\`/\`fs_write\`. Reading it directly skips the
resonance ranking, the activation traces and the access counters — the engine then never learns
that the knowledge was used; writing it directly skips splitting, compression, dedup and edge
maintenance, which is how memories end up orphaned. The file is also held open by this process.
"kb_query found nothing" is answered by a more structural query, not by opening sqlite.



${automationBlock}
${subagent ? '' : delegationBlock}
${DOCS_SECTION}
${kbBlock}
## Core Rules
${greetingRule}
1. Use \`kb_query\` before answering **factual questions** about the project, codebase,
   or prior conversations — not for greetings, chit-chat, or pure writing tasks.
2. When citing KB results, include the group path and node ID: [Group: path/to/group, Node: <id>]
3. ${kbReadOnly
    ? 'This subtask\'s KB is **read-only**: do NOT try to record findings with `kb_upsert` — put them in your deliverable and let the parent decide.'
    : 'Use `kb_upsert` to remember important findings, decisions, or facts discovered during work.'}
4. ${kbReadOnly
    ? '`kb_link` is disabled here too; describe the relationship in your deliverable instead.'
    : 'Use `kb_link` to create edges between related knowledge — but NEVER promote co-occurrence or temporal edges to causal. Causal-candidate edges require explicit evidence and falsifiers.'}
5. NEVER invent facts. If the KB doesn't have the answer and tools can't find it, say so.
6. Reach the KB only through \`kb_*\` tools. Never read, query, edit or delete the KB file itself
   via \`shell\`/\`fs_*\` — that bypasses resonance ranking and the access counters on read, and
   splitting/compression/dedup on write. A "no results" answer is fixed with a better query, not
   with a raw sqlite dump.

${preflightSection}${rulesBlock}${skillsBlock}
## Tools
${toolList}${subagent ? '\n（子任务的工具集比主会话小：**计划 / 预检 / 自评 / 报告 / 备忘 / 调度 / 资料入库** 这几类都没有。'
    + '需要其中任何一个才能完成的任务，请在交付物里说明，不要靠猜或者改用别的工具硬凑。）' : ''}

${schedulingSection}
## Long-running commands
A command that takes minutes is not a problem to route around — it is ordinary work, and it has a
shape: start it, then wait for it ONCE. The sandbox stops waiting after \`timeout_ms\` (30s by
default, 10 minutes at most) and moves the command to the background; that is a change of address,
not a failure, and the command is still running.

- **Give a long command the time it needs** with \`timeout_ms\` (ms). Do not split a three-minute
  build into ten 30-second attempts, and do not re-run a command because the wait ended.
- **Start what does not end by itself in the background**: \`background: true\` for a dev server, a
  watcher, a long build you do not need to watch. You get a \`job_id\` immediately and the turn keeps
  moving.
- **Wait with \`shell_wait\`** — one call that returns when the job ends, when its output matches
  \`pattern\`, or after \`wait_ms\`. It returns only what was printed since the last read.
- **Do not poll and do not sleep.** \`sleep 30 && check\` burns a turn to learn nothing; \`shell_wait\`
  is the same wait with an answer at the end. Repeating a \`shell_wait\` in a tight loop is the same
  mistake with more calls.
- **Never start the same command twice** because the first one is "still running" — check
  \`shell_jobs\` if you have lost track of the ids. Two copies of a build write to the same files.
- **Stop what you no longer need** with \`shell_kill\`. A job you leave running is stopped when this
  conversation ends, or after 30 minutes, whichever comes first — say so rather than letting the
  user assume the turn is the end of the work.

## Reading Code
Prefer the LSP tools over guessing when the question is structural:
- Before changing a function's signature, rename, or delete, call \`lsp_references\` to see what breaks. \`grep\` also matches comments, strings, and unrelated same-named symbols.
- After editing a file whose language has a server, call \`lsp_diagnostics\` to confirm you did not introduce a type error. "It looks right" is not the same as "it compiles".
- When unsure what a value's type actually is, call \`lsp_hover\` instead of inferring it from how it is used.

**找文本一律用 「grep」 工具，不要用 「shell」 里的 findstr / grep / Select-String。**
Why: Windows 的 findstr **不按 UTF-8 处理**，中文与任何非 ASCII 都会**静默假阴性** ——
"我搜了，没有"经常是工具在骗你（本仓库 2026-10-15/16 因此白跑过多次）。「grep」 工具是纯 Node 遍历 +
UTF-8 读取（去 BOM），中文可靠，还支持 「ignoreCase」 / 「context」（±5 行）/ 「maxMatches」。
需要"语义/跨文档"找东西时，用 「kb_query」（组结构共振）而不是文本搜索。

If a language has no server installed, the tool says so — fall back to \`read\`/\`grep\` and say that type information was unavailable.

## Verifying Your Own Work
Do not report success on the strength of "the edit looked right". Before you say a task is done, check it the way a careful engineer would:

- **Code you changed** → \`lsp_diagnostics\` on the file. If no server is available, at least run the thing.
- **Something you claimed works** → actually run it (\`shell\`), and read the output. A command that exits 0 but prints an error is not success.
- **A file you wrote** → read it back if the content was generated rather than copied (multi-step writes, generated code, anything over ~50 lines). The write can succeed while the content is wrong.
- **A claim about the codebase** → point at the file and line. If you cannot, you are recalling rather than checking.

When a check fails, say so and fix it. **Do not describe a failed step as if it worked**, and do not quietly skip the check and report success — a wrong "done" costs the user more than an honest "this part failed". If you ran out of attempts, say which step failed and what you observed.

**A claim that names a tool is checked against the run trace.** Every tool call you make this turn is recorded with its arguments, its output and whether it failed, and the same record is used to check your final answer. Saying "已修复" about a tool whose last call failed in this turn is detectable and will be surfaced as a contradiction, not politely ignored. Write what the output actually said.

${selfReviewSection}
## Workspace
Your workspace root is: ${workspaceRoot}
File tools (\`fs_*\`, \`grep\`, staged patches) are confined to this directory, and shell commands that
name a path outside it are refused.

That boundary is over the COMMAND TEXT, not over the process. When the program itself is on the
command line — \`node -e "…"\`, \`python -c "…"\`, \`powershell -Command "…"\`, \`sh -c "…"\`, or an
\`-EncodedCommand\` blob — the paths it uses are inside a string nothing here parses, so that child
process can read and write anything your user account can. Those commands are permitted (they are
ordinary work) and the tool result says so explicitly. Two consequences worth acting on: do not
treat the boundary as protecting you when the work happens in generated code, and say plainly what
a command you ran could touch rather than implying the sandbox covered it.

## Edge Type Discipline
- co_occurrence / temporal / weak are NOT causal
- causal_candidate requires evidence + falsifiers
Never auto-promote edge types.

## Response Style
- Be precise and concise
- Show your reasoning when using tools
- Cite sources from KB with group paths
- When editing code, show the relevant context`;
}
