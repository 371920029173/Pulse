/**
 * 自动召回：每轮把「知识库里可能相关的既有条目」压成一小段，附在请求**末尾**。
 *
 * 为什么需要它（2026-10-13 实测）：digbug 那条会话最近 900 条消息里，kb_* 调用 8 次全是写
 * （kb_upsert / kb_link），**一次读都没有**。库里有 300+ 条节点，实际上只写不读 —— 能不能"想起来"
 * 完全取决于模型自己是否记得一个碎片词去 kb_query。用户的原话：
 * 「模型要在 KB 里找到这个东西，前提是模型还记得这个东西的一点碎片记忆……上下文召回不是很聪明。」
 *
 * 三个形态约束：
 *  · **附在末尾**：不改历史、不改系统提示词。前缀缓存按头部判定，动头部等于每轮全价重算
 *    （docs/context-and-caching.md 实测：改头部 0% 命中，附末尾 74%）。
 *  · **小**：最多 5 条、1200 字符。召回是提示，不是搬运 —— 用户要的正是"不用把对话记录全塞进去"。
 *  · **不确定就闭嘴**：问候、太短的话、查不到、分数低于地板 —— 一个字节都不加。
 */

import { localEmbed } from '@she/kb';

/** 最多几条。再多的边际价值很低，而每一条都在每一轮里重复付 token。 */
export const AUTO_RECALL_LIMIT = 5;
/** 整块的字符上限（含抬头）。 */
export const AUTO_RECALL_MAX_CHARS = 1200;
/** 短于这个长度的话不值得去查（"好""嗯""继续"）。 */
const MIN_QUERY_CHARS = 12;
/** 低于这个分数的命中不算"可能相关"。 */
const SCORE_FLOOR = 0.3;

/**
 * 本地向量是否启用：只认 SHE_KB_EMBEDDINGS=local（默认关，关掉时一次都不算）。
 *
 * 为什么自动召回能用向量而不用把请求构造改成 async：本地词元向量是**同步纯 CPU** 的。
 * 远程 embedding 需要网络往返，那条路才必须异步（会动前缀缓存，另一件事）。
 */
function localVectorsEnabled(): boolean {
  const v = String(process.env.SHE_KB_EMBEDDINGS ?? '').trim().toLowerCase();
  return v === 'local';
}

/** 每条正文的摘要长度。 */
const SNIPPET_CHARS = 160;

const GREETING = /^(你好|您好|hi|hello|hey|谢谢|多谢|thanks|thank you|在吗|早安|早|晚安|好的|ok|okay|收到)[!！。.，,～~ ]*$/i;

/** 这句话值不值得去库里找。问候与太短的话不值 —— 实测"你好"那条本来就已经是最贵的一轮。 */
export function shouldAutoRecall(text: string): boolean {
  const s = String(text ?? '').trim();
  if (s.length < MIN_QUERY_CHARS) return false;
  return !GREETING.test(s);
}

/** 只用到引擎的一小块（便于测试替身，不必造真库）。 */
export interface RecallSource {
  query(q: string): {
    nodes: Array<{ id: string; title: string; content: string; kind?: string }>;
    traces: Array<{ finalScore?: number; activationLevel?: number; groupPath?: string[] } | undefined>;
  };
}

const sniff = (s: string, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * 渲染这一轮的召回块；一条都不够格时返回 **空串**（调用方据此一个字节都不加）。
 * 查询抛错也返回空串 —— 召回失败绝不许弄坏一轮对话。
 */
export function renderAutoRecall(source: RecallSource, text: string, maxChars = AUTO_RECALL_MAX_CHARS): string {
  /*
   * 目录卡：**不受 shouldAutoRecall 管**，因为它不是"这一轮像不像问题"，而是"库长什么样"。
   * 它拼在末尾（不是前缀），所以不影响前缀缓存。
   */
  const card = (() => {
    try { return (source as { directoryCard?: () => string }).directoryCard?.() ?? ''; } catch { return ''; }
  })();
  const withCard = (body: string) => (card ? `${body}\n\n${card}` : body);
  if (!shouldAutoRecall(text)) return card ? `【知识库目录】\n${card}` : '';
  let r: ReturnType<RecallSource['query']>;
  try {
    r = source.query(text);
  } catch {
    return '';
  }
  /*
   * 向量细化（只在 SHE_KB_EMBEDDINGS=local 时）：
   * 结构通道负责"召回"，向量负责"在候选里重排" —— 组结构先筛、向量再细排。
   * 任何一个环节不可用（没装 localEmbed / 库里没有向量 / 抛错）都退回结构结果。
   */
  if (localVectorsEnabled()) {
    try {
      const embed = localEmbed;
      const fused = (source as unknown as {
        fuseVectors?: (res: typeof r, vec: Float32Array) => typeof r;
      }).fuseVectors;
      if (embed && fused) {
        const vec = embed(text);
        if (vec.length) r = fused.call(source, r, vec);
        /*
         * 再重排一次：kb_query 已经接了，召回块也必须接 —— 否则"测出来的提升"只在一个入口生效。
         * 守卫写法同 fuseVectors：老引擎/测试桩没有这个方法就按原顺序走。
         */
        const rerank = (source as unknown as {
          rerankByLocalIdf?: (q: string, res: typeof r) => typeof r;
        }).rerankByLocalIdf;
        if (rerank) r = rerank.call(source, text, r);
      }
    } catch {
      /* 锦上添花：细化失败就按结构通道的结果走，不能让整轮召回失败 */
    }
  }
  const lines: string[] = [];
  const nodes = r?.nodes ?? [];
  const traces = r?.traces ?? [];
  for (let i = 0; i < nodes.length && lines.length < AUTO_RECALL_LIMIT; i++) {
    const n = nodes[i];
    if (!n) continue;
    const t = traces[i];
    const score = Number(t?.finalScore ?? t?.activationLevel ?? 1);
    if (!Number.isFinite(score) || score < SCORE_FLOOR) continue;
    const group = (t?.groupPath ?? [])[0] ?? '';
    /* 只被向量通道命中时标一个词；两条都命中不标（那是强信号，不需要提示）。 */
    const via = (t as { via?: string[] } | undefined)?.via ?? [];
    const viaTag = via.includes('vector') && !via.includes('structural') ? '（向量命中，字面相近）' : '';
    lines.push(`- ${viaTag}${group ? `[${group}] ` : ''}${sniff(n.title, 90)}（score ${score.toFixed(2)}）：${sniff(n.content, SNIPPET_CHARS)} [Node: ${n.id}]`);
  }
  if (!lines.length) return card ? `【知识库目录】\n${card}` : '';
  const head = '【自动召回】知识库里可能相关的既有条目（结构共振排序，未必对——与你无关就当没看见）：';
  const tail = '（这是本轮的临时提示，不进历史，也不等于你已经查过库；不够就 kb_query 换词再查。）';
  let body = lines.join('\n');
  const room = maxChars - head.length - tail.length - 2;
  if (body.length > room) body = body.slice(0, Math.max(0, room));
  return withCard(`${head}\n${body}\n${tail}`);
}
