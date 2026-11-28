/**
 * 上下文天花板救援：纯函数核。
 *
 * 背景（用户报的问题）：会话长到超过模型窗口后，`messagesForRequest()` 仍然把整段历史原样发出，
 * 模型端返回 4xx，`failTurn()` 归成"模型端错误"，而重试必然同样失败、历史只会更长 —— 这条会话
 * 从此不可用。
 *
 * 修法的形状由 `docs/context-and-caching.md` 定死，那是本仓库的权威设计：
 *
 *   - **压缩，不是裁剪。** 提示缓存是前缀缓存：从头部裁一块，序列在裁点之后立刻分叉，之后每一轮
 *     的命中率都是 0%（每轮全价），而且模型再也看不到早先的轮次。压缩（把较早的一整段换成一份
 *     摘要）只在压的那一次丢缓存。
 *   - **摘要冻结、压缩点固定。** 摘要生成一次就不再重算，压缩点选定后不再漂移 —— 否则每轮都在改
 *     前缀，等于每轮全价。
 *   - **盘上的记录一条不动。** 压缩只改"发给模型的那一份"；`historyForDisk()` 仍是完整转写。
 *     `compaction.test.ts` 钉着这一条（长记录完整发出、后续轮次只追加）。
 *
 * 这个文件只放能离线复现的纯函数：同样的输入永远给同样的输出。压缩点漂一次就是一次全价请求，
 * 所以"什么时候切、切在哪"必须是可以被测试钉住的，而不是跑起来才知道的。
 */
import type { LLMMessage } from '@she/shared';

/**
 * 字符 → token 的换算比。3.47 是实测值（`docs/context-and-caching.md`：19.5k 字符 ≈ 5.6k
 * tokens）。用 4 会把请求估小，而估小的方向正好是"该压的时候不压"。
 */
export const CHARS_PER_TOKEN = 3.47;

/**
 * 摘要取样最多读多少字符原文：**跟着窗口走**（窗口的 5%，下限 48k、上限 400k）。
 *
 * 以前固定 48k。对 128k 窗口够用，对 1M 窗口就是"14MB 的原文里只读 0.3%"——摘要只能瞎猜，
 * 2026-10-15 实测那次折叠（covered 4536 条、原文 14,192,101 字节）只写出 1467 字的摘要。
 * 生成摘要的那次调用自己不能溢出，所以这里按窗口比例给预算：任何窗口下都只占 5%。
 */
export const DIGEST_SOURCE_MIN_CHARS = 48_000;
export const DIGEST_SOURCE_MAX_CHARS = 400_000;

/** 摘要取样的字符预算（窗口 token 的 5%，夹在上下限之间）。 */
export function digestSourceBudget(windowTokens: number): number {
  return Math.min(
    DIGEST_SOURCE_MAX_CHARS,
    Math.max(DIGEST_SOURCE_MIN_CHARS, Math.round(windowTokens * KEEP_WINDOW_SHARE * CHARS_PER_TOKEN)),
  );
}

/**
 * 摘要正文的字符上限：**跟着窗口走**（窗口的 1%，夹在 DIGEST_MAX_CHARS 与 DIGEST_HARD_MAX_CHARS 之间）。
 *
 * 底下这个 8000 是"小窗口下就是它"：128k 窗口算出来 4442 → 取 8000，与从前逐字节相同。
 * 2026-10-15 之前这里是硬上限 8000，而指令里又写着"长度不超过 800 字"——两边一起把摘要压成
 * 1467 字（原文 14,192,101 字节），用户的原话是"压缩的是不是太狠了"。
 */
export const DIGEST_MAX_CHARS = 8_000;
export const DIGEST_HARD_MAX_CHARS = 40_000;
export const DIGEST_WINDOW_SHARE = 0.01;

/**
 * 摘要那次调用的**输出**预算（token）：正文上限按 2.5 字符/token 折算，夹在 4096 与 16000 之间。
 *
 * 为什么单独给：推理模型的思考 token 与正文共享这一份预算（实测见 ChatOptions 注释），
 * 而摘要的价值全在正文里 —— 所以这次调用既不思考，也把预算按正文上限给足。
 */
export function digestOutputTokens(maxChars: number): number {
  return Math.min(16_000, Math.max(4_096, Math.round(maxChars / 2.5)));
}

/** 摘要至少要有原文的这个比例 —— 否则"摘要"就不是替原文说话，而是把它删了。 */
export const DIGEST_SOURCE_SHARE = 0.05;
/** 按比例算出来的绝对上限：再大就不该叫摘要（也吃不掉窗口）。 */
export const DIGEST_PROPORTIONAL_MAX_CHARS = 60_000;

/**
 * 这一份摘要能写多少字。
 *
 * 两个来源取**大的**：窗口的 1%（原规则，小压缩时不动它）与原文的 5%（新规则，防"把 39k 条
 * 消息压成 8k"）。上限 6 万字符。
 *
 * `sourceChars` 是这次要被替掉的原文总字符数；不传时退回纯窗口规则（保持旧行为）。
 */
export function digestCharsFor(windowTokens: number, sourceChars = 0): number {
  /*
   * 目标改成 **~10k token**（约 35,000 字符）。
   *
   * 用户的判断：摘要的价值不在省 token，而在于"压完之后模型还能接着干活"。8k 字符（约 2.3k token）
   * 替掉几万条消息时，模型要重新问一遍才知道发生过什么 —— 那几次追问的代价远高于摘要多写的部分。
   * 所以下限定在 10k token，再按原文 5% 往上抬，上限 60k 字符。
   */
  const DIGEST_TARGET_CHARS = 35_000;
  const byWindow = digestMaxChars(windowTokens);
  const floor = Math.max(byWindow, DIGEST_TARGET_CHARS);
  if (sourceChars <= 0) return Math.min(DIGEST_PROPORTIONAL_MAX_CHARS, floor);
  const bySource = Math.min(DIGEST_PROPORTIONAL_MAX_CHARS, Math.round(sourceChars * DIGEST_SOURCE_SHARE));
  return Math.min(DIGEST_PROPORTIONAL_MAX_CHARS, Math.max(floor, bySource));
}

/** 摘要正文的字符上限（见上面三个常量的说明）。 */
export function digestMaxChars(windowTokens: number): number {
  return Math.min(
    DIGEST_HARD_MAX_CHARS,
    Math.max(DIGEST_MAX_CHARS, Math.round(windowTokens * DIGEST_WINDOW_SHARE * CHARS_PER_TOKEN)),
  );
}

/**
 * 让模型写摘要时给它的指令。上限是参数 —— 这份摘要要在原文离开上下文之后替原文说话，
 * 上限决定它能说多少。
 *
 * 逐条点名"必须保留什么"而不是笼统地说"总结一下"，并且要求**原样保留标识符**：那些路径、命令、
 * 数字、报错原文是之后 grep 与 kb_query 唯一的入口，摘要写成读后感就再也找不回来了。
 */
export function digestInstruction(maxChars: number): string {

  /*
   * 这一句是用户明确要求的：压缩**之前**先把关键决议落到备忘板/知识库里。
   * 因为摘要再长也是摘要 —— 而"为什么这么定"只有写进记忆库才拿得回来。
   */
  const BOARD_NOTE = '【重要】收拾上下文之前，先把重要决议/约定/踩坑用 memo_add 或 kb_upsert 记下来 —— 摘要只能概括，决议要能原样找回来。';

  return BOARD_NOTE + "\n\n" + `把下面这段对话记录压缩成一份摘要，供之后继续这场对话时使用。

**按这两节写，顺序不能换：**

## 项目状态（只增不减）
这一节回答"这个项目是什么"，不是"发生过什么"。旧摘要里已经有这一节时，**在它上面追加或修订，不许简化或省略**：
- 目标与当前进度
- 已经拍板的决定与理由（含被否掉的方案）
- 硬约束与口径（谁定的、什么时候）
- 关键 file:line / 命令 / 数字 / 报错原文（标识符原样保留，它们之后要被搜索到）
- 还没解决的问题

## 最近事件（时间序，可以短）
这一段里发生的事：读过什么、改了什么、跑出什么、踩了什么坑。

不要加入原文里没有的信息，不要评价，不要写成"我建议"。
用紧凑的条目写，尽量写满 ${maxChars} 字符（宁可长一点，不要漏）。`;
}

/** 摘要短于这个长度就不算数，退回机械提取。 */
export const MIN_DIGEST_CHARS = 40;

/**
 * 压缩后希望留在上下文里的最近对话量（token）：窗口的 5%，不低于 MIN_KEEP_TOKENS。
 *
 * 这里曾经有个绝对值上限 8000（按 128k 窗口定的）。窗口换成 1M 之后，它就成了"只留 0.8%"：
 * 2026-10-15 实测，一次压缩把 14,192,101 字节的原文换成 1467 字的摘要 + 8k token 的尾巴 ——
 * 用户的原话是「压缩的是不是太狠了」。现在比例跟着窗口走，小窗口（≤160k）的取值逐字节不变。
 */
export const KEEP_WINDOW_SHARE = 0.05;
export const MIN_KEEP_TOKENS = 4_000;

/**
 * 压缩摘要那条消息的开头。导出成常量是因为**分类账要用它**：一眼看出"这一条是摘要，不是对话"，
 * 比按长度或角色去猜可靠 —— 摘要恰好也是 user 角色。
 */
export const DIGEST_MARK = '[压缩记录]';

/** 一条已经冻结的压缩记录。落盘在会话目录里，重启后复用。 */
/** 一份被折叠原文的索引条目（冻结在摘要里，让模型永远知道哪段在哪）。 */
export interface CompactedArchive {
  /** 工作区相对路径（`fs_read` / `grep` 直接可用）。 */
  path: string;
  /** 这份归档覆盖了多少条消息。 */
  entries: number;
  /** 覆盖的历史下标范围（含两端）。 */
  from: number;
  to: number;
  /** 一句话主题（取自这段里第一条用户消息的开头）。 */
  topic: string;
}

export interface CompactionState {
  v: 1;
  /**
   * 摘要覆盖了历史里从 0 开始的多少条消息。它**同时就是切点下标**（`head = history.slice(0, covered)`），
   * 所以恢复时先用它定位、再退回指纹匹配 —— 见 `compactionCut()` 里为什么是这个顺序。
   */
  covered: number;
  /** 压掉的是哪一段（0 … coveredTo）、压的那一刻还留了多少条 —— 供"压缩日志"读。 */
  coveredFrom?: number;
  /**
   * 地图引用块（压缩时算一次、随记录冻结）：被折叠段涉及的文件 + 地图里的一句话标签。
   * 与 anchors 分开：anchors 是"原文里真的出现过的串"，标签不来自原文，混一起会让抬头变成假话。
   */
  mapRefs?: string;
  /**
   * 归档索引（最多留最近 6 份，越新越靠后）。
   *
   * 用户 2026-11-07：被压掉的原文能 fs_read 回去，但模型不知道**哪一份**里有它要找的东西。
   * 把"路径 + 条数 + 下标范围 + 一句话主题"冻结进摘要，检索才有入口——否则路径只在
   * 压缩那一刻出现过一次，下一次压缩就没了。
   */
  archives?: CompactedArchive[];

  /** 被折叠那一段里「像该记住的」候选（压缩时算一次、冻在这里随记录落盘；digestMessage 只印不重算）。 */
  kbCandidates?: KbCandidate[];
  coveredTo?: number;
  keptCount?: number;
  /**
   * 摘要后面第一条消息的指纹。
   *
   * 存指纹而不是只存下标：下标是**相对**的。会话从盘上恢复时 `setHistory()` 会跑一遍
   * `repairApiMessages()`，它可能丢掉不合法的行，于是同一个下标指向了另一条消息。指纹让"边界
   * 是否还对得上"变成一个可判定的问题 —— 对不上就不复用这份摘要，而不是把摘要套在错误的边界上。
   */
  nextFingerprint: string;
  /** 冻结的摘要正文。这一串之后每轮原样重发，不再重算。 */
  digest: string;
  /**
   * **第一份**摘要（逐字保留，永不改写）。
   *
   * 用户 2026-11-07 指出：反复压缩时，新摘要概括的是"上一份摘要所说的事件"，项目记忆逐轮衰减；
   * 一个插曲导致压缩，就可能把整个项目背景洗掉。所以最早那份认知要像化石一样留在这里，
   * 每次照抄进抬头 —— 它的长度是几十到几百字符，比"丢失项目记忆"便宜得多。
   */
  firstDigest?: string;
  /** 摘要哪来的。要显示给用户 —— 机械摘要不该看起来像模型总结。 */
  source: 'model' | 'extractive';
  /**
   * 被折叠的那一段原文落在哪（工作区相对路径）。null / 缺省 = 没能落盘。
   *
   * 有了它，压缩就不再等于"永久丢失"：摘要抬头把路径写给模型，具体某一行的输出、某条报错原文
   * 都能用 `fs_read` 按需取回。`tool-output.ts` 对超预算的工具结果早就在这么做了（存盘 + 注解
   * 给路径），压缩这一层此前缺的正是同一个保证。
   */
  sourcePath?: string | null;
  /**
   * 可以拿来把这一段找回来的串（`retrievalAnchors`）。和摘要一样**冻结**：算一次、写进状态、之后
   * 逐字节重发。空数组与缺省都是"没抽出可用的锚点"，抬头就不印那一行（印一个空表比不印更坏）。
   */
  anchors?: string[];
  /** ISO 时间。 */
  at: string;
  /** 触发原因（阈值 / 模型端溢出 / 手动），进状态行与日志。 */
  reason: string;
  /** 压缩前后估算的提示词 token，用来对账"这次救援省了多少"。 */
  beforeTokens: number;
  afterTokens: number;
  /**
   * 压缩之后那一**次**请求实际付掉的未命中（缓存未命中）token 数。
   *
   * 这是这次压缩真正的代价：摘要改了前缀，从改的那一点起，整段前缀要按未命中价重算一次。数字来自
   * provider 报回来的 usage（`cache_miss_tokens`），不是我们估的 —— 估出来的代价没有说服力。
   * `null` = 还没量到（provider 不报缓存拆分，或者还没发出压缩后的第一个请求）。
   */
  paidTokens?: number | null;
  /** 压缩之后到下一次压缩之间，一共发了几次请求（省下的量按"每次请求都省"累计）。 */
  rounds?: number;
}

export interface TokenEstimate {
  chars: number;
  tokens: number;
}

const charsOf = (v: unknown): number => (typeof v === 'string' ? v.length : 0);

/** 一条消息里所有占 token 的文本体量（不含图片字节 —— 图片按路径发送，见 `chat()`）。 */
export function messageChars(msg: LLMMessage): number {
  let n = charsOf(msg.content) + charsOf(msg.tool_call_id);
  if (msg.reasoning) n += charsOf(msg.reasoning);
  for (const tc of msg.tool_calls ?? []) {
    n += charsOf(tc.function?.name) + charsOf(tc.function?.arguments);
  }
  return n;
}

/**
 * 字符 → token。
 *
 * `charsPerToken` 默认是先验常量（3.47，实测值），但**这个数字可以按真实用量校准**
 * （`calibrateCharsPerToken`）：换模型或换分词器就会变，而它是"什么时候压"的唯一输入。一个偏小
 * 的换算比会算出偏大的 token 数 —— 也就是压得偏早，安全但白花钱；反过来就会撞墙。
 */
export function estimateTokens(chars: number, charsPerToken = CHARS_PER_TOKEN): number {
  const ratio = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : CHARS_PER_TOKEN;
  return Math.ceil(Math.max(0, chars) / ratio);
}

/**
 * 用真实用量把"字符 → token"的换算比校回来。
 *
 * 3.47 是一次实测的常量（docs/context-and-caching.md），文档里原本写着"换模型或换分词器要人工重
 * 测"。这个仓库已经有更好的东西：每轮请求的 usage 里就有模型报回来的真实 `prompt_tokens`
 * （run trace 的 `request` 事件也在记它），而我们**完全知道自己发了多少字符**。两者一比就是这一次
 * 的换算比 —— 于是这件事从"人工重测"变成"自己量、自己记"。
 *
 * 三条纪律：
 *   1. **样本不足就不动**（少于 `minSamples` 用先验）：单次请求的取整误差在 1% 量级，样本少时中位数
 *      本身不可信。
 *   2. **夹紧 [2.5, 5.0]**：落在这个区间之外的换算比几乎一定是采样出了错（把别的请求的 tokens 记到
 *      了这一条上），而一个荒唐的换算比会让整套阈值失控。
 *   3. 取**中位数**而不是均值：一次异常样本不该把换算比整体拉走。
 */
export function calibrateCharsPerToken(
  samples: readonly number[],
  prior = CHARS_PER_TOKEN,
  minSamples = 3,
): number {
  const ok = samples.filter((n) => Number.isFinite(n) && n > 0);
  if (ok.length < minSamples) return prior;
  const sorted = [...ok].sort((a, b) => a - b);
  const mid = sorted.length % 2 === 1
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return Math.min(5, Math.max(2.5, Number(mid.toFixed(3))));
}

/**
 * 一次请求的估算大小。
 *
 * `overheadChars` 是系统提示词 + 工具表：它们不在 messages 里，但和消息**一起**决定这次请求会
 * 不会被拒。漏掉它们会让估算系统性偏小，而偏小的方向正好是"该压的时候不压" —— 实测这两项
 * 12.8k tokens 量级（40k 窗口的三分之一），不是可以忽略的零头。
 */
export function estimateRequest(
  messages: readonly LLMMessage[],
  overheadChars = 0,
  charsPerToken = CHARS_PER_TOKEN,
): TokenEstimate {
  let chars = overheadChars;
  for (const m of messages) chars += messageChars(m);
  return { chars, tokens: estimateTokens(chars, charsPerToken) };
}

/** 一条消息的指纹：角色 + 开头一段 + 首个工具名。改一个字符就变，所以能认出"边界那条换了"。 */
export function fingerprint(msg: LLMMessage | undefined): string {
  if (!msg) return '';
  const head = typeof msg.content === 'string' ? msg.content.slice(0, 160) : '';
  const firstCall = msg.tool_calls?.[0]?.function?.name ?? '';
  return `${msg.role}:${head}:${firstCall}`;
}

/**
 * 这一条错误是不是"提示词太长"。
 *
 * 分类错的两个方向代价不对称，所以这里既要求**命中溢出的说法**，又要求**不是限流/超时**：
 *
 *   - 把溢出当普通错误 → 重试一模一样的请求 → 必然再失败一次，然后 `failTurn` 把会话判死。
 *     这正是用户报的问题。
 *   - 把限流当溢出 → 白白压一次上下文（一次全价缓存未命中 + 丢掉细节），而限流本身重试就好。
 *
 * 只认消息文本而不认状态码：这条路径要能兜住"猜的窗口不对"，而各家对 400/413/422 的用法并不
 * 统一，文本反而是最稳定的那一半。中英文都认，因为服务端文案不归我们管。
 */
export function isContextOverflowError(err: unknown): boolean {
  const text = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  if (!text) return false;
  // 反例优先：限流/超时/鉴权有自己的处理路径，别把它们拉进压缩。
  if (/rate ?limit|too many requests|429|quota|timed? ?out|econnreset|enotfound|unauthor|invalid api key|401|403/.test(text)) {
    return false;
  }
  return [
    /context[_ -]?length[_ -]?(exceeded|limit|error)/,
    /maximum context length/,
    /context window/,
    /reduce the length of the (messages|prompt)/,
    /prompt is too long/,
    /(input|prompt|messages?) (is )?too (long|large|big)/,
    /too many tokens/,
    /tokens in your (prompt|message|request)/,
    /exceeds? (the )?(maximum |model'?s )?(context|token|input)/,
    /*
     * 中文的语序有两种，各写一条：服务端要么说"上下文长度超出上限"（描述语在前），要么说
     * "超出模型窗口"（描述语在后）。只写后者会漏掉第一批 —— 而漏掉的后果正是用户报的那个问题：
     * 会话一到上限就不可用。
     */
    /(上下文|提示词|输入|对话).{0,8}(超出|超过|超长|过长|太大)/,
    /(超出|超过).{0,6}(上下文|长度|窗口|上限)/,
  ].some((re) => re.test(text));
}

/** 压缩后要保留的最近对话量（token）。`keepScale` 让"压过一次还是超"的那一次保留更少。 */
export function keepTokensFor(windowTokens: number, keepScale = 1): number {
  const base = Math.max(MIN_KEEP_TOKENS, Math.round(windowTokens * KEEP_WINDOW_SHARE));
  return Math.max(MIN_KEEP_TOKENS / 2, Math.round(base * keepScale));
}

/**
 * 溢出兜底要保留多少 token —— **绝对值 10k**（第二次 5k）。
 *
 * 数值是用户定的（2026-11-22）：「模型报超出长度拒绝才压缩到 10k，本地不判断」。
 * 之前按窗口比例算（先 40%、后 50%）试过两版，问题是：比例的分母是窗口，而窗口本身是猜的/填的，
 * 于是"折完还剩多少"跟着一个不可靠的数走。绝对量没有这个问题 —— 10k 在任何窗口下都装得下，
 * 而且触发条件仍然只有一个：**模型端自己拒绝了**。
 *
 * 与 `keepTokensFor` 的区别：那条是"压缩后保留的最近对话量"（窗口的 5%，夹 4k–8k，给手动压用）；
 * 这条是溢出兜底的固定尾巴。
 */
export const OVERFLOW_KEEP_FLOOR = 30_000;

/**
 * 保留量还要跟着窗口长一点：窗口大到 1M 以上时，30k 只占 3%，尾巴会短到"模型刚说完就忘"。
 * 3% 这个系数是保守取的 —— 它只在**超大窗口**上生效，小窗口一律走 30k 地板。
 */
export const OVERFLOW_KEEP_SHARE = 0.03;

/**
 * 这一次溢出兜底要保留多少 token：**30k 起**，随窗口线性长到 3%，第二次减半（至少 15k）。
 *
 * 用户 2026-11-22 的口径变化记在这里，免得下一个改的人又猜：
 *   先定 40%（按窗口比例）→ 改 50% → 改「绝对 10k」→ **最终"30k 起"**。
 * 最后这一版的意思：10k 太狠（早期上下文几乎全丢），窗口一半太浪费（模型端明明刚拒绝过，
 * 说明慢的是这一侧的容量，不是尾巴的价值）。
 */
/** 保留量不得低于此值：再小摘要本身就把窗口填满了。 */
export const OVERFLOW_KEEP_MIN = 2_000;

/**
 * 保留量还必须**随窗口收缩**：30k 地板只对够大的窗口成立。
 *
 * 2026-11-27 的回归：40k 窗口下 keep=30k，30k 尾巴 + 摘要 + 系统提示词 + 工具表 > 40k，
 * 压完 40,073，救援必然失败（check:offline 那条红就是这么来的）。
 * 口径演变：40% 比例 → 50% 比例 → 绝对 10k → 30k 起 → **30k 起且不超过窗口一半（2026-11-28）**。
 */
export const OVERFLOW_KEEP_CAP_SHARE = 0.5;

export function overflowKeepTokens(windowTokens: number, attempt = 1): number {
  const win = Math.max(0, windowTokens);
  const base = Math.max(OVERFLOW_KEEP_FLOOR, Math.round(win * OVERFLOW_KEEP_SHARE));
  /* 后一道约束才是硬的：小窗口下窗口的一半比地板更小。 */
  const capped = Math.min(base, Math.round(win * OVERFLOW_KEEP_CAP_SHARE));
  const keep = Math.max(OVERFLOW_KEEP_MIN, capped);
  return attempt > 1 ? Math.max(OVERFLOW_KEEP_MIN, Math.round(keep / 2)) : keep;
}

/**
 * 切点选在哪儿：返回切点下标 `cut`，即将被摘要的是 `history.slice(0, cut)`，保留的是 `history.slice(cut)`。
 *
 * **切点必须落在 assistant 消息上**，这不是审美问题，是接口约束：摘要以 user 角色插进去
 * （见 `digestMessage`），而 Anthropic 的 messages 要求首条非系统消息是 user 且 user/assistant
 * 交替（`anthropic.ts` 直接透传，不做合并）。切在一条 user 消息上会得到连续两条 user，请求当场
 * 不合法 —— 那正好是"救援代码自己把会话弄坏了"。切在 assistant 上还顺带保证 `tool_calls` 与
 * 它的结果不被切开。
 *
 * 目标是保留最近 `keepTokens` 量级：从尾部往前累加到达标的位置之后，**向前**找最近的 assistant
 * （尾巴比目标小一点，安全方向）。这一段里找不到 assistant（末尾是一串工具结果和用户消息）时
 * 才往回找最后一个 assistant（尾巴略大于目标，但仍是合法边界）。
 *
 * 返回 -1 表示"这次切不动"：历史太短、或者压根没有可用的边界。调用方要如实说压不动，不能假装压过。
 */
export function chooseCutIndex(history: readonly LLMMessage[], keepTokens: number): number {
  // 太少的一条历史没有可摘要的东西，硬切等于把仅有的上下文也换成摘要。
  if (history.length < 4) return -1;
  let acc = 0;
  let i = history.length - 1;
  for (; i >= 0; i--) {
    acc += messageChars(history[i]);
    if (estimateTokens(acc) >= keepTokens) break;
  }
  for (let j = Math.max(1, i); j < history.length; j++) {
    if (history[j].role === 'assistant') return j;
  }
  for (let j = Math.min(i, history.length) - 1; j >= 1; j--) {
    if (history[j].role === 'assistant') return j;
  }
  return -1;
}

/** 把要被摘要的那一段渲染成文本，供模型或机械提取使用。有界，确定性。 */
export function digestSourceText(head: readonly LLMMessage[], maxChars = DIGEST_SOURCE_MAX_CHARS): string {
  const lines: string[] = [];
  let used = 0;
  for (const m of head) {
    const body = typeof m.content === 'string' ? m.content : '';
    const label = m.role === 'tool' ? `工具结果(${m.name ?? 'tool'})` : m.role;
    const calls = m.tool_calls?.length
      ? ` [调用 ${m.tool_calls.map((tc) => tc.function?.name ?? '?').join(', ')}]`
      : '';
    const line = `${label}${calls}: ${body}`;
    if (used + line.length > maxChars) {
      lines.push(`${label}${calls}: ${body.slice(0, Math.max(0, maxChars - used))}…`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * 机械摘要：模型写不出来时的兜底。
 *
 * 有意做成**确定性的**（同样的输入给同样的字节）：它会被冻结进前缀，而后缀每轮都在变，所以
 * "差不多就行"的随机摘要等于每题改一次前缀。它也不假装是模型总结 —— `source` 会写进抬头，
 * 用户在界面上看得出这一份是机械折叠的。
 *
 * 逐条列角色的写法是刻意的：这一份要在模型看不见原文之后替原文说话，"谁说了什么、有哪些工具
 * 调用"比浓缩成一段话更不容易骗人。图片不进摘要（无法文本化），抬头里点名了这一点。
 */
export function summarizeExtractively(head: readonly LLMMessage[], maxChars = DIGEST_MAX_CHARS): string {
  const out: string[] = [];
  let used = 0;
  for (const [idx, m] of head.entries()) {
    const body = (typeof m.content === 'string' ? m.content : '').replace(/\s+/g, ' ').trim();
    const calls = m.tool_calls?.length
      ? `[调用 ${m.tool_calls.map((tc) => tc.function?.name ?? '?').join(', ')}] `
      : '';
    const line = `${idx + 1}. ${m.role === 'tool' ? '工具结果' : m.role}：${calls}${body.slice(0, 400)}`;
    if (used + line.length > maxChars) {
      out.push(`…（还有 ${head.length - idx} 条更早的记录未列入）`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n');
}

/**
 * 机械摘录：**用户说过的每一句各留一段原文**。
 *
 * 摘要（模型写的）是叙事性的，具体的事实 —— 编号、暗号、路径、数字 —— 会在改写里被抹平。这不是猜的，
 * 是量出来的：8 条"记住这一条：KEY-n 是 ALPHA-nnnn"分散埋在填充里，压过一次之后**模型摘要里一条都没
 * 保住**（0/8），答复里只活下来平均 2/8（`scripts/context-survival-probe.mjs`，deepseek-flash）。
 *
 * 所以这里不猜"哪一条重要"，只用一条**结构性**的规则：用户说过的话是这个会话里唯一不可再生的东西
 * （助手与工具的输出都能重跑、能再读，用户的要求不能）。每人留一段开头，就有机会把事实留下。
 *
 * 有界：最多 `maxRows` 条、每条 `perRow` 字符 —— 摘要是新前缀的一部分，它自己不能长成新的问题。
 */
export function userLinesExcerpt(head: readonly LLMMessage[], perRow = 120, maxChars = 2400): string {
  const users = head.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
  if (!users.length) return '';
  /*
   * **每人留一小段，不做取样。**
   *
   * 第一版是按"每 N 条挑一条"来控体积，实测直接失效：事实与长填充在真实序列里交错、还有重复，隔一条
   * 挑一条挑到的全是填充 —— 摘要里只带进了 4 条事实里的 1 条。而这一段的全部意义就是"用户说过的每句话
   * 都别丢"，所以宁可每人只留 120 字符，也不漏人；真的还是超了就在末尾说清漏了几条（不装作完整）。
   */
  const out: string[] = [];
  let used = 0;
  let included = 0;
  for (const m of users) {
    const line = `- ${String(m.content).replace(/\s+/g, ' ').trim().slice(0, perRow)}`;
    if (used + line.length + 1 > maxChars) break;
    out.push(line);
    used += line.length + 1;
    included += 1;
  }
  if (included < users.length) out.push(`…（另有 ${users.length - included} 条用户消息未列入）`);
  return out.join('\n');
}

/** 粘进请求的那条摘要消息。**角色是 user**：见 `chooseCutIndex()` 里关于交替的说明。 */
/**
 * 把一次压缩的摘要落成一条 KB 记忆（用户 2026-11-07 的 C 项）。
 *
 * 为什么值得：归档文件会被清、上下文会全丢，而"当时定了什么"应该在记忆库里留一条可检索的路由。
 * 为什么默认关（`SHE_DIGEST_TO_KB=1` 才写）：往 KB 写节点不可逆（要 retire 才撤），
 * 而"这条摘要值不值得进库"目前只有模型能判 —— 与仓库既有纪律一致（候选只打印，由模型决定写不写）。
 *
 * 三条硬要求，都是被真事故逼出来的：
 *   1. **同会话只建一个组**：`createGroup` 没有去重，重复压缩会造出一堆同名组（树的碎片化就是这么来的）；
 *   2. **失败不许影响压缩**：压缩是保命动作，写库只是附赠；出错就返回 wrote:false，绝不向上抛；
 *   3. **标题带日期与主题**：检索键要能被搜到，`2026-11-07 · 切点必须落在 assistant 上` 比 `压缩摘要` 有用得多。
 */
export interface CompactionKbSink {
  getAllGroups(): Array<{ id: string; name: string; parentGroupId?: string | null }>;
  createGroup(name: string, parentId?: string): { id: string };
  addMemoryMaintained(groupId: string, kind: string, title: string, content: string, metadata?: Record<string, unknown>): unknown;
}

export function writeDigestToKb(
  sink: CompactionKbSink,
  sessionId: string,
  state: { digest: string; at: string; covered: number; source: 'model' | 'extractive'; firstDigest?: string },
): { wrote: boolean; reason?: string } {
  const digest = String(state.digest ?? '').trim();
  if (!digest) return { wrote: false, reason: '摘要为空' };

  // 主题 = 摘要里第一行有内容的文字（去掉 markdown 标记），截 60 字。
  const plainLines = digest.split(/\r?\n/).map((l) => l.replace(/^[\s*\-]+/, '').trim()).filter((l) => l.length > 0);
  const firstLine = plainLines.find((l) => !l.startsWith('#')) ?? plainLines[0] ?? '压缩摘要';
  const topic = firstLine.slice(0, 60);
  const day = String(state.at).slice(0, 10);

  try {
    const groupName = `sessions/${sessionId}/compactions`;
    const existing = sink.getAllGroups().find((g) => g.name === groupName && !g.parentGroupId);
    const groupId = existing?.id ?? sink.createGroup(groupName).id;
    sink.addMemoryMaintained(
      groupId,
      'fact',
      `${day} · ${topic}`,
      digest,
      { kind: 'compaction', at: state.at, covered: state.covered, digestSource: state.source, hasEarlyMemory: Boolean(state.firstDigest) },
    );
    return { wrote: true };
  } catch (err) {
    return { wrote: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
export function digestMessage(
  state: Pick<CompactionState, 'digest' | 'covered' | 'source' | 'at' | 'sourcePath' | 'anchors' | 'kbCandidates' | 'mapRefs' | 'firstDigest' | 'archives'>,
): LLMMessage {
  const who = state.source === 'model' ? '模型总结' : '机械折叠';
  /*
   * 抬头必须**一次写成、之后逐字节不变**（它在新前缀里）：所以路径只在压缩那一刻算一次，写进
   * state 落盘，之后每轮原样重发。落盘失败时说的是"不在摘要里"（弱化到原来的说法），而不是给一个
   * 读不到的路径 —— 指向不存在的东西比不说更坏。
   */
  const where = state.sourcePath
    ? `被折叠的 ${state.covered} 条**原文**已存到 ${state.sourcePath}（用 fs_read 加 startLine/endLine 分段读，不要为了看全量重跑整段对话）。`
    : '图片与工具输出的完整原文不在摘要里，需要时可以让工具重新取一次。';
  /*
   * 锚点只在**抽到了**的时候才印。空表被印成"可以用这些找：（）"是在暗示有线索，而实际什么都没有；
   * 一条列得出来的锚点则是一条真的能干的事（grep 它、fs_read 它、kb_query 它）。
   */
  /*
   * 锚点**只在原文真的落了盘**时才印：它们的存在意义是"按这个串去那个文件里找"，没有那个文件，
   * 一串串锚点就只是装饰（而装饰会被读成线索）。落盘失败时抬头退回上一句"原文不在摘要里"。
   */
  const anchors = state.sourcePath && state.anchors?.length
    ? `\n要找细节时，这些串在原文里真的出现过：${state.anchors.map((a) => `\`${a}\``).join('、')}`
      + (state.anchors.some((a) => a.includes('/')) ? '（带路径的可以直接 kb_query 按组查）。' : '。')
    : '';
  /*
   * 候选块：**只在抽到了才印**（同锚点那条纪律 —— 空表会被读成"有线索"）。
   * 它说的是"这几行现在只活在这份摘要与原文里"，并要求先查证再补记 —— 不替模型写库，
   * 因为自动写进 KB 是不可逆的（要 retire 才能撤），而"该不该记"只有模型看着上下文能判。
   */
  /*
   * 早期记忆：第一份摘要原样照抄（不参与本轮概括）。
   * 只在"它确实和当前摘要不同"时印，否则同一段话会出现两遍。
   */
  const early = state.firstDigest && state.firstDigest.trim() && state.firstDigest.trim() !== state.digest.trim()
    ? `\n\n## 早期记忆（第一份摘要，逐字保留，不要改写）\n${state.firstDigest}`
    : '';

  /*
   * 归档索引：只在有条目时印。写清"哪一份、多少条、什么主题"，检索才有入口。
   */
  const archiveIndex = state.archives?.length
    ? '\n\n归档索引（原文都在，按需 fs_read / grep；不要为了看全量重跑对话）：'
      + state.archives.map((a) => `\n- ${a.path} · ${a.entries} 条（第 ${a.from}–${a.to} 条）· ${a.topic}`).join('')
    : '';

  const harvest = state.kbCandidates?.length
    ? `\n\n另外：被折叠的那一段里，下面这几行看着是"该记住的"（决定 / 约定 / 踩坑 / 环境），`
      + `现在只活在这份摘要与原文里。请**先逐条 \`kb_query\` 查证**，查不到的用 \`kb_upsert\` 补记`
      + `（一条一个节点，写清出处与出处那条的下标）：\n`
      + state.kbCandidates
        .map((c) => `- [${c.why} · 第 ${c.at + 1} 条 ${c.role}] ${c.title}`)
        .join('\n')
    : '';
  return {
    role: 'user',
    content:
      `[压缩记录] 本次对话较早的 ${state.covered} 条记录因为上下文接近模型上限，已被压缩成下面这份摘要`
      + `（${who}，${state.at}）。${where}${anchors}${archiveIndex}\n\n`
      + early
      + harvest
      + (state.mapRefs ? `\n\n${state.mapRefs}` : '')
      + state.digest,
  };
}

/**
 * 请求的 token 花在哪儿了 —— 分类账。
 *
 * 对齐 Cursor 的上下文分类账（`cursor.com/docs/agent/prompting`）：「点开上下文环，按类别看总量」。
 * 差别是它的分类里有规则的技能/MCP/子代理目录，那些在本仓库是**系统提示词的一部分**，所以这里
 * 归到 `system` 一类里（而不是假装能分开：分开的代价是另一套注入记账，收益只是面板上多一行）。
 *
 * 为什么值得有：`usedTokens` 只回答"还有多远"，而"是谁吃掉的"才是下一步该动的地方 ——
 * 摘要压了、工具结果却没长，和反过来，是两种完全不同的病。
 *
 * 各类之和与 `total` 允许有**每个类别 1 token 的取整差**：每类各自向上取整，合起来可能比总量多
 * 几 token。判据按这个容差比，而不是假装它们必然相等。
 */
export interface ContextBreakdown {
  /** 系统提示词（本仓库里含规则、技能索引、知识库提示、自评块）。 */
  system: number;
  /** 工具表的 JSON schema。它不在 messages 里，但每次请求都要付。 */
  tools: number;
  /** 已冻结的压缩摘要（`DIGEST_MARK` 那一条）。 */
  digest: number;
  /** 工具结果（role=tool）。 */
  toolResults: number;
  /** 对话正文：user / assistant 的文本与推理，不含工具结果与摘要。 */
  conversation: number;
  /** 合计。 */
  total: number;
}

export function breakdownRequest(
  messages: readonly LLMMessage[],
  toolTableChars = 0,
  charsPerToken = CHARS_PER_TOKEN,
): ContextBreakdown {
  let systemChars = 0;
  let digestChars = 0;
  let toolResultChars = 0;
  let conversationChars = 0;
  for (const m of messages) {
    const n = messageChars(m);
    if (m.role === 'system') systemChars += n;
    else if (m.role === 'tool') toolResultChars += n;
    else if (typeof m.content === 'string' && m.content.startsWith(DIGEST_MARK)) digestChars += n;
    else conversationChars += n;
  }
  const totalChars = systemChars + toolTableChars + digestChars + toolResultChars + conversationChars;
  return {
    system: estimateTokens(systemChars, charsPerToken),
    tools: estimateTokens(toolTableChars, charsPerToken),
    digest: estimateTokens(digestChars, charsPerToken),
    toolResults: estimateTokens(toolResultChars, charsPerToken),
    conversation: estimateTokens(conversationChars, charsPerToken),
    total: estimateTokens(totalChars, charsPerToken),
  };
}

/**
 * 从被折叠的那一段里抽出"能把它找回来"的锚点。
 *
 * 摘要是有损的，而模型之后要的多半是一个**具体的东西**："刚才那条报错原文"、"我改过哪个文件"、
 * "那次 shell 到底跑了什么"、"哪个知识库组"。给它一串**原文里真的出现过**的串，加上抬头里那个
 * 原文路径，它就能用 grep / fs_read 精确取回 —— 这比再写一段更细的摘要便宜得多，也不会骗人。
 *
 * 四类，都是本仓库自己长出来的东西：文件路径（取回的第一入口）、命令的第一个词（"跑过什么"按可执行
 * 名找就够）、报错与失败标记（下一轮最常要的原文）、知识库组路径（可以直接 kb_query 按组查）。
 *
 * 确定性：同样的段给同样的列表（按出现次数降序；同频次时**较晚出现的优先** —— 折叠点之前的最后
 * 几条，最可能就是下一步要引用的东西；最后按字典序兜底）—— 摘要要冻结进前缀，一个每次重排的锚点表
 * 等于每轮改前缀。
 */
/** 一条「该记住的」候选：在被折叠那一段里的位置 + 一行摘要 + 为什么被挑中。 */
export interface KbCandidate {
  /** 在被折叠的那一段里的下标（0 起），用来回原文核对。 */
  at: number;
  role: string;
  title: string;
  /** 命中了哪几类标记（决定 / 约定 / 踩坑 / 环境）。 */
  why: string;
}

/**
 * 词表刻意短：宁可漏，也不要噪声。压缩记录里塞一堆误报，模型就会连真的那条一起忽略。
 * 四类对应"丢了最疼"的东西：决定（会反复用到）、约定（下次必须照做）、踩坑（会再踩）、
 * 环境（端口 / 路径 / 命令，重查成本高）。
 */
const KB_MARKERS: Array<[RegExp, string]> = [
  [/决定|结论|定下来|就这么办/, '决定'],
  [/约定|规范|一律|必须|不要|禁止|口径|规则/, '约定'],
  [/踩坑|坑|注意|小心|别再/, '踩坑'],
  [/端口|路径|默认|环境变量|目录|命令/, '环境'],
];

/**
 * 从被折叠的那一段里挑出"该记住的"候选。
 *
 * 取舍写在代码里，而不是让模型猜：结构化正文（工具回执那种 JSON）是**数据**不是结论，先排除；
 * 太短的（"好的""收到"）排除；同一条只留一份；有上限 —— 候选块是要被模型读的，不是归档。
 * 排序用「命中类别数 × 100 + 下标」：越靠后说的越可能是当前口径，同分时后出现的优先。
 */
export function kbCandidates(history: readonly LLMMessage[], limit = 6): KbCandidate[] {
  const scored: Array<{ at: number; role: string; title: string; why: string; score: number }> = [];
  history.forEach((m, at) => {
    const content = String(m.content ?? '').trim();
    if (!content) return;
    // 结构化正文是数据，不是"该记住的"。
    if (content.startsWith('{') || content.startsWith('[')) return;
    const hits = KB_MARKERS.filter(([re]) => re.test(content)).map(([, name]) => name);
    if (!hits.length) return;
    const title = content.replace(/\s+/g, ' ').trim();
    if (title.length < 12) return;
    scored.push({
      at, role: m.role, title: title.slice(0, 120), why: [...new Set(hits)].join('/'),
      score: hits.length * 100 + at,
    });
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .sort((a, b) => a.at - b.at)
    .map(({ at, role, title, why }) => ({ at, role, title, why }));
}

export function retrievalAnchors(head: readonly LLMMessage[], max = 10): string[] {
  const seen = new Map<string, { n: number; at: number }>();
  const bump = (raw: unknown, at: number) => {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (s.length < 3 || s.length > 120) return;
    const cur = seen.get(s);
    if (cur) cur.n += 1;
    else seen.set(s, { n: 1, at });
  };
  const EXT = /^[A-Za-z0-9]{1,8}$/;
  const KNOWN = new Set(['ts', 'tsx', 'js', 'mjs', 'cjs', 'json', 'md', 'yml', 'yaml', 'css', 'html', 'py', 'sh', 'bat', 'ps1', 'toml', 'env', 'txt', 'sqlite', 'csv', 'log']);
  head.forEach((m, i) => {
    const text = typeof m.content === 'string' ? m.content : '';
    for (const mt of text.matchAll(/(?:^|[\s("'`\[\]])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,8})/g)) bump(mt[1], i);
    for (const mt of text.matchAll(/(?:^|[\s("'\`])[\w@-]+\.([A-Za-z0-9]{1,8})\b/g)) {
      if (KNOWN.has(mt[1].toLowerCase())) bump(mt[0].trim().replace(/^[\s("'\`]/, ''), i);
    }
    for (const mt of text.matchAll(/(?:Error:|DENIED:|exit code: \d+|FAIL\b|failed:)/g)) bump(mt[0], i);
    for (const tc of m.tool_calls ?? []) {
      const name = tc.function?.name ?? '';
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>; } catch { args = {}; }
      if (name.startsWith('shell')) {
        const cmd = typeof args.command === 'string' ? args.command.trim().split(/\s+/)[0] : '';
        if (cmd && EXT.test(cmd)) bump(cmd, i);
      }
      if (typeof args.groupName === 'string' && args.groupName.includes('/')) bump(args.groupName, i);
    }
  });
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...seen.entries()]
    .sort((a, b) => (b[1].n - a[1].n) || (b[1].at - a[1].at) || byText(a[0], b[0]))
    .slice(0, max)
    .map(([s]) => s);
}

/**
 * 只留下**在原文里真的找得到**的锚点。
 *
 * 锚点表印在摘要抬头里，而那句话是在说"这些串在原文里出现过" —— 那就得真的是这样。核对一遍的
 * 成本是内存里一次 `includes`，收益是这张表不会被读成"线索"却指不到任何东西：索引不许撒谎。
 *
 * 落盘失败时调用方根本不会调它（没有原文可核对，抬头也就不印锚点表）。
 */
export function anchorsIn(text: string, anchors: readonly string[]): string[] {
  if (!text || !anchors.length) return [];
  return anchors.filter((a) => a.length >= 3 && text.includes(a));
}

/**
 * 一条工具结果这一刻允许带进上下文多少字符 —— 按**还剩多少余量**算，不是固定值。
 *
 * 固定 16k 的问题在天花板附近才显出来：一个 16k 字符的结果（≈4.6k token）在 40k 窗口下是九分之一，
 * 在"还剩两千 token"时它就是压死骆驼的那一根 —— 而它到达的那一刻正好是**唯一**能裁它的时刻（裁在
 * 更晚就等于改前缀，见 tool-output.ts）。
 *
 * 规则一句话：**一条结果最多吃掉剩余余量的八分之一**，上限是原来的 16k 字符，下限 800 字符
 * （比这更小的话，命令日志连退出码行都放不下）。所以离天花板远时行为与以前完全一样（16k），近了才收紧。
 */
export function toolResultBudgetChars(usedTokens: number, windowTokens: number, charsPerToken = CHARS_PER_TOKEN): number {
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return TOOL_RESULT_CAP_CHARS;
  const remainingTokens = Math.max(0, windowTokens - Math.max(0, usedTokens));
  const remainingChars = remainingTokens * (Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : CHARS_PER_TOKEN);
  return Math.max(800, Math.min(TOOL_RESULT_CAP_CHARS, Math.floor(remainingChars / 8)));
}

/** 工具结果预算的上限（与 `tool-output.ts` 的 `TOOL_RESULT_CONTEXT_CHARS` 同一个数）。 */
export const TOOL_RESULT_CAP_CHARS = 16_000;

/**
 * 从"太长"的报文里把它自己说的上限读出来。
 *
 * 这是这套机制里唯一一处**能从一次失败里学到东西**的地方：窗口原本是按模型名猜的（可能错，实测
 * 这个端点的真实上限比表里大得多），而模型端的拒绝里通常写着真实数字
 * （`maximum context length is 65536 tokens`）。读到就存下来，之后按它算 —— **猜错一次，不必再猜**。
 *
 * 三条安全线，缺一条都会让这个"学习"变成新的故障源：
 *
 *   1. **只认点名了上下文的数字**。报文里还常有 `max_tokens`、请求 id、端口号。刻意**不**收
 *      "数字 + tokens" 这种泛匹配：`max_tokens: 4096` 完全符合它，而把窗口学成 4096 会让之后每次
 *      会话都在几千 token 处压缩。学不到（返回 undefined）是安全的，学错不是。
 *   2. **范围夹紧 [4096, 1000 万]**。0、1、负数、UUID 片段都不是窗口。
 *   3. 调用方负责"只收比当前更小的值"：比当前窗口还大的"上限"不可能拒掉这个请求，那是误读。
 */
export function windowFromOverflowError(err: unknown): number | undefined {
  const text = err instanceof Error ? err.message : String(err ?? '');
  if (!text) return undefined;
  const patterns = [
    /maximum\s+context\s+length\s*(?:is|of|:|=)?\s*([\d,._]{3,})/i,
    /context\s+length\s+(?:is|of)\s+([\d,._]{3,})/i,
    /context\s+window\s+(?:is|of|is limited to)\s+([\d,._]{3,})/i,
    /context\s+size\s+(?:is|of)\s+([\d,._]{3,})/i,
    /(?:上限|最多)[^\d]{0,10}([\d,._]{3,})/,
    /上下文[^\d]{0,12}([\d,._]{3,})/,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const n = Number(m[1].replace(/[,._]/g, ''));
    if (Number.isFinite(n) && n >= 4_096 && n <= 10_000_000) return Math.trunc(n);
  }
  return undefined;
}

/**
 * 这份冻结的压缩记录，现在还能用在哪个切点上。
 *
 * **先用 `covered`，再退回指纹匹配**，顺序不能反。只靠扫描会踩一个真实的坑：指纹是"角色 + 开头
 * 一段"，两条都以"好的"开头的 assistant 消息指纹必然相同，从头扫到的第一个匹配通常更早 —— 于是
 * 本该被折叠的一整段又进了请求（请求比压缩时更大），"压过一次就把阈值抬到 95%"也跟着失效，两轮
 * 之后又压一次，每轮都在改前缀。
 *
 * 退回匹配时取**离记录位置最近**的那一个，而不是第一个：下标漂移的原因是从盘上恢复时
 * `repairApiMessages()` 丢行，漂移是几行的量级，最近的匹配才是原来那条边界。
 *
 * 返回 -1 表示"这份记录用不上了"（历史变了、边界找不到了）：那就重新压一次，而不是把摘要套在
 * 错误的边界上。
 */
export function compactionCut(state: CompactionState | null, history: readonly LLMMessage[]): number {
  if (!state || state.covered < 1 || state.digest.length < MIN_DIGEST_CHARS) return -1;
  const isBoundary = (i: number): boolean => i >= 1 && i < history.length && history[i].role === 'assistant';
  if (isBoundary(state.covered) && fingerprint(history[state.covered]) === state.nextFingerprint) {
    return state.covered;
  }
  let best = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 1; i < history.length; i++) {
    if (history[i].role !== 'assistant') continue;
    if (fingerprint(history[i]) !== state.nextFingerprint) continue;
    const d = Math.abs(i - state.covered);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

/** 把压缩记录套到本次请求上：摘要 + 保留的那一段。没到阈值时调用方根本不会走到这里。 */
export function appliedMessages(
  history: readonly LLMMessage[],
  state: CompactionState | null,
  systemMessage: LLMMessage,
): { messages: LLMMessage[]; applied: boolean } {
  const cut = compactionCut(state, history);
  if (cut <= 0 || !state) return { messages: [systemMessage, ...history], applied: false };
  return { messages: [systemMessage, digestMessage(state), ...history.slice(cut)], applied: true };
}
