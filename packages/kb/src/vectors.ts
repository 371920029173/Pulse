/**
 * 轻量向量第三通道（2026-11-28，所有者批准口径变更）。
 *
 * 为什么要有它：词法（BM25）与结构共振（PulseSeed）都靠**词**。用户问「模型不知道 KB 里有什么」，
 * 本质是"同一个意思换了说法就查不到"。向量通道只解决这一件事，不取代前两条。
 *
 * 三条设计约束（每一条都是与"轻量"有关的取舍）：
 *   1. **不引入 sqlite-vec 扩展**：平台没有预编译二进制时它会让整个 KB 启动失败。向量直接存 BLOB
 *      （Float32Array 的字节），扫描在 JS 里做 —— 2.5 万节点 × 1536 维做一次全扫是几十毫秒，
 *      而它只在开关打开时才发生。
 *   2. **默认关**：`SHE_KB_EMBEDDINGS=off|auto|on`。off 时这里的代码一行都不执行，现有行为逐字节不变
 *      （前缀缓存、自动召回、目录卡都不受影响）。
 *   3. **融合用 RRF，不用分数加权**：词法/结构/向量的分数不在同一个尺度上（BM25 与余弦没法相加），
 *      问"第几名"才可比。
 */

/** 向量字节 ↔ Float32Array。存 BLOB 是为了不引入扩展，也省掉 JSON 的数字膨胀。 */
export function encodeVector(vec: readonly number[]): Buffer {
  const f = new Float32Array(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

export function decodeVector(blob: Buffer | Uint8Array): Float32Array {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  /* 复制一份：Buffer 的底层可能被复用，直接 alias 会让上一轮的结果被下一轮改写。 */
  const copy = new Float32Array(buf.byteLength / 4);
  for (let i = 0; i < copy.length; i++) copy[i] = buf.readFloatLE(i * 4);
  return copy;
}

/** 余弦相似度。两边都归一化过时退化成点积，省一次开方。 */
export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface FusedHit {
  id: string;
  /** RRF 融合分：越大越靠前。绝对值没有含义，只用来看相对顺序。 */
  score: number;
  /** 命中了哪几条通道（`lexical` / `structural` / `vector`）—— 回答里要点名出处。 */
  via: string[];
}

/**
 * Reciprocal Rank Fusion。
 *
 * `k` 取 60 是 RRF 论文里的常用值：它把"第 1 名"和"第 2 名"的差距压平，于是单通道的极端高分
 * 不能一手遮天 —— 这正是我们要的（向量通道只是第三人，不该压过结构共振）。
 */
export function rrfFuse(lists: Array<{ ids: string[]; channel: string; weight?: number }>, k = 60): FusedHit[] {
  const acc = new Map<string, { score: number; via: Set<string> }>();
  for (const { ids, channel, weight = 1 } of lists) {
    ids.forEach((id, rank) => {
      const add = weight / (k + rank + 1);
      const cur = acc.get(id);
      if (cur) {
        cur.score += add;
        cur.via.add(channel);
      } else {
        acc.set(id, { score: add, via: new Set([channel]) });
      }
    });
  }
  return [...acc.entries()]
    .map(([id, v]) => ({ id, score: v.score, via: [...v.via] }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 打开向量的时机。`auto` = 有 key 才开；其它值只认 on。 */
export function embeddingsEnabled(mode: string | undefined, hasKey: boolean): boolean {
  const m = String(mode ?? 'off').toLowerCase();
  if (m === 'on') return true;
  if (m === 'auto') return hasKey;
  return false;
}

/** 向量的最小长度/维度校验：模型换了维度时不能让新旧混着算。 */
export function sameDimension(a: Float32Array, b: Float32Array): boolean {
  return a.length > 0 && a.length === b.length;
}
