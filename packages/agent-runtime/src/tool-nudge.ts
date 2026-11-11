/*
 * 「工具存在但没人用」的补丁。
 *
 * 真实问题（2026-11-08 两次真机都撞到）：`propose_change` 装了、路径通了、单测过了，
 * 模型一次也没调过 —— 它在正文里写"建议把 X 改成 Y"，却没把这句话变成结构化提案。
 * 同样的事在别处也有：结论定了不建计划、说"上次好像"不查库、收尾不写交付报告。
 *
 * 根因不是模型笨，而是**工具表在提示开头、决定在回合末尾**：模型写结论时想不到还有个工具
 * 能把这条结论接住。工具提示（tool-hint.ts）按任务类型点名 2~3 个工具，解决的是"这一类活该用哪些"，
 * 解决不了"你刚刚那句话正好该用某个工具"。
 *
 * 这个模块补后者：读**模型刚写完的话**，如果话里出现了某个动作、而这一轮没用对应工具，
 * 就给一行提示。三个约束与 tool-hint 一致：
 *   1. 只追加在请求末尾，不改工具表（前缀缓存）；
 *   2. 点名之前先确认工具真的注册了（点一个不存在的工具比不点更糟）；
 *   3. 认不出来就不给 —— 闲聊轮加一行提示只会变成噪声。
 */

export interface NudgeInput {
  /** 模型这一轮写出来的话（没有就传空串）。 */
  text: string;
  /** 这一轮真的调用过的工具名。 */
  usedTools: readonly string[];
  /** 当前真的注册了的工具名。 */
  available: readonly string[];
}

interface Rule {
  /** 话里出现这些就算"想做这件事"。 */
  trigger: RegExp;
  /** 该用的工具：命中第一个已注册的就提示。 */
  tools: string[];
  hint: string;
}

const RULES: Rule[] = [
  {
    // "建议把 X 改成 Y" / "应该加一个" —— 只说不做
    trigger: /(建议|应该|应当|需要|不妨)(把|在|给|加上?|删掉?|改成?|抽|拆|补)/,
    tools: ['propose_change', 'fs_write'],
    hint: '你给了改动建议但没落成可执行的形式：群里用 propose_change（文件/为什么/怎么做），自己干活就直接改。',
  },
  {
    // "就这么定了" / "结论是" —— 结论没进计划
    trigger: /(就这么定|结论是|拍板|定了[:：]|按这个来)/,
    tools: ['plan_create', 'plan_add_steps'],
    hint: '结论说定了，但没留下可追踪的计划：用 plan_create / plan_add_steps，否则下一轮没人记得。',
  },
  {
    // "我记得" / "上次" —— 凭记忆答
    trigger: /(我记得|上次|以前|之前(好像|似乎)|记得是)/,
    tools: ['kb_query', 'kb_get'],
    hint: '你在凭记忆回答：先用 kb_query 查证，别让"好像"变成结论。',
  },
  {
    // "报错了" / "跑不通" —— 没有实测
    trigger: /(报错|跑不通|失败|挂了|crash|异常)/,
    tools: ['shell', 'grep'],
    hint: '这类结论要有命令输出：跑一遍、把原文贴出来，再下判断。',
  },
  {
    // "交付" / "完成" —— 没有交付单
    trigger: /(交付|收尾|完成[了。]|都做完了)/,
    tools: ['report_write'],
    hint: '收尾要留交付单：用 report_write（结论/证据/未验证项），否则下一轮的人不知道哪些验过。',
  },
  {
    // "不确定" / "需要确认" —— 该问没问
    trigger: /(不确定|需要确认|得问一下|等用户)/,
    tools: ['ask_user'],
    hint: '拿不准就问一句，别猜着往下走：ask_user 比返工便宜。',
  },
  {
    // "接口对不上" / "前后端不一致" —— 没看契约图
    trigger: /(接口(对不上|不一致)|前后端(不一致|对不上)|端点(没|不)对上|契约(不一致|对不上))/,
    tools: ['map_contracts', 'grep'],
    hint: '这种"两边对不上"的判断有专门的图：map_contracts 列出确定/潜在威胁/无法对账三类，比逐个 grep 快。',
  },
  {
    // "多步任务" / "先做什么" —— 没有树/计划
    trigger: /(分几步|先做哪|排个顺序|接下来要做的|一堆事)/,
    tools: ['tree_create', 'plan_create'],
    hint: '多步的活先立结构：tree_create 长任务树、plan_create 立步骤，否则做到一半就丢了。',
  },
  {
    // "又犯了一次" / "这个坑" —— 没查错题本
    trigger: /(又(犯|撞|踩)|同一个错|这个坑|上次也这样)/,
    tools: ['errorbook_lookup', 'kb_query'],
    hint: '重复出现的错先去 errorbook_lookup 看有没有记过；没有就补一条，别让它第四次发生。',
  },
  {
    // "明天/每天/半小时后" —— 说了要定时却没说怎么做
    trigger: /(每天|每隔|明天|半小时后|定时|定期)/,
    tools: ['schedule_create'],
    hint: '这类"到点再做"的事用 schedule_create 建任务，不要靠记性。',
  },
];


export interface RulePick {
  rule: Rule;
  /** 命中规则时能用的工具；一个都没有时是 null，且 `missing` 说明缺的是哪个。 */
  tool: string | null;
  missing: string;
}

/** 命中哪条规则、该点哪个工具。主工具已经用过就算"做对了"，不退回备选工具。 */
function pickRuleDetailed(text: string, usedTools: readonly string[], available: readonly string[]): RulePick | null {
  const used = new Set(usedTools);
  const have = new Set(available);
  for (const rule of RULES) {
    if (!rule.trigger.test(text)) continue;
    const primary = rule.tools[0];
    if (primary && have.has(primary) && used.has(primary)) continue;
    const usable = rule.tools.find((t) => have.has(t) && !used.has(t));
    /*
     * 一个都没有：这条规则命中说明"该做这件事"，但工具没注册 —— 静默会让人以为系统在正常工作。
     * 返回 missing，由调用方决定要不要说（默认只在显式打开时说，免得变成噪声）。
     */
    if (!usable) return { rule, tool: null, missing: rule.tools[0] };
    return { rule, tool: usable, missing: '' };
  }
  return null;
}

function pickRule(text: string, usedTools: readonly string[], available: readonly string[]): Rule | null {
  const picked = pickRuleDetailed(text, usedTools, available);
  // 有工具才提示；没有工具的情况交给 nudgeMissingTool（默认静默）
  return picked && picked.tool ? picked.rule : null;
}

/**
 * 一轮末尾的"你刚才那句话该用某个工具"提示。没有命中就返回空串。
 *
 * 只提示一次、只提示一条：一次给六条等于没说，模型会全忽略。
 */
export function nudgeLine(input: NudgeInput): string {
  const rule = pickRule(input.text ?? '', input.usedTools, input.available);
  return rule ? `【提示】${rule.hint}` : '';
}

/** 给群用：返回命中的工具名（群里要点名到人，而不是拼一句话）。 */
export function nudgeTool(input: NudgeInput): { tool: string; hint: string } | null {
  const rule = pickRule(input.text ?? '', input.usedTools, input.available);
  if (!rule) return null;
  const used = new Set(input.usedTools);
  const tool = rule.tools.find((t) => input.available.includes(t) && !used.has(t));
  return tool ? { tool, hint: rule.hint } : null;
}

/**
 * 规则命中了，但需要的工具一个都没注册 —— 这时候「静默」是错的：
 * 系统看起来一切正常，实际上缺的是能力本身。默认不打扰（返回空串），
 * 显式传 verbose 才说出来，给设置页/自检用。
 */
export function nudgeMissingTool(input: NudgeInput, opts?: { verbose?: boolean }): string {
  if (!opts?.verbose) return '';
  const picked = pickRuleDetailed(input.text ?? '', input.usedTools, input.available);
  if (!picked || picked.tool) return '';
  const missing = picked.missing;
  const hint = picked.rule.hint;
  return `【提示·缺工具】这句话本该用 ${missing}，但这一轮没有注册它（${hint}）`;
}
