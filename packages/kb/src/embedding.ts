/**
 * 写入侧的 embedding（2026-11-28，n3）。
 *
 * 三条硬规则，每条都有对应的失败模式：
 *   1. **不阻塞写库**：embedding 是可选能力。算不出来（没 key、网络断、4xx）也照常把记忆写进去，
 *      只把节点标成 `embedding_pending`，交给后台补算。
 *   2. **默认关**：`SHE_KB_EMBEDDINGS=off|auto|on`。off 时这里一行都不执行（连 fetch 都不发）。
 *   3. **不用第三方 SDK**：OpenAI 兼容的 `/embeddings` 就是一个 POST，用注入的 fetch 即可 ——
 *      既少一个依赖，也让测试能完全离线（桩 fetch）。
 */
import { embeddingsEnabled, encodeVector } from './vectors.js';
import { tokenize } from './tokenize.js';

export interface EmbeddingConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** true = 用本地字符 n-gram 哈希向量（不需要 key、不发网络请求）。 */
  local?: boolean;
}

/** 从环境读配置。返回的 enabled 已经按 off/auto/on 语义算好（auto 要求有 key）。 */
export function embeddingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const apiKey = String(env.SHE_KB_EMBED_API_KEY ?? env.OPENAI_API_KEY ?? '').trim();
  const baseUrl = String(env.SHE_KB_EMBED_BASE_URL ?? env.OPENAI_BASE_URL ?? 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const model = String(env.SHE_KB_EMBED_MODEL ?? 'text-embedding-3-small').trim();
  /*
   * `local` = 本地字符 n-gram 哈希向量（见 localEmbed）。它**不需要 key**，所以 auto 在这里也成立。
   * 这是纯 DeepSeek 环境唯一能真正跑起来的形式（DeepSeek 没有 /embeddings）。
   */
  const mode = String(env.SHE_KB_EMBEDDINGS ?? '').trim().toLowerCase();
  /*
   * 只有显式 `local` 才用本地向量。**auto 不自动降级**：用户写 auto 的意思是"有 key 就开"，
   * 不是"没 key 就换一个弱引擎偷偷跑" —— 静默换引擎比功能缺失更难排查。
   */
  const local = mode === 'local';
  return {
    enabled: local || embeddingsEnabled(env.SHE_KB_EMBEDDINGS, apiKey.length > 0),
    baseUrl,
    apiKey,
    model: local ? 'local-char-ngram-256' : model,
    local,
  };
}

/** 一次 POST /embeddings，按输入顺序返回向量。失败就抛 —— 由调用方决定是"标 pending"还是"报错"。 */
export async function embedTexts(
  texts: readonly string[],
  cfg: EmbeddingConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<Float32Array[]> {
  if (!cfg.enabled) return [];
  if (texts.length === 0) return [];
  if (cfg.local) return texts.map((t) => localEmbed(t));
  const res = await fetchImpl(`${cfg.baseUrl}/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: cfg.model, input: texts }),
  });
  if (!res.ok) {
    /* 只把状态码带出来，不回显请求体（里面有记忆正文）。 */
    throw new Error(`embeddings HTTP ${res.status}`);
  }
  const json = await res.json() as { data?: Array<{ embedding?: number[]; index?: number }> };
  const rows = json.data ?? [];
  if (rows.length !== texts.length) {
    throw new Error(`embeddings 数量不符：要 ${texts.length}，给 ${rows.length}`);
  }
  const out: Float32Array[] = new Array(texts.length);
  for (const row of rows) {
    const i = typeof row.index === 'number' ? row.index : out.indexOf(undefined as never);
    out[i] = new Float32Array(row.embedding ?? []);
  }
  return out;
}

/** 待补算队列的边界：一次最多处理这么多条，避免后台把库锁太久。 */
export const EMBED_BATCH = 16;

/**
 * 写入侧的执行器。
 *
 * `schedule()` 立刻返回（不 await），失败只记一条 pending 标记；
 * `drainPending()` 给后台/测试用：把标了 pending 的节点补算一遍。
 */
export class EmbeddingWriter {
  private readonly cfg: EmbeddingConfig;

  private readonly store: {
    getMemory: (id: string) => { id: string; title: string; content: string; metadata?: Record<string, unknown> } | undefined;
    putVector: (id: string, vec: Float32Array, model: string) => void;
    updateMemory: (id: string, patch: { metadata?: Record<string, unknown> }) => unknown;
    listPendingEmbeddings?: (limit: number) => Array<{ id: string; title: string; content: string }>;
  };

  private readonly fetchImpl: typeof fetch;

  constructor(
    store: EmbeddingWriter['store'],
    cfg: EmbeddingConfig = embeddingConfigFromEnv(),
    fetchImpl: typeof fetch = fetch,
  ) {
    this.store = store;
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  /** 文本取"标题 + 正文"，因为检索时两者都会被匹配到。 */
  private textOf(mem: { title: string; content: string }): string {
    return `${mem.title}\n${mem.content}`.slice(0, 6000);
  }

  /**
   * 写库之后调用。**故意不 await** —— 调用方（kb_upsert）不该等一个可选的网络往返。
   */
  schedule(memoryId: string): void {
    if (!this.cfg.enabled) return;
    void this.tryOne(memoryId).catch(() => { /* tryOne 自己已经把失败标成 pending */ });
  }

  private async tryOne(memoryId: string): Promise<void> {
    const mem = this.store.getMemory(memoryId);
    if (!mem) return;
    try {
      const [vec] = await embedTexts([this.textOf(mem)], this.cfg, this.fetchImpl);
      if (!vec || vec.length === 0) throw new Error('空向量');
      this.store.putVector(memoryId, vec, this.cfg.model);
      if (mem.metadata?.embedding_pending) {
        this.store.updateMemory(memoryId, { metadata: { ...mem.metadata, embedding_pending: false } });
      }
    } catch {
      /* 失败不抛给调用方：写库已经成功，这里只留一个待补算标记。 */
      const fresh = this.store.getMemory(memoryId);
      if (fresh) this.store.updateMemory(memoryId, { metadata: { ...(fresh.metadata ?? {}), embedding_pending: true } });
    }
  }

  /**
   * 后台补算：把标了 pending 的节点重新算一遍。
   *
   * 返回 { ok, failed } —— 两个数都要报，否则"补算过了"会掩盖"一直补不上"。
   */
  async drainPending(limit = EMBED_BATCH): Promise<{ ok: number; failed: number }> {
    if (!this.cfg.enabled) return { ok: 0, failed: 0 };
    if (typeof this.store.listPendingEmbeddings !== 'function') return { ok: 0, failed: 0 };
    const batch = this.store.listPendingEmbeddings(limit);
    let ok = 0;
    let failed = 0;
    for (const mem of batch) {
      try {
        const [vec] = await embedTexts([this.textOf(mem)], this.cfg, this.fetchImpl);
        if (!vec || vec.length === 0) throw new Error('空向量');
        this.store.putVector(mem.id, vec, this.cfg.model);
        const fresh = this.store.getMemory(mem.id);
        if (fresh?.metadata?.embedding_pending) {
          this.store.updateMemory(mem.id, { metadata: { ...fresh.metadata, embedding_pending: false } });
        }
        ok++;
      } catch {
        failed++;
      }
    }
    return { ok, failed };
  }
}

/** 便于测试与调试：把向量编码成可比较的字节长度。 */
export function vectorBytes(vec: Float32Array): number {
  return encodeVector(Array.from(vec)).length;
}

/* ── 本地字符 n-gram 哈希向量 ───────────────────────────────────────── */

/** 维度：256 足够区分短记忆条目，又小到能全量扫（1 万条 = 10MB float32）。 */
export const LOCAL_EMBED_DIM = 256;

/** FNV-1a 32 位：跨进程稳定，不能用 Math.random / 对象哈希。 */
function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * 字符 n-gram 哈希向量（2-gram + 3-gram，signed hashing，sublinear tf，L2 归一化）。
 *
 * 为什么带符号：不同 n-gram 撞到同一维时，符号随机化让它们**相互抵消**而不是累加——
 * 不加符号时高频短串会把某一维刷爆，余弦就退化成"谁更长谁更像"。
 */
export function localEmbed(text: string, dim = LOCAL_EMBED_DIM): Float32Array {
  const v = new Float32Array(dim);
  /* 归一化空白：换行/多空格不该改变向量。 */
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return v;
  /* 词元化（见 tokenize.ts）：整词 / 中文 bigram 权重 1，中文单字 0.5。 */
  const counts = new Map<string, { c: number; w: number }>();
  for (const { token, weight } of tokenize(t)) {
    const cur = counts.get(token);
    if (cur) cur.c += 1;
    else counts.set(token, { c: 1, w: weight });
  }
  for (const [token, { c, w }] of counts) {
    const h = fnv1a(token);
    const idx = h % dim;
    const sign = (h >>> 31) === 1 ? -1 : 1;
    v[idx] += sign * w * (1 + Math.log(c));
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < dim; i++) v[i] /= norm;
  return v;
}
