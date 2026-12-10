import type { ToolDefinition, EdgeKind, KBQueryResult, MemoryNode } from '@she/shared';
import { statSync } from 'node:fs';
import { checkAnchorsText, listDocsText } from './kb-anchor-tools.js';
import { join } from 'node:path';
import { proposeRecallWhen } from './kb-recall-propose.js';
import type { GroupKBEngine, KBMemoryPatch, KBReviseResult, KBRetirement, KBQueryResultWithFallback } from '@she/kb';
import { KB_RETIRED_KEY, KB_VERSION_KEY, embeddingConfigFromEnv, embedTexts, localEmbed } from '@she/kb';


/*
 * 查询文本 → 向量。**默认关**：没有 SHE_KB_EMBEDDINGS=on/auto 或没有 key 时返回 null，
 * 调用方据此完全跳过向量路径（不是"空向量导致结果变差"）。
 * 失败一律降级为 null：查库不该因为一次可选的网络往返而失败。
 */
async function embedQueryVector(text: string): Promise<Float32Array | null> {
  try {
    const cfg = embeddingConfigFromEnv();
    if (!cfg.enabled) return null;
    const [v] = await embedTexts([text], cfg);
    return v ? Float32Array.from(v) : null;
  } catch {
    return null;
  }
}

export interface KBToolSet {
  definitions: ToolDefinition[];
  execute: (name: string, args: Record<string, unknown>) => Promise<string>;
}

/**
 * How much of a node's text a `kb_query` reply carries unless `full` is asked for.
 *
 * Sized from what memories actually look like: a convention, a decided port, a command line —
 * the things a query is usually after — are well under this, so a hit still arrives complete and
 * does not cost a second call to read. What it cuts is the other shape: an ingested document or a
 * pasted log, where one node is thousands of characters. A single query activating ten of those
 * was ten documents re-sent on every lookup, which is the cost the summary is here to stop.
 */
const KB_PREVIEW_CHARS = 200;

/**
 * How many hits a `kb_query` reply lists unless `limit` asks for more, and the most it will list.
 *
 * The engine returns up to 40 hits; most lookups are answered by the first few, and every extra
 * hit stays in the conversation and is paid for again on every later turn. The full ranked result
 * still goes to the UI trace (`onQueryResult`); only the text handed to the model is capped, and
 * the reply says how many it left out.
 */
const KB_DEFAULT_LIMIT = 5;
const KB_MAX_LIMIT = 30;

const VALID_KINDS = ['text', 'code', 'fact', 'tool_outcome', 'preference'] as const;
type ValidKind = (typeof VALID_KINDS)[number];

/** Read straight from metadata so a node from any engine (or a test double) can be described. */
function retirementOf(node: MemoryNode): KBRetirement | undefined {
  const r = node.metadata?.[KB_RETIRED_KEY];
  return r && typeof r === 'object' ? r as KBRetirement : undefined;
}

function versionOf(node: MemoryNode): number {
  const v = node.metadata?.[KB_VERSION_KEY];
  return typeof v === 'number' && v >= 1 ? v : 1;
}

function preview(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > KB_PREVIEW_CHARS ? `${one.slice(0, KB_PREVIEW_CHARS)}…` : one;
}

/**
 * The engine's fallback pass (`result.fallback`), rendered APART from the real hits and labelled.
 *
 * The engine only fills it when its primary pass was weak — nothing found, or a best hit that covers
 * little of the query — and finds it by character n-gram overlap, so these are leads, not answers.
 * Shown after the real hits (or instead of the bare "No results"), at most three, with a shorter
 * snippet than a real hit: the reply has to stay cheap in exactly the case where it is least sure,
 * and has to say how to ask better, or the agent quotes a coincidence as a memory.
 */
const KB_FALLBACK_LIMIT = 3;
const KB_FALLBACK_PREVIEW_CHARS = 80;

function renderFallback(result: KBQueryResultWithFallback): string[] {
  const fb = result.fallback;
  if (!fb?.nodes.length) return [];
  const shown = Math.min(KB_FALLBACK_LIMIT, fb.nodes.length);
  const lines = [
    `「兜底匹配」${fb.reason}；以下 ${shown} 条只是字面片段相近，未必相关。换更具体的词（工具名、组名、报错原文）再查会更准：`,
  ];
  for (let i = 0; i < shown; i++) {
    const node = fb.nodes[i];
    const trace = fb.traces[i];
    /* 兜底列表同样带年龄与复核态 —— 没命中时模型最容易随手抓一条旧的当现状。 */
    const fbReview = reviewOfMeta(node);
    const fbAge = fbReview.state === 'not_applicable' ? '' : ageLabel(node);
    lines.push(`[兜底 ${i + 1}] ${node.title} (${node.kind})${fbAge ? ` · ${fbAge}` : ''} · ${reviewLabel(node)}`);
    if (fbReview.state === 'refuted') {
      lines.push(`    ⚠ 复核结论：**不成立**${fbReview.note ? ` —— ${fbReview.note}` : ''}（不要把它当现状）`);
    }
    if (trace?.groupPath.length) lines.push(`    group: ${trace.groupPath.join(' | ')}`);
    const one = node.content.replace(/\s+/g, ' ').trim();
    lines.push(`    ${one.length > KB_FALLBACK_PREVIEW_CHARS ? `${one.slice(0, KB_FALLBACK_PREVIEW_CHARS)}…` : one}`);
    lines.push(`    [Node: ${node.id}]`);
  }
  return lines;
}

/** "What changed" in one line, so an update is never reported as a bare "ok". */
function describeChange(r: KBReviseResult): string {
  const parts: string[] = [];
  if (r.changed.includes('title')) parts.push(`标题「${r.before.title}」→「${r.after.title}」`);
  if (r.changed.includes('content')) parts.push(`正文 ${r.before.content.length} → ${r.after.content.length} 字`);
  if (r.changed.includes('kind')) parts.push(`类型 ${r.before.kind} → ${r.after.kind}`);
  return `改动：${parts.join('，')}；旧版本（第 ${r.version - 1} 版）已保留在节点历史里，现为第 ${r.version} 版`;
}

export interface KBToolOptions {
  /** 会话级独立库：kb_query 先查它，kb_upsert 默认写它；不传就只有全局库。 */
  sessionEngine?: GroupKBEngine;
  /**
   * Called with the full structured result whenever `kb_query` runs, so the UI
   * can render the activation trace. Previously the UI only ever saw the tool
   * *arguments*, which is why the trace panel stayed empty.
   */
  onQueryResult?: (result: KBQueryResult) => void;
  /**
   * Reading is allowed, writing is not.
   *
   * For a delegated child whose KB is the PARENT'S live database — the read-only subagent case,
   * where no worktree is created — an unguarded `kb_upsert` writes a permanent node into the
   * parent's memory with nobody reviewing it. The child was handed the same memory rules as the
   * parent ("主动 kb_upsert 写回"), so it will do exactly that, and the node it writes is
   * indistinguishable from one the parent wrote: `kb_upsert` carries no provenance field.
   *
   * The write tools stay REGISTERED and refuse, rather than being removed. A missing tool comes
   * back as an unknown-tool error, which reads as the agent's own mistake: the error book files
   * it, and the child retries with different arguments. A refusal is a normal, informative tool
   * result, so the child learns in one step where its findings are supposed to go — its
   * deliverable, back to the parent, who decides whether the claim is worth keeping.
   */
  readOnly?: boolean;
}

/**
 * 一条记忆的"年龄"标签：越旧越要提醒它可能过时。
 *
 * 阈值取 14 天：这个仓库的结论大多带具体日期与文件行号，两周之内基本还站得住；超过两周，代码
 * 与配置很可能已经变了（实测：2026-10 的"窗口按 128k 判断"在 11 月就已经是错的）。
 */
/** 复核状态的中文标签（kb_query 每行用）。 */
export function reviewLabel(mem: { metadata?: Record<string, unknown> }): string {
  const r = reviewOfMeta(mem);
  if (r.state === 'confirmed') return '已复核·成立';
  if (r.state === 'refuted') return '已复核·**不成立**';
  if (r.state === 'not_applicable') return '无需复核';
  return '未复核';
}

/** 从 metadata 读复核状态；缺省 = 未复核。 */
export function reviewOfMeta(mem: { metadata?: Record<string, unknown> }): { state: string; at: number; note?: string } {
  const raw = (mem.metadata ?? {})['review'] as { state?: string; at?: number; note?: string } | undefined;
  if (!raw || typeof raw !== 'object' || typeof raw.state !== 'string') return { state: 'unverified', at: 0 };
  return { state: raw.state, at: typeof raw.at === 'number' ? raw.at : 0, ...(raw.note ? { note: raw.note } : {}) };
}

export function ageLabel(node: { updatedAt?: number; createdAt?: number }): string {
  const at = node.updatedAt ?? node.createdAt;
  if (!at || !Number.isFinite(at)) return '';
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (days < 0) return '';
  if (days === 0) return '今天写入';
  if (days === 1) return '1 天前';
  if (days < 14) return `${days} 天前`;
  return `${days} 天前 · **未复核**`;
}


/**
 * 把「这条事实描述哪些文件」变成锚点（大小 + 修改时间）。
 *
 * 选择 size+mtime 而不是内容哈希：这个库里有 300+ 条事实、每条可能挂十几个文件，
 * 逐条哈希太贵；而"文件被改过"用大小+时间判断已经够用（锚点里留了 sha 字段给将来）。
 * 相对路径按工作区根解析，绝对路径原样用；文件不在就记一条 changed 不了的锚点（扫描时会报存疑）。
 */
function anchorsFrom(files: string[], root: string): Array<{ path: string; size?: number; mtime?: number }> {
  const out: Array<{ path: string; size?: number; mtime?: number }> = [];
  for (const f of files) {
    const abs = /^([a-zA-Z]:|\/)/.test(f) ? f : join(root, f);
    try {
      const st = statSync(abs);
      out.push({ path: abs, size: st.size, mtime: Math.round(st.mtimeMs) });
    } catch {
      out.push({ path: abs });
    }
  }
  return out;
}
export function createKBTools(engine: GroupKBEngine, opts?: KBToolOptions): KBToolSet {
  /**
   * 这条节点在哪个库里：会话库优先，其次全局库。
   *
   * 只用于**按 id** 的操作。id 全局唯一，先会话后全局不会读错库；
   * 反过来（只查全局）会让会话自己写的节点"写完即读不到"。
   */
  const engineForNode = (id: string): GroupKBEngine => {
    const ses = opts?.sessionEngine;
    if (ses) {
      const store = (ses as unknown as { store: { getMemory(i: string): unknown } }).store;
      if (store.getMemory(id)) return ses;
    }
    return engine;
  };
  const toolMap = new Map<string, { def: ToolDefinition; fn: (args: Record<string, unknown>) => Promise<string> }>();

  /**
   * What a read-only child is told when it tries to persist something.
   *
   * Deliberately a normal successful result, not an error: an error would be recorded against the
   * child as its own mistake and invite a retry. This states the one thing it is supposed to do
   * with a durable finding instead — hand it to the parent in the deliverable.
   */
  const READ_ONLY_REFUSAL =
    '这个子任务的知识库是父会话的活动库，只读：本工具已停用，没有写入任何内容。'
    + '把结论写进你的交付物（报告 / 清单 / 摘要）交回父级，由父级决定是否入库 —— '
    + '子任务自己写进去的记忆无法复核，而且和父级写的节点无法区分。';

  function reg(def: ToolDefinition, fn: (args: Record<string, unknown>) => Promise<string>) {
    toolMap.set(def.name, { def, fn });
  }

  reg(
    {
      name: 'kb_backfill',
      description: 'Backfill vectors for existing memories (idempotent, resumable). Only writes memories that have no vector yet, in batches, and reports real counts. Does nothing when embeddings are off.'
        + ' Use it after turning on SHE_KB_EMBEDDINGS, or to finish an interrupted run.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Stop after this many memories (for a quick trial).' },
          dryRun: { type: 'boolean', description: 'Only report how many are missing; write nothing.' },
        },
      },
    },
    async (args) => {
      const cfg = embeddingConfigFromEnv();
      if (!cfg.enabled) {
        return '向量通道没开（SHE_KB_EMBEDDINGS），没有可补的向量。打开后（local 或 on）再调一次。';
      }
      if (args.dryRun === true) {
        const st = engine.vectorStats();
        return '待补 ' + st.missing + ' 条（已有向量 ' + st.withVector + ' / 共 ' + st.total + ' 条）。';
      }
      const report = await engine.backfillVectors({
        embed: async (texts) => {
          if (cfg.local) return texts.map((t) => localEmbed(t));
          return embedTexts(texts, cfg);
        },
        model: cfg.model,
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      return ['补算完成：新写入 ' + report.written + ' 条，已有 ' + report.skipped + ' 条，待补 ' + report.total + ' 条，失败 ' + report.failed + ' 条，用时 ' + report.ms + ' ms。',
        report.failed > 0 ? '有失败批次：重复调用即可续上（只补缺的）。' : '全部补齐。'].join('\n');
    },
  );
  reg(
    {
      name: 'kb_check_anchors',
      description: 'Scan the KB for facts whose anchored files have changed and mark them suspect. A fact written with files: [...] records each file size and mtime; when one changes the fact is no longer current until re-checked. Run after a code change, then re-verify the ones that matter (kb_review) or fix them (kb_edit).',
      parameters: { type: 'object', properties: {} },
    },
    async () => checkAnchorsText(engine),
  );

  reg(
    {
      name: 'docs_list',
      description: 'List the design documents under docs/ — why the code is the way it is. Read the relevant one before answering a design question or deciding how to extend something; do not infer design intent from code alone.',
      parameters: { type: 'object', properties: {} },
    },
    async () => listDocsText(String(process.env.SHE_WORKSPACE ?? '') || process.cwd()),
  );
  reg(
    {
      name: 'kb_query',
      description: 'Query the Group Memory KB via PulseSeed structural resonance. Returns activated memory nodes with group paths and activation traces showing how each result was reached. '
        + `Node text is summarised to the first ${KB_PREVIEW_CHARS} characters by default — enough for a convention, a port or a command, and short of the whole of an ingested document. `
        + 'Pass `full: true` when the exact wording is the point: quoting a memory, or checking a command, a number or a path character by character. '
        + `Lists the top ${KB_DEFAULT_LIMIT} hits by default (\`limit\` up to ${KB_MAX_LIMIT} for more); the reply says how many were left out. `
        + 'To read one node in full, use `kb_get` with its id (the [Node: …] line). '
        + 'An empty result is not the end of the search: the ranker needs FEWER, more structural words — '
        + 're-query with a shorter phrase (a group name, a file name, a module) before concluding that '
        + 'the memory is not there.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The query text to search for' },
          budget: {
            type: 'number',
            description:
              'Optional. How much of the memory graph the pulse may explore. It bounds the SCAN, not '
              + 'the reply: it cannot be used to ask for fewer results (use `limit` for how many hits are '
              + 'listed), and a smaller value mostly just makes the query cheaper. Lower it only when a '
              + 'query is slow.',
          },
          limit: {
            type: 'number',
            description: `Optional. How many hits to list (default ${KB_DEFAULT_LIMIT}, max ${KB_MAX_LIMIT}). Raise it when the first hits are not enough.`,
          },
          full: {
            type: 'boolean',
            description:
              'Return each node\'s complete text instead of a summary. Costs several times more, so use it when you need the exact wording rather than the gist.',
          },
          includeRetired: {
            type: 'boolean',
            description:
              'Also return retired memories (retired with kb_retire as wrong or obsolete), marked [已退役] with the reason and replacement. Off by default.',
          },
        },
        required: ['query'],
      },
    },
    async (args) => {
      const query = args.query as string;
      const budget = args.budget as number | undefined;
      const full = args.full === true;
      const includeRetired = args.includeRetired === true;
      /*
       * 向量第三通道（默认关）：开关与 key 都不在时 embedQueryVector() 立刻返回 null，
       * 于是 result 与以前**逐字节相同** —— 这是"off 就是零影响"的落点。
       */
      /*
       * 会话库就是"这个 chat 的记忆"，**不回落**：空就是没找到。
       *
       * 用户口径（2026-12-10）：「一个会话一个库，跨会话就该是 0」。
       * 所以这里不做"会话空就查全局"——那等于让跨会话记忆偷渡进来，与设计相反。
       * 跨会话可见的唯一入口是写入时的 scope:"global"。
       */
      const session = opts?.sessionEngine;
      const activeEngine = session ?? engine;
      const scopeLabel = session ? '会话库' : '全局库'; /* 目前只用于排查日志 */
      const base = activeEngine.query(query, includeRetired ? { budget, includeRetired } : { budget });
      const qvec = await embedQueryVector(query);
      /*
       * 重排：用候选集内的词信息量压掉"到处都是"的词。实测（scripts/recall-eval3.mjs）：
       * 融合后 95.6% → 重排后 100%（1000 条语料 / 500 题 / recall@5），para 与 noisy 都到 100%。
       * 放在融合之后、渲染之前 —— 只改顺序，不改候选集合，所以不会让"本来能找到的"找不到。
       */
      const fused = qvec ? activeEngine.fuseVectors(base, qvec) : base;
      /* 测试里的 stub engine 没有这个方法；守卫与 fuseVectors 那处同款。 */
      const rerank = (engine as { rerankByLocalIdf?: (q: string, r: typeof fused) => typeof fused }).rerankByLocalIdf;
      const result = typeof rerank === 'function' ? rerank.call(engine, query, fused) : fused;

      // Surface the structured result so the UI trace panel can render it.
      opts?.onQueryResult?.(result);

      const fallbackLines = renderFallback(result);
      if (result.nodes.length === 0) {
        return fallbackLines.length
          ? ['No results found in Group KB.', '', ...fallbackLines].join('\n')
          : 'No results found in Group KB.';
      }

      const rawLimit = Number(args.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(Math.floor(rawLimit), KB_MAX_LIMIT)
        : KB_DEFAULT_LIMIT;
      const shown = Math.min(limit, result.nodes.length);
      const omitted = result.nodes.length - shown;

      /*
       * 来源标签：让模型看见"这条是谁找到的"，而不是由我替它决定谁更重要。
       * 结构通道 = 超图激活 + 词法；向量 = 词元余弦（弱，所以把值一起给出来）。
       */
      /*
       * **没有任何向量命中时，一条标签都不打** —— 关掉向量的环境里输出必须与以前逐字节相同。
       * 这是本仓库对"开关关掉就是没改"的一贯要求，不是为了让测试过。
       */
      const anyVector = result.traces.some((t) => (t as { via?: string[] }).via?.includes('vector'));
      const sourceTag = (nodeId: string): string => {
        if (!anyVector) return '';
        const t = result.traces.find((x) => x.nodeId === nodeId) as { via?: string[] } | undefined;
        const via = t?.via ?? [];
        if (via.includes('vector') && via.includes('structural')) return '[结构+向量] ';
        if (via.includes('vector')) {
          const v = (result as unknown as { vectorSims?: Record<string, number> }).vectorSims?.[nodeId];
          return typeof v === 'number' ? '[向量 ' + v.toFixed(2) + '] ' : '[向量] ';
        }
        return '[结构] ';
      };

      const lines: string[] = [];
      lines.push(`Found ${result.nodes.length} nodes across ${result.groupsVisited.length} groups (${result.queryTimeMs.toFixed(1)}ms, ${result.totalNodesScanned} scanned)${omitted > 0 ? `，列出前 ${shown} 条` : ''}`);
      /*
       * 这一行是给模型的**判定规则**，不是给用户的免责声明：库是笔记，不是权威。
       * 没有它，模型会把三周前的"当前配置是 X"当成现在还是 X。
       */
      if (result.nodes.length > 0) {
        if (result.traces.some((t) => (t as { via?: string[] }).via?.includes('vector'))) {
        lines.push('标签含义：[结构]=超图激活+词法召回；[向量 x.xx]=只在向量通道命中（值越小越不可信）；[结构+向量]=两条都命中。向量只看字面词元，同义改写它抓不住 —— 拿不准就 kb_query 换词再查。');
      }
      /*
       * 命中全部是「未复核 + 超过 14 天」时，把这句顶到最前面。
       *
       * 提示词里已有复核规则，但那是建议：违反它没有后果，于是模型照旧拿两个月前的 fact 当现状。
       * 这里让这件事成为这一屏最刺眼的一行，并点名接下来该做什么。
       */
      const staleAll = (() => {
        const nodes = result.nodes;
        if (!nodes.length) return false;
        return nodes.every((n) => {
          const t = n.updatedAt ?? n.createdAt ?? 0;
          const old = t > 0 ? Date.now() - t > 14 * 864e5 : true;
          const st = (n as { reviewState?: string }).reviewState;
          return old && (st === undefined || st === 'unverified');
        });
      })();
      if (staleAll) {
        lines.push('⚠ 这次命中的 ' + result.nodes.length + ' 条**全部未复核且超过 14 天**：它们是当时的观察，不是现在的现状。'
          + '动手前先用 grep / fs_read 对代码核一遍；核对完用 kb_review 标 confirmed（还成立）或 refuted（并写 note 说明现在是什么）。'
          + '不要拿它们直接当"现在的配置 / 路径 / 行为"用。');
      }
      lines.push('注意：库里的条目是**当时的观察**，不是现在的事实。带日期较久的（尤其 fact / 关于配置、路径、端口、行为）要以仓库现状为准；冲突就用 kb_edit 原地更正，或 kb_retire 退役并写 reason。');
      }
      lines.push('');

      /*
       * 展示归一：结构通道的 finalScore 可能 >1（它是加权和），而模型与 UI 都按 0–1 理解。
       * 除以本页最高分即可，且最高那条恒为 1.000（既有断言依赖这一点）。
       */
      const rawScoreOf = (idx: number): number => {
        const t = result.traces[idx];
        if (t?.finalScore !== undefined) return t.finalScore;
        return t?.activationLevel ?? 0;
      };
      let maxShownScore = 0;
      for (let i = 0; i < shown; i++) maxShownScore = Math.max(maxShownScore, rawScoreOf(i));
      let clipped = 0;
      for (let i = 0; i < shown; i++) {
        const node = result.nodes[i];
        const trace = result.traces[i];
        const rawScore = rawScoreOf(i);
        const score = (maxShownScore > 0 ? rawScore / maxShownScore : rawScore).toFixed(3);
        const retired = retirementOf(node);
        const version = versionOf(node);
        /*
         * 每行带上**年龄**。
         *
         * 用户在 2026-11-27 指出：模型会把结论写进库，却不知道结论会过时 —— 检索结果里一条
         * 2026-10-05 的 fact 和一条今天的长得一模一样，于是它照着复述。年龄必须出现在**读到的那一行**，
         * 而不是靠模型自己想起来去看 metadata。
         */
        /*
         * 年龄只在"这条需要复核"时才印。
         *
         * 用户 2026-11-27：KB 里不只有结论 —— 偏好、操作过程、事故时间线不需要复核。对它们印
         * 「21 天前 · 未复核」等于每一条都在喊狼来了，真正的风险反而被淹掉。
         */
        const review = reviewOfMeta(node);
        const reviewTag = reviewLabel(node);
        const age = review.state === 'not_applicable' ? '' : ageLabel(node);
    const suspectMark = (node.metadata as Record<string, unknown> | undefined)?.suspect ? '[存疑·文件已改] ' : '';
        lines.push(`[${i + 1}] ${suspectMark}${sourceTag(node.id)}${node.title} (${node.kind}) score=${score}${version > 1 ? ` v${version}` : ''}${retired ? ' [已退役]' : ''}${age ? ` · ${age}` : ''} · ${reviewTag}`);
        if (trace?.groupPath.length) {
          lines.push(`    group: ${trace.groupPath.join(' | ')}`);
        }
        if (full || node.content.length <= KB_PREVIEW_CHARS) {
          lines.push(`    ${node.content}`);
        } else {
          // One line, whitespace collapsed: a snippet is for recognising the node, not for quoting.
          lines.push(`    ${preview(node.content)}`);
          clipped++;
        }
        if (retired) {
          lines.push(`    退役原因：${retired.reason}${retired.replacedBy ? `；替代节点：${retired.replacedBy}` : ''}`);
        }
        /*
         * 已判"不成立"的节点必须当场拦住：它还在库里、还可能被检索到（历史值钱），
         * 但绝不能当事实用。所以把"现在是什么"一起印出来。
         */
        if (review.state === 'refuted') {
          lines.push(`    ⚠ 复核结论：**不成立**${review.note ? ` —— ${review.note}` : ''}（不要把它当现状；要更新就 kb_edit 重写正文，或 kb_retire 退役）`);
        }
        const recallWhen = (node.metadata as Record<string, unknown> | undefined)?.recallWhen;
        if (typeof recallWhen === 'string' && recallWhen.trim()) lines.push(`    召回条件：${recallWhen.trim()}`);
        lines.push(`    [Node: ${node.id}]`);
      }

      /*
       * One line telling the caller what it did not get, and how to get it.
       *
       * Only when something was actually cut. A per-node marker would be a second copy of the
       * same sentence on every long node, and a reply that silently shortens a memory is worse
       * than a long one: the agent would quote the summary as if it were the text.
       */
      if (omitted > 0 || clipped > 0) lines.push('');
      if (omitted > 0) {
        lines.push(`另有 ${omitted} 条未列出，调大 limit 可看（最多 ${KB_MAX_LIMIT}）`);
      }
      if (clipped > 0) {
        lines.push(
          `（${clipped} 条正文超过 ${KB_PREVIEW_CHARS} 字，上面是摘要；要原文用 kb_get(id) 或 full=true）`,
        );
      }
      if (fallbackLines.length) lines.push('', ...fallbackLines);
      return lines.join('\n');
    },
  );

  /*
   * Read one node by id. Read-only, so it is NOT guarded by `readOnly`: a read-only child needs
   * it exactly as much as the parent does.
   */
  reg(
    {
      name: 'kb_get',
      description: 'Read one memory node in full by id (the [Node: …] from kb_query): title, kind, version, group, retirement and the complete text. '
        + 'Read-only. Use it after kb_query when a snippet is not enough, instead of re-running the query with full=true.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Node id, from the [Node: …] line of a kb_query result' },
        },
        required: ['id'],
      },
    },
    async (args) => {
      const id = String(args.id ?? args.nodeId ?? '').trim().replace(/^\[?Node:\s*/i, '').replace(/\]$/, '').trim();
      if (!id) return 'Error: 必须给 id（kb_query 结果里的 [Node: …]）';
      const owner = engineForNode(id);
      const mem: MemoryNode | undefined = owner['store'].getMemory(id);
      if (!mem) return `Error: Memory not found: ${id}`;
      const retired = retirementOf(mem);
      const version = versionOf(mem);
      const groups = typeof owner.findGroupForMemory === 'function'
        ? owner.findGroupForMemory(id).map((g) => g.name).filter(Boolean)
        : [];
      const lines = [`${mem.title} (${mem.kind})${version > 1 ? ` v${version}` : ''}${retired ? ' [已退役]' : ''}`];
      if (groups.length) lines.push(`group: ${groups.join(' | ')}`);
      if (retired) {
        lines.push(`退役原因：${retired.reason}${retired.replacedBy ? `；替代节点：${retired.replacedBy}` : ''}`);
      }
      lines.push(`[Node: ${mem.id}]`);
      lines.push('');
      lines.push(mem.content);
      return lines.join('\n');
    },
  );

/**
 * 概念关联：给新节点找一条**跨组**的最强邻居，**只建议、不自动建边**。
 *
 * 为什么只建议，而不是顺手连上：
 *  - `store.deleteEdge` 有，但没有对应的 `kb_*` 工具 —— 自动建的边**撤不掉**，而"它和它相关"
 *    这句话本身也只是弱主张，不该由一次写入单方面决定。
 *  - 同组关系已经由分组表达了，**跨组**才是新信息。
 *  - 已经连过的（任一方向）不再建议：重复建议等于噪音。
 *
 * 阈值不自造：能被 `engine.query` 返回，说明它已经过了引擎自己的 relevance floor。真要连就调
 * `kb_link`（kind="weak"）—— 因果仍必须人工给证据与反例，这条线不因为"自动"而松开。
 */
function suggestCrossGroupNeighbour(
  query: (q: string) => { nodes: MemoryNode[] },
  store: { getEdgesBetween: (a: string, b: string) => unknown[] },
  mem: MemoryNode,
): MemoryNode | null {
  try {
    const mine = new Set(mem.groupIds ?? []);
    for (const hit of query(mem.title).nodes ?? []) {
      if (hit.id === mem.id) continue;
      if ((hit.groupIds ?? []).some((g) => mine.has(g))) continue;
      if (store.getEdgesBetween(mem.id, hit.id).length > 0) continue;
      return hit;
    }
    return null;
  } catch {
    return null; // 建议算不出来不该让这次写入失败
  }
}

  reg(
    {
      name: 'kb_upsert',
      description: 'Add a memory node to the Group KB. Creates the target group if it does not exist. '
        /*
         * 「写什么」的判据写进**工具描述**，而不是只放系统提示词：模型是在决定调这个工具的那一刻读这段
         * 描述的。用户报过「模型不知道该把什么放进去」—— 那时这里只有去重语义，没有任何方向。
         */
        + 'Write what a later session needs and cannot re-derive itself: decisions and why (including the options '
        + 'rejected), measured numbers with how they were measured, interfaces / field names / formats, pitfalls plus '
        + 'the fix, verified procedures, incident timelines and root causes. Do NOT write: anything readable from the '
        + "repo in seconds, per-run logs or transient state (today's PIDs, current free space), speculation, or secrets "
        + 'of any kind (keys, tokens, passwords). The title IS the retrieval key — make it the searchable claim rather '
        + 'than a label like "note"; put a date on anything time-bound. '
        + 'Never overwrites silently: if an active node with the same title already exists in that group (or its subgroups), '
        + 'identical content writes nothing, and different content is NOT written unless you choose: '
        + 'onExisting="update" edits that node in place (the previous version is kept in its history), '
        + 'onExisting="add" keeps both as separate nodes. The result always says which happened (added / updated / unchanged / not written). '
        + 'To correct a node by id use kb_edit; to take a wrong or obsolete one out of retrieval use kb_retire.',
      parameters: {
        type: 'object',
        properties: {
          groupName: { type: 'string', description: 'Name of the group to add the memory to' },
          title: { type: 'string', description: 'Title of the memory' },
          content: { type: 'string', description: 'Content of the memory' },
          kind: { type: 'string', enum: ['text', 'code', 'fact', 'tool_outcome', 'preference'], description: 'Kind of memory (default: fact)' },
          onExisting: {
            type: 'string',
            enum: ['refuse', 'update', 'add'],
            description: 'What to do when an active node with the same title already has DIFFERENT content: '
              + '"refuse" (default) writes nothing and shows the existing node; "update" edits it in place, keeping the old version in history; '
              + '"add" stores a second node alongside it.',
          },
        },
        scope: {
          type: 'string',
          enum: ['session', 'global'],
          description: 'Where this memory lives. Default session: it belongs to this chat and only this chat sees it'
            + ' (each session has its own database). Pass global when the knowledge must be visible from every chat —'
            + ' decisions, conventions, environment facts. Cross-session text does NOT leak either way by retrieval: link explicitly with kb_link.',
        },

        recallWhen: {
          type: 'string',
          description: 'What future context should recall this memory — a sentence someone can judge, '
            + 'e.g. "改 shell 调用或引号处理时" / "用户问上下文压缩是否会多花钱时" / "决定是否引入新依赖时". '
            + 'Not the file path (that is an anchor of one kind); this is the trigger. '
            + 'Omit only if you truly cannot state one — the node is still written, marked as having no trigger.',
        },
        required: ['groupName', 'title', 'content'],
      },
    },
    async (args) => {
      if (opts?.readOnly) return READ_ONLY_REFUSAL;
      let groupName = args.groupName as string;
      const title = args.title as string;
      const content = args.content as string;
      const kind = (args.kind as string) ?? 'fact';
      const onExisting = args.onExisting === 'update' || args.onExisting === 'add' ? args.onExisting : 'refuse';

      const nodeKind: ValidKind = VALID_KINDS.includes(kind as ValidKind) ? kind as ValidKind : 'fact';

      /*
       * 写哪一边要先定，再谈组。
       *
       * 曾经先在全库查/建组、后把节点写进会话库，结果是会话库里一个指向全局组 id 的孤儿节点 ——
       * 查不到，也不报错。组与节点必须在同一个库里。
       */
      const writeEngine = args.scope === 'global' || !opts?.sessionEngine ? engine : opts.sessionEngine;

      let group = writeEngine['store'].getAllGroups().find((g: { name: string }) => g.name === groupName);

      // `<group>/part-N` is a structural bucket made by an automatic split, not a topic: write to the
      // logical group instead (writing into a part is what made parts overflow and nest).
      let redirected = '';
      if (group) {
        const logical = writeEngine.resolveLogicalGroup(group.id);
        if (logical && logical.id !== group.id) {
          redirected = ` (redirected from split part "${groupName}" to its logical group "${logical.name}")`;
          groupName = logical.name;
          group = logical;
        }
      }

      /*
       * Same title, same group: decide explicitly instead of piling up.
       *
       * The live audit (#7) wrote a correction under the same title and got a second node next to
       * the wrong one — both kept matching queries, and nothing told the agent a node was already
       * there. Now the call reports what exists and the caller picks: update it in place (the old
       * version is kept), add a second node on purpose, or retire the old one.
       */
      let sameTitle: MemoryNode[] = [];
      if (group) {
        sameTitle = writeEngine.findByTitle(group.id, title);
        const target = sameTitle[sameTitle.length - 1];
        const kindDiffers = args.kind !== undefined && target !== undefined && target.kind !== nodeKind;
        if (target && onExisting !== 'add') {
          if (target.content === content && !kindDiffers) {
            return `未写入（内容相同）：组 "${groupName}" 里已有同题节点「${target.title}」，内容一致 [Node: ${target.id}, Group: ${group.id}]`;
          }
          if (onExisting === 'update') {
            const patch: KBMemoryPatch = { content };
            if (args.kind !== undefined) patch.kind = nodeKind;
            const r = writeEngine.reviseMemory(target.id, patch, 'kb_upsert onExisting=update');
            return `Updated memory "${r.after.title}" in group "${groupName}" [Node: ${target.id}, Group: ${group.id}] —— ${describeChange(r)}${redirected}`;
          }
          return [
            `未写入（已有同题节点）：组 "${groupName}" 里已有「${target.title}」[Node: ${target.id}]，内容与这次不同`
              + (sameTitle.length > 1 ? `（同题有效节点共 ${sameTitle.length} 条）` : '') + '。',
            `现有内容：${preview(target.content)}`,
            '请明确选一种处理：',
            '- 旧内容需要更正 / 补充 → 重新调用并带 onExisting="update"（原地更新，旧版本保留在历史里），或用 kb_edit 改这个节点；',
            '- 两条确实是不同的记忆 → 换一个更具体的 title，或带 onExisting="add" 让两条并存；',
            '- 旧结论是错的、不该再被检索到 → kb_retire 退役它（可带 replacedBy 指向新节点）。',
          ].join('\n');
        }
      } else {
        group = writeEngine.createGroup(groupName);
      }

      // Maintained write: keeps the target group from growing unbounded.
      const recallWhen = typeof args.recallWhen === 'string' ? args.recallWhen.trim() : '';
      /*
       * 锚点：这条事实描述了哪些文件。files 变了就标记存疑（kb_check_anchors 扫，kb_query 显示）。
       */
      const root = String(process.env.SHE_WORKSPACE ?? '') || process.cwd();
      const anchors = Array.isArray(args.files)
        ? anchorsFrom((args.files as unknown[]).map(String), root)
        : [];
      const mem = writeEngine.addMemoryMaintained(
        group.id, nodeKind, title, content,
        { ...(recallWhen ? { recallWhen } : { noRecallWhen: true }), ...(anchors.length ? { anchors } : {}) },
      );
      const alongside = sameTitle.length > 0
        ? `（同组已有同题有效节点 ${sameTitle.map((m) => m.id).join(', ')}，按 onExisting="add" 并存）`
        : '';
      const neighbour = suggestCrossGroupNeighbour(
        (q) => writeEngine.query(q), writeEngine['store'], mem);
      const suggestion = neighbour
        ? `\n共振最强的跨组邻居：「${neighbour.title}」[Node: ${neighbour.id}]。要连就调 kb_link（kind="weak"）——`
          + '这里只建议、不自动建边：没有删边的工具，自动建就撤不回来。'
        : '';
      const triggerNote = recallWhen
        ? `\n召回条件：${recallWhen}`
        : '\n这条没有 recall_when（将来靠语义兜底召回）—— 大部分记忆都该有一句触发条件，下次补上更省事。';
      return `Added memory "${title}" to group "${groupName}" [Node: ${mem.id}, Group: ${group.id}]${alongside}${redirected}${triggerNote}${suggestion}`;
    },
  );

  reg(
    {
      name: 'kb_recall_gaps',
      description: 'List memory nodes that still have no recall_when ("what future context should recall this"), '
        + 'with a SUGGESTED trigger for each. Read-only: it proposes, it does not write. '
        + 'Use it before a batch of kb_edit when an old library predates the field — writing machine-made '
        + 'templates into the library is how retrieval starts matching the wrong memory.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'How many gaps to list (default 20, max 60)' },
          offset: { type: 'number', description: 'Skip this many gaps (for paging)' },
        },
      },
    },
    async (args) => {
      const n = Number(args.limit);
      const limit = Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 60) : 20;
      const o = Number(args.offset);
      const offset = Number.isFinite(o) && o >= 0 ? Math.floor(o) : 0;

      const store = engine['store'] as unknown as {
        getAllGroups(): { id: string; name: string }[];
        getMemoriesByGroup(id: string): MemoryNode[];
      };
      /*
       * 扫描上限：一次最多看 5,000 个节点。
       *
       * 大库（导入型知识库动辄几万节点）全表遍历会让这个工具本身变成一个"卡住"的调用 ——
       * 而它存在的意义是"帮我补触发条件"，不是"把服务器跑满"。超出时如实说"只扫了这么多"。
       */
      const SCAN_CAP = 5_000;
      const gaps: { id: string; group: string; title: string; when: string }[] = [];
      let withWhen = 0;
      let scanned = 0;
      let truncated = false;
      for (const g of store.getAllGroups()) {
        for (const m of store.getMemoriesByGroup(g.id) ?? []) {
          if (scanned >= SCAN_CAP) { truncated = true; break; }
          scanned += 1;
          const md = (m.metadata ?? {}) as Record<string, unknown>;
          if (typeof md.recallWhen === 'string' && md.recallWhen.trim()) {
            withWhen += 1;
            continue;
          }
          gaps.push({ id: m.id, group: g.name, title: m.title, when: proposeRecallWhen(m.title, m.content, g.name) });
        }
        if (truncated) break;
      }
      const total = withWhen + gaps.length;
      const scanNote = truncated ? `（本次只扫了前 ${SCAN_CAP} 个节点，不是全库）` : '';
      if (!gaps.length) return `全部 ${total} 条都有 recall_when 了（${withWhen} 条），没有缺口。`;

      const page = gaps.slice(offset, offset + limit);
      const lines = [
        `缺 recall_when 的节点：${gaps.length} / ${total}（已有 ${withWhen}）${scanNote}。下面是第 ${offset + 1}–${offset + page.length} 条：`,
        '',
      ];
      for (const [i, gap] of page.entries()) {
        lines.push(`${offset + i + 1}. 「${gap.title}」[${gap.group}] [Node: ${gap.id}]`);
        lines.push(`   建议：${gap.when}`);
      }
      lines.push('');
      lines.push('采纳方式：kb_edit nodeId=<Node>（把召回条件补进正文或同时更新 title/内容），或 kb_upsert onExisting="update"。');
      lines.push('这些是候选，不是结论 —— 一条不对就别写进去，模板化的召回条件会污染检索。');
      if (offset + page.length < gaps.length) lines.push(`下一页：kb_recall_gaps offset=${offset + page.length}`);
      return lines.join('\n');
    },
  );

  reg(
    {
      name: 'kb_link',
      description: 'Create a typed edge between two memory nodes. Edge kinds: co_occurrence, temporal, causal_candidate (requires evidence + falsifiers), weak. NEVER auto-promote edge types.',
      parameters: {
        type: 'object',
        properties: {
          sourceId: { type: 'string', description: 'Source node ID' },
          targetId: { type: 'string', description: 'Target node ID' },
          kind: { type: 'string', enum: ['co_occurrence', 'temporal', 'causal_candidate', 'weak'], description: 'Edge kind' },
          evidence: { type: 'string', description: 'Required for causal_candidate: why this causal link is hypothesized' },
          falsifiers: { type: 'array', items: { type: 'string' }, description: 'Required for causal_candidate: conditions that would disprove it' },
        },
        required: ['sourceId', 'targetId', 'kind'],
      },
    },
    async (args) => {
      if (opts?.readOnly) return READ_ONLY_REFUSAL;
      const sourceId = args.sourceId as string;
      const targetId = args.targetId as string;
      const kind = args.kind as EdgeKind;
      const evidence = args.evidence as string | undefined;
      const falsifiers = args.falsifiers as string[] | undefined;

      const edge = engine.addTypedEdge(sourceId, targetId, kind, { evidence, falsifiers });
      return `Created ${kind} edge [${edge.id}]: ${sourceId} → ${targetId}`;
    },
  );

  reg(
    {
      name: 'kb_edit',
      description: 'Edit an existing memory node in place, by id (the [Node: …] from kb_query). '
        + 'Keeps the id, groups and edges, and keeps the replaced version in the node\'s history, so nothing is lost. '
        + 'Use it to correct or extend a memory instead of adding a second node that contradicts the first.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Id of the node to edit' },
          title: { type: 'string', description: 'New title (omit to keep)' },
          content: { type: 'string', description: 'New full content (omit to keep). Replaces the text; include what should stay.' },
          kind: { type: 'string', enum: ['text', 'code', 'fact', 'tool_outcome', 'preference'], description: 'New kind (omit to keep)' },
          recallWhen: {
            type: 'string',
            description: 'What future context should recall this memory (one judgeable sentence). '
              + 'Stored in metadata, not in the body — this is the retrieval trigger, not the knowledge. '
              + 'Use it to backfill old nodes that were written before the field existed (see kb_recall_gaps).',
          },
          reason: { type: 'string', description: 'Why it changed — stored with the previous version' },
        },
        required: ['nodeId'],
      },
    },
    async (args) => {
      if (opts?.readOnly) return READ_ONLY_REFUSAL;
      const nodeId = String(args.nodeId ?? '').trim();
      if (!nodeId) return 'Error: 必须给 nodeId（kb_query 结果里的 [Node: …]）';
      const patch: KBMemoryPatch = {};
      if (typeof args.recallWhen === 'string') patch.recallWhen = args.recallWhen.trim();
      if (args.title !== undefined) {
        if (typeof args.title !== 'string' || !args.title.trim()) return 'Error: title 不能为空';
        patch.title = args.title;
      }
      if (args.content !== undefined) {
        if (typeof args.content !== 'string' || !args.content.trim()) {
          return 'Error: content 不能为空 —— 要让这条记忆不再生效，用 kb_retire';
        }
        patch.content = args.content;
      }
      if (args.kind !== undefined) {
        if (!VALID_KINDS.includes(args.kind as ValidKind)) return `Error: kind 只能是 ${VALID_KINDS.join(' / ')}`;
        patch.kind = args.kind as ValidKind;
      }
      if (Object.keys(patch).length === 0) return 'Error: 至少给 title / content / kind 之一';
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;

      const r = engine.reviseMemory(nodeId, patch, reason);
      if (r.changed.length === 0) {
        return `没有变化：节点「${r.before.title}」[Node: ${nodeId}] 已经是这个内容，未写入。`;
      }
      const stillRetired = engine.isRetired(r.after)
        ? '\n注意：该节点仍处于退役状态，默认检索看不到它；要恢复用 kb_retire restore=true。'
        : '';
      return `Updated memory "${r.after.title}" [Node: ${nodeId}] —— ${describeChange(r)}${stillRetired}`;
    },
  );

  reg(
    {
      name: 'kb_retire',
      description: 'Retire a memory node that is wrong or obsolete. It stops appearing in kb_query (unless includeRetired=true) '
        + 'but is not deleted: text, history and edges are kept. Requires a reason; pass replacedBy with the id of the node that '
        + 'supersedes it, if any. restore=true brings a retired node back.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Id of the node to retire (or restore)' },
          reason: { type: 'string', description: 'Why it no longer holds. Required when retiring.' },
          replacedBy: { type: 'string', description: 'Optional: id of the node that supersedes this one' },
          restore: { type: 'boolean', description: 'Undo a retirement instead' },
        },
        required: ['nodeId'],
      },
    },
    async (args) => {
      if (opts?.readOnly) return READ_ONLY_REFUSAL;
      const nodeId = String(args.nodeId ?? '').trim();
      if (!nodeId) return 'Error: 必须给 nodeId（kb_query 结果里的 [Node: …]）';
      const mem: MemoryNode | undefined = engine['store'].getMemory(nodeId);
      if (!mem) return `Error: Memory not found: ${nodeId}`;
      const current = engine.getRetirement(mem);

      if (args.restore === true) {
        if (!current) return `没有变化：节点「${mem.title}」[Node: ${nodeId}] 本来就是有效状态。`;
        engine.restoreMemory(nodeId);
        return `已恢复节点「${mem.title}」[Node: ${nodeId}]：重新参与检索（此前退役原因：${current.reason}）。`;
      }

      if (current) {
        return `没有变化：节点「${mem.title}」[Node: ${nodeId}] 已经是退役状态（原因：${current.reason}`
          + `${current.replacedBy ? `；替代节点：${current.replacedBy}` : ''}）。要改原因，先 restore=true 再重新退役。`;
      }
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (!reason) return 'Error: 退役必须写 reason（它为什么不再成立）';
      const replacedBy = typeof args.replacedBy === 'string' && args.replacedBy.trim() ? args.replacedBy.trim() : undefined;

      engine.retireMemory(nodeId, { reason, replacedBy });
      return `已退役节点「${mem.title}」[Node: ${nodeId}]（原因：${reason}${replacedBy ? `；替代节点：${replacedBy}` : ''}）。`
        + '默认检索不再返回它；原文、历史和边都保留，kb_query 带 includeRetired=true 仍可见；'
        + `恢复：kb_retire nodeId=${nodeId} restore=true。`;
    },
  );

  /*
   * 复核状态（2026-11-27）。
   *
   * 用户的观察：模型总把结论写进库，但它不知道结论会过时 —— 一条 10-05 的「窗口按 128k 判断」
   * 和今天的看起来一模一样，于是被当现状复述。
   *
   * 四态里 `not_applicable` 是关键的第四种：**KB 里不只有结论**。偏好、操作过程、事故时间线、
   * 样本数据没有"现在还成立吗"这回事，标成 not_applicable 之后就不会再被反复提醒去复核 ——
   * 否则每条都在喊，真正的风险反而被淹掉。
   */
  reg(
    {
      name: 'kb_review',
      description: 'Mark whether a memory still holds. Four states: confirmed = I checked, it still holds; '
        + 'refuted = I checked, it no longer holds (note is REQUIRED: say what is true now); '
        + 'unverified = not checked yet (the default); not_applicable = this kind of note needs no review '
        + '(preferences, procedures, incident timelines, sample data — it is not a claim about the present). '
        + 'Use this instead of writing a second contradicting node.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Id of the node (the [Node: …] from kb_query)' },
          state: {
            type: 'string',
            enum: ['confirmed', 'refuted', 'unverified', 'not_applicable'],
            description: 'confirmed / refuted / unverified / not_applicable',
          },
          note: { type: 'string', description: 'Required for refuted: what is true now. Optional otherwise.' },
        },
        required: ['nodeId', 'state'],
      },
    },
    async (args) => {
      if (opts?.readOnly) return READ_ONLY_REFUSAL;
      const nodeId = String(args.nodeId ?? '').trim();
      if (!nodeId) return 'Error: 必须给 nodeId（kb_query 结果里的 [Node: …]）';
      const state = String(args.state ?? '').trim() as 'confirmed' | 'refuted' | 'unverified' | 'not_applicable';
      const allowed = ['confirmed', 'refuted', 'unverified', 'not_applicable'];
      if (!allowed.includes(state)) {
        return `Error: state 只能是 ${allowed.join(' / ')}（"需不需要复核"是问题的一部分，别省略）`;
      }
      const mem: MemoryNode | undefined = engine['store'].getMemory(nodeId);
      if (!mem) return `Error: Memory not found: ${nodeId}`;
      const note = typeof args.note === 'string' ? args.note.trim() : '';
      if (state === 'refuted' && !note) {
        return 'Error: 标成"不成立"必须写 note：现在已经是什么。下一个人只知道旧的错了、不知道该信什么，等于没修。';
      }
      try {
        engine.setReview(nodeId, state, note);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      const label = state === 'confirmed' ? '已复核·成立'
        : state === 'refuted' ? '已复核·不成立'
          : state === 'not_applicable' ? '无需复核（不是关于现状的断言）'
            : '未复核';
      return `已记录「${mem.title}」[Node: ${nodeId}]：${label}${note ? `（${note}）` : ''}。`
        + (state === 'refuted'
          ? ' 它的正文还是旧的 —— 现在就用 kb_edit 改成本次核对到的实际情况，或者 kb_retire 退役。'
          : '');
    },
  );

  /**
   * 知识树的**地图**：组 + 条数 + 最近写入。
   *
   * 用户提议（2026-10-13）：「告诉它什么东西可能在哪里」。查证：在这之前模型的 KB 工具只有
   * query/get/upsert/link/edit/retire —— **没有任何办法看到树**，于是"这事以前记过吗、在哪个组"
   * 只能靠一次查询蒙中，写库时也不知道该复用哪个组（知识树碎片化就是这么来的）。
   * 时间那一半不另记流水账：节点自带 created/updated，这里按组聚合（派生 → 不会腐坏、不用维护）。
   */
  reg(
    {
      name: 'kb_groups',
      description: 'The map of the knowledge tree: groups with memory counts and the most recent write date — '
        + 'what kind of thing lives where. Call it BEFORE writing (reuse an existing group instead of making a new '
        + 'one) and after a query came back empty (to see what exists at all). No arguments = overview; '
        + 'path="project/x" drills into one group (its children + its most recently written memories).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional: group path to drill into, e.g. "project/digbug/lessons"' },
          limit: { type: 'number', description: 'Optional: how many rows to list (default 24, max 80)' },
        },
      },
    },
    async (args) => {
      interface G { id: string; name: string; parentGroupId: string | null; childGroupIds: string[]; stats?: { totalMemories?: number; directMemories?: number } }
      const store = engine['store'] as unknown as {
        getAllGroups(): G[];
        getMemoriesByGroup(id: string): MemoryNode[];
      };
      const all = store.getAllGroups();
      if (!all.length) return '知识树还是空的（还没有任何组）：用 kb_upsert 写下第一条记忆就会自动建组。';

      const n = Number(args.limit);
      const limit = Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 80) : 24;
      const when = (t: number) => (t ? new Date(t).toISOString().slice(5, 10) : '—');
      const directOf = (g: G) => store.getMemoriesByGroup(g.id) ?? [];
      const lastOf = (ms: MemoryNode[]) => ms.reduce((m, x) => Math.max(m, x.updatedAt ?? x.createdAt ?? 0), 0);

      /*
       * 树按**名字里的斜杠**拼出来（不只按 parentGroupId）：库里两种形状都有 —— kb_upsert 写的组
       * 是一条扁平的 "project/alpha/lessons"，导入/组操作建的组才有真父子关系。用户想的是路径，
       * 所以按路径聚合，顺带统一两种形状；下面再把真父子关系也并进来。
       */
      interface N { path: string; real: G[]; total: number; direct: number; last: number; kids: Set<string> }
      const nodes = new Map<string, N>();
      const ensure = (p: string): N => {
        let v = nodes.get(p);
        if (!v) { v = { path: p, real: [], total: 0, direct: 0, last: 0, kids: new Set() }; nodes.set(p, v); }
        return v;
      };
      for (const g of all) {
        const segs = g.name.split('/').filter(Boolean);
        const ms = directOf(g);
        const last = lastOf(ms);
        const total = g.stats?.totalMemories ?? ms.length;
        for (let k = 1; k <= segs.length; k++) {
          const p = segs.slice(0, k).join('/');
          const v = ensure(p);
          v.total += total;                 // 这条路径上的每一层前缀都算上它
          if (k === segs.length) { v.real.push(g); v.direct += g.stats?.directMemories ?? ms.length; }
          if (k > 1) ensure(segs.slice(0, k - 1).join('/')).kids.add(p);
          v.last = Math.max(v.last, last);
        }
      }
      for (const g of all) {
        const parentName = g.parentGroupId ? all.find((x) => x.id === g.parentGroupId)?.name : null;
        if (parentName && nodes.has(parentName) && nodes.has(g.name)) nodes.get(parentName)!.kids.add(g.name);
      }

      const line = (v: N, depth: number) =>
        `${'  '.repeat(depth)}- ${v.path}  ${v.total} 条${v.direct ? `（本组 ${v.direct}）` : ''}（最近 ${when(v.last)}）`;

      const path = typeof args.path === 'string' ? args.path.trim().replace(/\/+$/, '') : '';
      if (path) {
        const v = nodes.get(path);
        if (!v) {
          const near = [...nodes.keys()].filter((k) => k.includes(path)).slice(0, 5);
          return `没有叫「${path}」的组。`
            + (near.length ? `名字里带它的有：${near.join(' | ')}` : '不带参数调 kb_groups 可以看到顶层有哪些组。');
        }
        const lines = [`${v.path}：${v.total} 条（含子组）${v.real.length ? '' : '（这是一层隐含的路径，本身没有直接挂记忆）'}，${v.kids.size} 个子组，最近写入 ${when(v.last)}`];
        const kids = [...v.kids].sort();
        if (kids.length) {
          lines.push('子组：');
          for (const k of kids.slice(0, limit)) lines.push(line(nodes.get(k)!, 1));
          if (kids.length > limit) lines.push(`  … 还有 ${kids.length - limit} 个子组`);
        }
        const mine = v.real.flatMap((g) => directOf(g)).sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
        if (mine.length) {
          lines.push(`本组直接挂的记忆（最近 ${Math.min(mine.length, 10)} 条）：`);
          for (const m of mine.slice(0, 10)) lines.push(`  · ${preview(m.title)}（${when(m.updatedAt ?? m.createdAt)}）[Node: ${m.id}]`);
        } else if (!kids.length) {
          lines.push('（本组和它的子组都是空的。）');
        }
        return lines.join('\n');
      }

      const tops = [...nodes.keys()].filter((k) => !k.includes('/')).sort();
      const lines = [`知识树：${nodes.size} 条路径 / ${all.length} 个组（列到第二层；用 kb_groups path="<路径>" 钻进去）：`];
      let shown = 0;
      for (const t of tops) {
        if (shown >= limit) break;
        lines.push(line(nodes.get(t)!, 0));
        shown++;
        for (const k of [...nodes.get(t)!.kids].sort()) {
          if (shown >= limit) break;
          lines.push(line(nodes.get(k)!, 1));
          shown++;
        }
      }
      if (shown < nodes.size) lines.push(`（还有 ${nodes.size - shown} 条更深的路径没列出，钻进去看）`);
      return lines.join('\n');
    },
  );

  const definitions = Array.from(toolMap.values()).map(t => t.def);

  async function execute(name: string, args: Record<string, unknown>): Promise<string> {
    const entry = toolMap.get(name);
    if (!entry) return `Error: unknown KB tool "${name}"`;
    try {
      return await entry.fn(args);
    } catch (err: unknown) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return { definitions, execute };
}
