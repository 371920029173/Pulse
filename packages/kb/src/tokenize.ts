/**
 * 分词器（2026-11-28）：本地向量用的词元化，零依赖、确定性。
 *
 * 为什么需要它：上一版用纯字符 2/3-gram。实测缺点是**跨词边界的 n-gram 全是噪声** ——
 * "sqlite" 被切成 sq/ql/li/… ，"端口被占用" 里还能切出"口被""被占"。中文 bigram 恰好接近词，
 * 所以中文还凑合、英文很差；而知识库里英文标识符（函数名、错误码、路径）恰恰是要精确匹配的那一类。
 *
 * 现在的规则：
 *   · 拉丁/数字 → 按 [a-z0-9_]+ 切成**整词**（sqlite 与 sql 是不同 token，不再混）
 *   · 中文 → 每段连续汉字取 unigram + bigram（词典无关；bigram 近似词，unigram 保住单字召回）
 *   · 权重：整词与 bigram = 1.0，中文单字 = 0.5（"的/了/是"这类同权会把向量拖向高频字）
 *
 * 不引中文词典、不引分词库：仓库规则是不轻易加依赖，而词典无关的方案在"短记忆条目"这个
 * 场景下与词典分词的差距远小于"有没有分词"的差距。
 */

export interface Token {
  token: string;
  weight: number;
}

const LATIN = /[a-z0-9_]+/g;
/* 基本汉字 + 扩展 A + 兼容区 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]+/g;

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  const s = String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s) return out;

  for (const w of s.match(LATIN) ?? []) out.push({ token: 'w:' + w, weight: 1 });

  for (const run of s.match(CJK) ?? []) {
    for (let i = 0; i < run.length; i++) {
      out.push({ token: 'c:' + run[i], weight: 0.5 });
      if (i + 1 < run.length) out.push({ token: 'b:' + run.slice(i, i + 2), weight: 1 });
    }
  }
  return out;
}
