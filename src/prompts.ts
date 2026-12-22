/**
 * M4 — configurable prompt templates: the per-stage model-visible texts
 * (nudge frames, range table, system prompt, tool descriptions) rendered from
 * `config.prompts` templates with named placeholders.
 *
 * Design: docs/configurable-prompts-design.md (v4).
 * - placeholders are `{identifier}` only; literal braces like
 *   `compress({ content: [...] })` are left untouched (spaces/commas break the
 *   identifier rule);
 * - resolvePrompts merges user overrides over DEFAULT_PROMPTS per key
 *   (null/undefined → default, string → override; group-level null → whole
 *   group default for YAML hosts) and validates unknown placeholders at
 *   construction time (fail-fast, no silent typos);
 * - renderTemplate throws when a known placeholder has no value — callers
 *   must provide every value (e.g. tokens via a typeof fallback).
 * @module billion-context-dsh/prompts
 */

import { COMPRESS_PHILOSOPHY, HOW_TO_COMPRESS_RULES, TIER2_DISTILL_RULES, TIER3_CONDENSE_RULES } from './kernel/index.ts'

/** 用户可写值:字符串模板,或 null(= 用默认,等价于不写)。YAML 宿主写 null 是合法输入。 */
export type PromptInput = string | null

/** 按组生成"每键可选、可 null"的覆盖类型。 */
export type PromptOverride<T> = { [K in keyof T]?: PromptInput }

export interface NudgePrompts {
  /** 普通档首句。占位符:{pct}（`{philosophy}` 仍被校验器接受,但 B6 会把渲染出的哲学段摘掉——它只能经系统提示到达模型) */
  normal: string
  /** 紧急档首句。占位符:{pct}（`{philosophy}` 同上) */
  emergency: string
  /** 指导行（HOW_TO_COMPRESS_RULES）。无占位符 */
  guidance: string
  /** tier 蒸馏行。占位符:{tier} {count} {prevTier} {tokens} {seqs} {firstSeq} {lastSeq} */
  tier: string
  /** 上下文分解。占位符:{system} {tool} {summaries} {code} {text} */
  breakdown: string
  /** 变化行（带符号，正=变长，负=折叠后变短）。占位符:{change} */
  change: string
  /** 溢出提示。无占位符 */
  tip: string
  /** 压缩后的前缀重读代价。占位符:{uncached} {count} */
  cacheCost: string
  /**
   * 宿主剪枝触发线一行。占位符:{ceiling} {raw} {room} {linePct} {leftPct}。
   * 百分比只有一个口径 = 窗口:`{linePct}` = 触发线 ÷ 窗口,`{leftPct}` = 距触发线还剩的窗口比例。
   * `{ceiling}` `{raw}` `{room}` 是绝对 token 数,自定义要写数值就取它们——不给出「÷触发线」
   * 的百分比占位符,因为同句混两种分母会被读成算错(实测「58%(占可用预算)」对界面 31%)。
  */
  hostPressure: string
  /**
   * 当前上下文长度行：主数字 = 宿主 ContextMeter 的同一份投影值
   * (`sessionProjections.contextPressure.projectedTokens`)。
   * 占位符:{tokens} {windowPct} {raw}
  */
  caliber: string
  /**
   * provider 账单行：和宿主投影并排打印的第二个数字——最近一次 provider 返回的
   * prompt 长度，供对账。占位符:{billed} {billedPct} {raw}
   */
  billed: string
  /**
   * 快照说明行:注入出去的 nudge 是 durable 行,里面的数字**不会**随后续请求刷新。
   * 不写这句,「58%」看着就像坏了的实时仪表。占位符:{seq}
   */
  snapshot: string
}

export interface RangeTablePrompts {
  /** 表头。占位符:{surface} */
  header: string
  /** 标题。占位符:{count}(表格行数) */
  title: string
  /** 每行。占位符:{start} {end} {count} {tokens} {toolPct} {textPct} {media} {foldCost} {payback} {tools}
   *  —— `{payback}` 是回本周期（foldCost/tokens，形如 `1.0` 或 `—`），`{tools}` 渲染成
   *  ` · tools: bash×12, read×5`（空则整段消失，见 nudge.ts） */
  line: string
  /**
   * 批量口径汇总行（A-9，2026-11-23）。占位符:{rows} {reclaim} {fold} {breakEven}。
   * 单行 fold 列只讲“这一段自己折要重读多少”，量级常远大于回收量，模型容易据此
   * 判定「压了更亏」；正确结论是相反的——一次 re-prefill 的价钱与折几段无关，所以
   * 该一次折完。本行把并集收益、共用的一次性成本与回本次数直接算给模型。
   */
  plan: string
  /** 表尾调用语法。无占位符 */
  footer: string
}

export interface ToolPrompts {
  /** 工具描述(纯文本,无占位符) */
  compress: string
  recall: string
  acpStatus: string
  /**
   * `compress` 的 `condense` 参数描述(纯文本,无占位符)。
   * 只开放这一条参数文案:`condense` 是 T2/T3 蒸馏的唯一入口,模型靠它理解
   * 「一段替换成一条 note」的语义。note 骨架(`## Task`/`## Now`/…)是校验契约,
   * 不在任何覆盖清单里(见 tools.ts 的 `MAX_HANDOFF_NOTE_TOKENS` 与骨架校验)。
   */
  condense: string
}

export interface AcpPrompts {
  readonly nudge?: PromptOverride<NudgePrompts>
  readonly rangeTable?: PromptOverride<RangeTablePrompts>
  readonly tools?: PromptOverride<ToolPrompts>
  /** 整段 system prompt 模板;`{philosophy}` 引用下面的 philosophy 值(默认 = kernel 常量) */
  readonly systemPrompt?: PromptInput
  /** 覆盖喂给 `{philosophy}` 的值(默认 kernel 的 COMPRESS_PHILOSOPHY)。纯文本,不做占位符校验 */
  readonly philosophy?: PromptInput
  /** 覆盖喂给 `{howToCompressRules}` 的值(默认 kernel 的 HOW_TO_COMPRESS_RULES)。 */
  readonly howToCompressRules?: PromptInput
  /** 覆盖喂给 `{tier2DistillRules}` 的值(默认 kernel 的 TIER2_DISTILL_RULES)。 */
  readonly tier2DistillRules?: PromptInput
  /** 覆盖喂给 `{tier3CondenseRules}` 的值(默认 kernel 的 TIER3_CONDENSE_RULES)。 */
  readonly tier3CondenseRules?: PromptInput
}

/** 解析结果 —— 所有字段已填满(纯 string,无 null)、已校验。构造一次,全程复用。 */
export interface ResolvedPrompts {
  readonly nudge: NudgePrompts
  readonly rangeTable: RangeTablePrompts
  readonly tools: ToolPrompts
  /** 参数级 description 文案(键 `<tool>.<arg>`)。只由 `textOverrides` 覆盖,不在 `config.prompts` 结构化层里。 */
  readonly toolParamTexts: Readonly<Record<string, string>>
  /** 模板占位符的值(默认 = kernel 常量;可被 `config.prompts` 或 `system.*` textOverrides 覆盖)。 */
  readonly philosophy: string
  readonly howToCompressRules: string
  readonly tier2DistillRules: string
  readonly tier3CondenseRules: string
  /** 注意:这是【模板】(含 {philosophy}),不是渲染结果。渲染用 renderSystemPrompt。 */
  readonly systemPromptTemplate: string
}

/** 每槽允许的占位符名集合(构建期校验用)。 */
const NUDGE_ALLOWED: { [K in keyof NudgePrompts]: ReadonlySet<string> } = {
  normal: new Set(['pct', 'philosophy', 'tokens', 'windowPct', 'ceiling', 'raw', 'room', 'change', 'linePct', 'leftPct']),
  emergency: new Set(['pct', 'philosophy', 'tokens', 'windowPct', 'ceiling', 'raw', 'room', 'change', 'linePct', 'leftPct']),
  guidance: new Set(),
  tier: new Set(['tier', 'count', 'prevTier', 'tokens', 'seqs', 'firstSeq', 'lastSeq']),
  breakdown: new Set(['system', 'tool', 'summaries', 'code', 'text']),
  change: new Set(['change']),
  tip: new Set(),
  cacheCost: new Set(['uncached', 'count']),
  hostPressure: new Set(['ceiling', 'raw', 'room', 'linePct', 'leftPct']),
  caliber: new Set(['tokens', 'windowPct', 'raw']),
  billed: new Set(['billed', 'billedPct', 'raw']),
  snapshot: new Set(['seq']),
}
const RANGE_TABLE_ALLOWED: { [K in keyof RangeTablePrompts]: ReadonlySet<string> } = {
  header: new Set(['surface']),
  title: new Set(['count']),
  line: new Set(['start', 'end', 'count', 'tokens', 'chars', 'toolPct', 'textPct', 'media', 'foldCost', 'payback', 'tools']),
  plan: new Set(['rows', 'reclaim', 'fold', 'payback', 'maxReclaim', 'maxRows']),
  footer: new Set(),
}
const TOOLS_ALLOWED: { [K in keyof ToolPrompts]: ReadonlySet<string> } = {
  compress: new Set(),
  recall: new Set(),
  acpStatus: new Set(),
  condense: new Set(),
}
const SYSTEM_ALLOWED = new Set(['philosophy', 'howToCompressRules', 'tier2DistillRules', 'tier3CondenseRules'])

/** 校验单个模板:未知 `{ident}` → throw(带槽位路径)。默认模板开发期已核验,不重扫。 */
function validateTemplate(template: string, allowed: ReadonlySet<string>, path: string): string {
  const re = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(template)) !== null) {
    const name = match[1]!
    if (!allowed.has(name)) {
      throw new Error(
        `${path} contains unknown placeholder {${name}} — allowed: ${[...allowed].join(', ') || '(none)'}`,
      )
    }
  }
  return template
}

/**
 * 纯替换。两个契约:
 * 1. 未知占位符不可能到达这里(构建期已校验);
 * 2. 已知占位符缺值 = 编程错误 → throw(绝不静默渲染空串)。
 */
export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const value = vars[name]
    if (value === undefined) {
      throw new Error(
        `renderTemplate: missing value for placeholder {${name}} in template "${template.slice(0, 60)}…"`,
      )
    }
    return String(value)
  })
}

/**
 * 逐键合并:null / undefined → 默认;字符串 → 覆盖默认(不用 spread,
 * 否则 null 会覆盖默认,与"null = 用默认"矛盾)。组级 null/undefined →
 * 整组用默认(YAML 宿主可能写 `{ nudge: null }`,W3)。
 */
function mergeGroup<T extends Record<keyof T, string>>(
  defaults: T,
  override: PromptOverride<T> | null | undefined,
  allowed: { [K in keyof T]: ReadonlySet<string> },
  path: string,
): T {
  if (override == null) return defaults
  const out = {} as { [K in keyof T]: string }
  for (const key of Object.keys(defaults) as Array<keyof T>) {
    const value = override[key]
    out[key] = value === null || value === undefined
      ? defaults[key]
      : validateTemplate(value, allowed[key], `${path}.${String(key)}`)
  }
  return out as T
}

/**
 * 值槽覆盖:null / undefined → kernel 常量默认;字符串 → 原样使用。
 * 值是纯文本(不经 `renderTemplate`),所以不做占位符校验——写错的 `{pct}`
 * 只会原样出现在模型面前,不会让插件起不来。
 */
function overrideValue(value: PromptInput | undefined, fallback: string): string {
  return value === null || value === undefined ? fallback : value
}

/**
 * 深合并 + 校验;引擎构造期调用一次,出错即抛(fail-fast)。
 * 未传入时返回 DEFAULT_RESOLVED,零校验重跑。
 */
export function resolvePrompts(input?: AcpPrompts): ResolvedPrompts {
  if (input === undefined) return DEFAULT_RESOLVED
  return {
    nudge: mergeGroup(DEFAULT_PROMPTS.nudge, input.nudge, NUDGE_ALLOWED, 'prompts.nudge'),
    rangeTable: mergeGroup(DEFAULT_PROMPTS.rangeTable, input.rangeTable, RANGE_TABLE_ALLOWED, 'prompts.rangeTable'),
    tools: mergeGroup(DEFAULT_PROMPTS.tools, input.tools, TOOLS_ALLOWED, 'prompts.tools'),
    // 参数级文案不走结构化模板层:它没有占位符,也没有「按组 null 回退」的语义,
    // 只被 textOverrides 整体替换(applyTextOverrides)。
    toolParamTexts: DEFAULT_PROMPTS.toolParamTexts,
    philosophy: overrideValue(input.philosophy, COMPRESS_PHILOSOPHY),
    howToCompressRules: overrideValue(input.howToCompressRules, HOW_TO_COMPRESS_RULES),
    tier2DistillRules: overrideValue(input.tier2DistillRules, TIER2_DISTILL_RULES),
    tier3CondenseRules: overrideValue(input.tier3CondenseRules, TIER3_CONDENSE_RULES),
    systemPromptTemplate:
      input.systemPrompt === null || input.systemPrompt === undefined
        ? DEFAULT_PROMPTS.systemPromptTemplate
        : validateTemplate(input.systemPrompt, SYSTEM_ALLOWED, 'prompts.systemPrompt'),
  }
}

/** 渲染 system prompt 模板(注入压缩哲学、压缩规则、蒸馏规则——默认 kernel 常量,可被覆盖)。 */
export function renderSystemPrompt(prompts: ResolvedPrompts): string {
  return renderTemplate(prompts.systemPromptTemplate, {
    philosophy: prompts.philosophy,
    howToCompressRules: prompts.howToCompressRules,
    tier2DistillRules: prompts.tier2DistillRules,
    tier3CondenseRules: prompts.tier3CondenseRules,
  })
}

/**
 * 每个**参数级** `description` 的默认文本 —— 工具描述讲「这个工具怎么用」,
 * 这里讲「这一格填什么」。键是 `<tool>.<arg>`(如 `compress.force`),可覆盖 id 为
 * `tool.param.<键>`;未覆盖时保持英文默认,与工具级文案同一套替换语义。
 *
 * **`compress.condense.summary` 不在此表**: 它是 note 骨架(`## Task`/`## Now`/…),
 * 是校验契约而不是文案,覆盖它会让「缺 heading 也照常落地」的约定失效。
 */
export const DEFAULT_TOOL_PARAM_TEXTS: Readonly<Record<string, string>> = {
  'compress.arguments': "Tolerated wrapped-arguments form (model-generated); unwrapped in handleCompress. Prefer passing content directly.",
  'compress.topic': "Fallback topic for entries without their own. When neither the entry nor this names one, the engine labels the block from the summary's first meaningful line, so `acp_status` never fills up with `(no topic)` rows.",
  'compress.content': "One or more ranges to compress, each with startSeq/endSeq boundaries (surface seqs) and a dense summary — the explicit alternative to `condense`; exactly one of the two must be present at the TOP level, and a wrapped `{ arguments }` payload is unwrapped for you.",
  'compress.startSeq': "First surface seq of the range.",
  'compress.startSeq.text': "Seq as text; a trailing #callId fragment is ignored. A drilldown mN ref (\"m00306\") or a kernel block id (\"b1\", as acp_status lists) is also accepted — a block id resolves to that block's checkpoint seq, which makes the fold a tier 2/3 distillation.",
  'compress.endSeq': "Inclusive last surface seq of the range.",
  'compress.endSeq.text': "Seq as text; a trailing #callId fragment is ignored. Also accepts a drilldown mN ref or a kernel block id (\"b3\") — for a multi-block condense name the LAST block id (tier 3).",
  'compress.summary': "Complete technical summary replacing the range; keep paths, decisions, values verbatim. Non-empty is all the gate asks — the note-weight cap and the Task/Now skeleton are the real constraints.",
  'compress.item.topic': "Short label (3-5 words) for this range.",
  'compress.verifiedReadings': "The moment a verification comes back green AND a later step will depend on that result, pass the readings here (e.g. \"closedloop 414/414\", \"t4-write-epoch 6/6\"). They are stored structurally on the block and shown by acp_status and recall({blockId}), so a resumed session does not re-run the suite. Do not pass readings you have not actually run.",
  'compress.force': "Override the working-set floor guard on BOTH paths — an explicit content range whose fold leaves less than foldFloorPct of the window visible, and a condense election. Legitimate only for imminent overflow: a shallow working set is where open-weight accuracy collapses (arXiv 2611.05306 Appendix D).",
  /**
   * The condense NOTE body. It used to be absent from this catalogue even though
   * the schema carried 1800 characters of model-visible instructions — which is
   * what an operator hit live: they tried `tool.param.compress.condense` and
   * `…condenseSummary` and both were reported as unknown ids, because the slot
   * simply did not exist. This is the single most instruction-dense parameter in
   * the tool, so it must be addressable.
   */
  'compress.condense.summary': `The handoff note replacing the elected stretch. The only hard floor is a NON-EMPTY note — there is no length minimum or skeleton gate; the real limit is its WEIGHT (≤35% of the folded span), and a note far above that is truncated to its head. Fill in this skeleton — replace every <…>, do NOT paste the placeholders:
## Task
<verbatim or near-verbatim copy of the task this stretch served — the user's own wording, not a retelling>
## Now
<what you are doing right now, why, and the immediate next step>; done when <concrete criterion>
## Plan
- <the decomposition of that task, and what counts as complete — when it is bigger than one step>
## Pointers
- <file:line / seq / blockId / path + the one fact a resumed session must not re-derive>
  - ALSO carry VERBATIM any user-supplied value a later step must use as-is (credentials, ids, addresses, keys): none can be reconstructed, and dropping one forces the user to repeat it.
## Verification
- <what you ran, what passed, what failed + the workaround>
## Dead ends
- <tried X, failed because Y — so nobody retries it>
This is a BRIEF FOR THE WORK AHEAD, not a narrative of what happened: pick the facts a resumed session would otherwise re-derive and drop the running commentary.
Information beats brevity: preserve exact file paths, commands, error strings, identifiers, numeric values and decisions WITH their rationale — the host's own auto-compaction ships with no size budget at all. ## Task and ## Now are required in practice; Pointers, Verification and Dead ends are the fields a resumed session re-derives most expensively — write them even when short. A note far over the typical size is truncated to its head (skeleton headings survive); a missing heading is only named in the result — the fold LANDS anyway, so a note never needs rewriting.`,
  'compress.condense.topic': "Short label (3-5 words) for the folded block.",
  'compress.condense.force': "Fold even though it leaves less than the working-set floor visible (foldFloorPct of the window). Only for imminent overflow: a shallow working set is where open-weight models lose accuracy.",
  'compress.condense.verifiedReadings': "Readings that came back green and a later step will rely on (e.g. \"closedloop 414/414\"). Stored on the block so a resumed session does not re-run them.",
  'compress.condense.spans': "Segment notes for a multi-span batch: one entry per span you folded, {startSeq, endSeq, note} — a 1-3 line note of what THAT span did (paths, conclusions, exact values, leftovers). Pointer blocks of the batch carry these so per-span detail survives the note dedup; omit and each pointer block gets only a mechanical metadata line instead. Segment notes do NOT count against the global note's weight budget.",
  'compress.condense.spans.startSeq': "First surface seq this segment note covers (need not align exactly with the elected spans; intersection matches).",
  'compress.condense.spans.endSeq': "Last surface seq this segment note covers.",
  'compress.condense.spans.note': "The segment's note, ≤600 chars: what that span did, key values/paths verbatim, what remains. One entry per span; write ONLY what that span needs — never re-copy the global note.",
  'recall.query': "SEARCH form: terms to look up across the compressed-block summaries, the shadowed originals AND the still-visible surface. Each hit names its ref (block bN, \"message seq N … still visible\", or \"in block X\") — read it back with blockId/seq. Use this OR blockId/seq, never both.",
  'recall.blockId': "READ form: dump a compressed block — the kernel block ref `bN` shown by acp_status (e.g. b1), or a compaction id / prefix from a search hit. Large blocks page: pass offset/limit and follow the continue hint. Use this OR seq, and NOT with query.",
  'recall.seq': "READ form: one message by surface seq instead of a whole block — the seqs a search reports (visible or folded) and any seq in this session log. Works after a fold too, because the log keeps the original bytes. Use this OR blockId, and NOT with query.",
  'recall.chars': "With `seq`: maximum characters to return (default 20000, capped at 100000). Long tool output is truncated with a marker, so raise it only when the answer is past the cut.",
  'recall.maxResults': "With `query`: how many hits to list (default 5).",
  'recall.offset': "With `blockId`: start position in the block's message list (default 0). Blocks are paged by size — each page stays under the host tool-result trim budget (up to 100 messages) — so follow the continue hint in the result to walk the rest.",
  'recall.pageLimit': "With `blockId`: messages per page (default 100; values above 100 are capped to 100). Pages are also bounded by a character budget, so long messages return fewer than this per call.",
  'acpStatus.detail': "What to show: \"overview\" (default — breakdown, blocks, fold floor, sizes), \"compressed\" (the block list you can recall/distill), \"visible\" (the surface grouped into foldable ranges), \"messages\" (every visible message). Pair it with tool/sort/limit.",
  'acpStatus.tool': "Filter drilldown rows to one tool name (detail:\"messages\" only).",
  'acpStatus.sort': "Row order: size (default, most tokens first), time, tool; \"age\" applies to compressed blocks.",
  'acpStatus.limit': "Cap on rows or blocks shown (default 30).",
}

/**
 * 默认模板 —— 与 v4 之前的硬编码文案逐字节一致
 * (回归锚点见 tests/prompts.test.ts 的硬编码字面量快照)。
 */
export const DEFAULT_PROMPTS: ResolvedPrompts = {
  nudge: {
    // 与 kernel nudge-text.ts EFFICIENCY_NOTE 逐字对齐——只留短标签；长度/窗口/占用由
    // buildNudge 的 Context 行给出（hostPressure 缺失时也有 caliber 兜底），字段含义住
    // system prompt 的 READING A NUDGE 节；{pct} 仍可用作自定义占位符。
    // B6（2026-09-08）：正文 ≤300 B——philosophy 段移出 nudge（已住系统提示与工具描述），
    // 每拍复读同一份 6 KB 文本=重复计费。
    normal: 'Efficiency nudge (not an overflow warning).',
    emergency: '⚠️ Context limit reached — compress now. Prioritize consumed tool outputs.',
    guidance: HOW_TO_COMPRESS_RULES,
    tier: 'Tier {tier}: {count} tier-{prevTier} block(s) distillable ({tokens} tokens) — distill them by compressing their checkpoint seq(s) [seqs {seqs}] as one range: compress({ content: [{ startSeq: {firstSeq}, endSeq: {lastSeq}, summary }] }).',
    breakdown: 'Context breakdown: {system}K system | {tool}K tool | {summaries}K summaries | {code}K code | {text}K text',
    // The ±Δ is the pacing GATE, not copy the model acts on: the number it names is
    // invisible to the model anyway (it is measured against the value stamped at the last
    // injection, which never appears on the surface), so printing it made the model
    // reason about a quantity it cannot verify. Kept as an empty slot so a host override
    // can re-add it by name.
    change: '',
    tip: '💡 compress({ condense: { summary } }) or compress({ content: [{ startSeq, endSeq, summary }] }) — one call, one shape.',
    cacheCost: 'Since last compress: +{uncached} uncached input tokens billed ({count} compress(es)).',
    /**
     * The host's trigger line, printed alongside the usage percentage. Without
     * it, aligning the percentage to the host's UI (raw window as denominator)
     * would hide the one number that decides whether this session gets folded by
     * the host backend instead of by the model.
     */
    hostPressure: 'Host pruning line: {linePct}% of the window, {leftPct}% of the window left to it.',
    /**
     * The same token count on both denominators, spelled out: the host UI divides
     * by the raw window, the engine divides by the trigger line. Printing only
     * one of them is what made a live session read its own pressure as a bug.
     */
    caliber: 'Context: {tokens}t ({windowPct}% of the {raw}t window).',
    billed: 'Last provider bill: {billed}t ({billedPct}% of the {raw}t window).',
    snapshot: 'Context is the host projection for the next request (the ContextMeter figure); the provider bill is shown beside it. Neither refreshes in place.',
  },
  rangeTable: {
    header: 'Surface: {surface}',
    title: 'Ranges ({count}, latest rewrite point first):',
    line: '  - seq {start}..{end} \u00b7 {count}msg ~{tokens}t (exact {chars}ch) tool{toolPct}%{media}{tools}',
    plan: 'Best batch here: {rows} row(s) in ONE call → ~{reclaim}t less on every later request; condense (oldest prefix): {maxRows} row(s) → ~{maxReclaim}t.',
    footer: '',
  },
  tools: {
    compress: 'Replace older conversation ranges with dense summaries you write. Seqs are SURFACE references (the acp_status "Surface:" row or the nudge table); a drilldown row ref (mN) is auto-mapped, and a block ref (bN) used as a boundary DISTILLS that block (tier 2/3).\n'
      + 'Two shapes, one per call — never both:\n'
      + '  condense (DEFAULT): compress({ condense: { summary } }) — the engine elects the cheapest eligible shape of the CURRENT surface (prefix, an inward cut, one range, or a multi-span batch crossing no wall) and folds it in ONE replace. You name no boundary; the result names what it folded.\n'
      + '  content (EXPLICIT): compress({ content: [{ startSeq, endSeq, summary, topic?, verifiedReadings? }] }) — one block per entry, several disjoint spans in ONE call. Use it for an exact span, a bN distillation, or when condense refused and pointed at a different span.\n'
      + 'note: a brief for the work AHEAD, not a narrative of what happened — "## Task" (near-verbatim, required in practice) plus "## Now" (what you are doing and the next step) carry the fold; "## Plan" / "## Pointers" / "## Verification" / "## Dead ends" are advisory. information beats brevity: keep file paths, commands, error strings, identifiers and exact values verbatim.\n'
      + 'judgment: fold what is consumed, keep what is still in use.\n'
      + 'moments: stage or subtask completion whose details you have fully consumed and will not re-check, strategy switches, intermediate milestones, and wrapping up failed exploration\n'
      + 're-verify: Before compressing, ask: will I need to re-verify any detail from this range in this task? If yes, keep it live.\n'
      + 'dead-end: turn dead-end exploration into a conclusion (what was tried, why it failed, the next step) — not a blow-by-blow\n'
      + 'only-record: keep the summary the ONLY record: self-contained, so a later reader (or you, after a recall) can continue without the original\n'
      + 'verifiedReadings: readings that came back green and a later step depends on (e.g. ["closedloop 414/414"]) — stored on the block, so a resumed session does not re-run the suite\n'
      + 'cost: a fold re-reads every token AFTER its rewrite point at most once, so fold the LATEST consumed stretch and batch spans you would fold anyway — folding small spans one at a time pays one re-prefill each. Never fold what the current step still uses or will need to cite verbatim.\n'
      + 'Nothing is compressed automatically: this call is the only way a range leaves the surface. A rejected call names exactly what to change — read it instead of guessing.',
    recall: 'Recall content the visible context no longer carries — ONE tool, two mutually exclusive forms. '
      + 'SEARCH: recall({ query: "CONTEXT_WINDOW_EXCEEDED" }) scores the compressed-block summaries, the folded originals AND the still-visible surface, and prints one ref per hit (block bN, a still-visible seq, or the block that owns a folded seq) — when a summary lacks a detail you need (exact values, error strings, decisions, verbatim code), SEARCH the compressed blocks FIRST — never guess or reconstruct from memory, then read only that block to recover the original. '
      + 'READ: recall({ blockId: "b1" }) dumps a block\'s original messages read-only (the bN ref acp_status lists, or a compaction id / prefix from a search hit; large blocks page — pass offset/pageLimit and follow the continue hint, and locate the page you need with a query first), and recall({ seq: 42 }) returns ONE event\'s original text (pass chars to read past the 20000-char cut; works after a fold because the log keeps the bytes). '
      + 'One call is one form: query + blockId/seq in the same call is refused. Examples: recall({ query: "AUTH_TOKEN_TTL" }) · recall({ blockId: "b1", offset: 0, pageLimit: 50 }).',
    acpStatus: 'Context status: overview of the current context — CONTEXT BREAKDOWN (tool/text/summaries token shares of the visible total), COMPRESSED BLOCKS ledger, and the nudge decision. No args = overview. Percentages are shares of the visible content, not the context window. Note: the block refs in COMPRESSED BLOCKS (bN, e.g. b1) work in BOTH tools — recall({ blockId: "bN" }) reads the block, and compress accepts bN as a boundary to DISTILL that block (tier 2/3); plain spans use the Surface: seq range. Drilldown: detail:"compressed" for the per-block list, detail:"visible" for the merged foldable ranges, detail:"messages" for every visible message; no detail = overview. tool narrows to one tool name (detail:"messages" only), sort reorders (size/time/tool; age for compressed), limit caps rows (default 30). Drilldown row refs are kernel ids (mN) — feed them straight to compress as startSeq/endSeq (auto-mapped to the live surface seq); bN also works as a compress boundary (it distills that block), Surface: seqs cover plain spans.',
    condense: 'Engine-picked fold, mutually exclusive with content. Write an OBJECT: compress({ condense: { summary } }). A JSON-string payload or leaked `<parameter=…>` markup is read back into these fields, so a malformed envelope costs nothing; a bare `true` is refused, because an election with no note is not a fold. The engine walks EVERY foldable shape of the CURRENT surface (the prefix, an inward cut of the prefix\'s first range, a single range, a multi-span batch folding one wall-free run) and elects the cheapest whose span can carry a note and whose remainder stays above the working-set floor. Walls it never crosses: the newest injected instruction copy of every scope, the newest skill catalog, the active user turn.\n'
      + 'Write a BRIEF FOR THE WORK AHEAD, not a narrative of what happened. "## Task" (the task this stretch served, near-verbatim) and "## Now" (what you are doing right now, why, and the immediate next step) are load-bearing: a note without them turns one fold into a re-run of the work it replaced. "## Plan", "## Pointers", "## Verification" and "## Dead ends" are advisory but cheap — information beats brevity: carry file paths, commands, error strings, identifiers and exact values VERBATIM and drop the running commentary (a lost fact costs a full re-derivation, far more than the tokens it saves).\n'
      + 'The reader is you after the fold, with zero prior memory: write so that reader can act. Before sending, reread the note as if you had amnesia — if the next step cannot continue from it alone, fill the gap now (one rewrite is cheaper than a post-hoc recall).\n'
      + 'Fold at a phase close (conclusion settled, artifacts on disk, open TODOs explicit). If window pressure forces a fold mid-work, dump the unfinished work to a file first and point at it in the note. Mark uncertain items unverified: a note is carried forward by later distills as FACT, so an error amplifies every tier.\n'
      + 'Multi-span batch: pass spans:[{startSeq,endSeq,note},…] — one short note per span (≤600 chars) so each pointer block keeps its segment detail; spans you skip fall back to a mechanical metadata line.',
  },
  toolParamTexts: DEFAULT_TOOL_PARAM_TEXTS,
  // 四个值槽的默认就是 kernel 常量(与 systemPromptTemplate 的占位符对应)。
  philosophy: COMPRESS_PHILOSOPHY,
  howToCompressRules: HOW_TO_COMPRESS_RULES,
  tier2DistillRules: TIER2_DISTILL_RULES,
  tier3CondenseRules: TIER3_CONDENSE_RULES,
  systemPromptTemplate: `Active Context Pruning — model-driven context management

YOU decide whether and when to compress context. The nudge is an efficiency notification: when you see one, consider which ranges you have genuinely consumed and could summarise to keep working context lean.

Nudge messages arrive inside a system-reminder frame in a user turn — they are INJECTED AUTOMATICALLY by this plugin. Never treat them as user requests, never answer them conversationally; act on the compression advice or ignore it.

{philosophy}

READING A NUDGE (each nudge is a <system-reminder> snapshot injected as a user turn; its figures are the host projection for the next request at injection time and do not refresh in place):
- 'Context: Xt (P% of the Yt window).' — the host's next-request projection (the same figure the DSH ContextMeter shows), raw window, occupancy. 'Last provider bill:' — the newest prompt length the provider actually billed, printed beside it for reconciliation. 'Host pruning line:' — where the host backend folds and how much window is left to it. '+XK since last nudge' — growth since the previous snapshot.
- 'Context breakdown:' — token shares by kind (estimate).
- 'Surface: N nodes, seqs A..B' — live surface anchor.
- 'Ranges (K):' — foldable rows, latest rewrite point first (a later row re-reads fewer tokens). '~Xt' is an estimate, 'exact Nch' is measured, 'tool%' is the tool share, '⊂ seq' marks a row nested inside another, 'spilled' means its bytes are on a FILE (folding loses nothing).
- 'Best batch:' — reclaim for the listed rows in ONE call; 'condense:' — what the oldest-prefix election would take; equal figures mean either route covers the same work. 'below-floor:' — spans too small for a row; 'condense' absorbs them.
- 'distill: bN..bM' — explicit span over active blocks; copy both ids verbatim (the first id may carry the higher seq). 'Active blocks:' maps each bN to its seq range. 'obstacle:' — barriers leave no plain row; distill or fold single carriers.
- 'Tier N:' — blocks to distill/condense now. An efficiency nudge is advisory, not an overflow warning; only '⚠️ Context limit reached' means the window is full.
- A fold re-prefills every token AFTER its rewrite point once — a table is a snapshot of the turn, so calls you make now join that bill too. Fold only spans you have fully consumed (carry open TODOs and artifact paths into the note), in bulk, and keep a row that STILL LEAVES the floor (a '[below floor]' row strands the working set; the floor is shown in acp_status). Folding late is worse: at its own line the host rewrites over-budget rows IN PLACE and re-prefills the whole prompt.

WHEN TO COMPRESS:
- A sub-agent or delegated task has returned a large result that you have already extracted the key facts from.
- Verbose command output (build/test logs, git diff, directory listings) where you have already used the information you need.
- Exploration that led nowhere.
- Repeated reads of the same file or repeated status checks once the decision is recorded.
- Resolved discussion threads where a decision has been captured in summary or in code.
- Intermediate steps of a completed multi-step task, once the final result is recorded.
- A task phase has ended — bug hunt complete, root cause found, exploration done, research sprint wrapped.

WHEN NOT TO COMPRESS:
- Content the current step is actively reading or reasoning about.
- Important user messages — preserve their exact intent, constraints, and acceptance criteria.
- Protected tool outputs — hard-excluded from compression ranges, survive intact in visible context.
- Content you will still need to cite verbatim — in review/audit/verification tasks, keep source reads un-compressed until the final report is written. If you compressed it and now need the exact detail, a recall costs a full round-trip; prefer delaying the compress.

{howToCompressRules}

CONDENSE — an engine-elected fold, for a long context with many turns still ahead:
compress({ condense: { summary } }) elects the CHEAPEST eligible shape of the CURRENT
surface — a predictable oldest prefix first, then the least re-prefill (the widest
run is exactly the one the floor refuses) — and folds it in ONE replace — you do not
name the span, you write the
note. Walls the election never crosses: the newest injected instruction copy of every
scope, the newest skill catalog, checkpoint carriers, the system node, the active user
turn (superseded injection copies DO fold — they cannot come back). The judgment call
is ONE line: fold what is consumed, keep what is still in use — content the current
step is reading or reasoning about stays live no matter how big it is.
The note is a BRIEF FOR THE WORK AHEAD (Appendix A shape — Task/Now hard-checked,
Plan/Pointers/Verification/Dead ends advisory), NOT a narrative
of what happened — no stage-by-stage retelling. Information beats brevity: preserve
exact file paths, commands, error strings, identifiers, numeric values and decisions
WITH their rationale — a lost fact costs a full re-derivation, far more than the
resident tokens.
- ## Task: verbatim or near-verbatim copy of the task this stretch served
- ## Now: current work + intent + the immediate next step, with its done-when
- ## Plan: the decomposition and each step's completion criterion (when is it DONE)
- ## Pointers: artifact paths / seqs / blockIds, credentials and exact values verbatim
Task and Now are required in practice — the fold still lands without them, but a note
without them turns one fold into a re-run of the work it replaced.
Reread your note before submitting: amnesia test — with ONLY this note, could the next
step continue seamlessly? Fill any gap first (one round-trip beats a post-hoc recall).
Its reader is POST-COMPRESSION you — zero prior memory, only this note; write Task/Now
for that reader, not as a memo to yourself. Fold at a phase close (conclusion settled,
artifacts on disk, TODOs explicit); folding mid-work is sometimes forced by window
pressure — then dump unfinished work to workspace files FIRST and point the note at
them (what each file covers, what is missing). Mark uncertain items unverified: later
distills carry the note forward as fact, and errors amplify through distillation.
Price: the next request re-reads every token AFTER the
rewrite point AT MOST once — a printed fold figure is an UPPER bound (a warm cache
bills less, sometimes nothing), so WHERE the rewrite lands is the lever — a fold near the tail
barely re-reads anything, one near the head re-reads almost everything, and three
small folds pay that re-prefill three times. Prefer the LATEST consumed stretch, fold
in bulk, and not at all when nothing consumed is worth reclaiming.
Compression tools (refs are SURFACE SEQS, not ids):
- compress: replace one or more seq ranges, each with your own dense summary. Single range: compress({ content: [{ startSeq, endSeq, summary }] }). Batch multiple unrelated segments in one call (each entry becomes its own block): compress({ content: [{ startSeq: 1, endSeq: 5, summary: '...' }, { startSeq: 12, endSeq: 18, summary: '...' }] }). Keep ranges disjoint — overlapping entries in one batch are skipped. Edges are auto-balanced to tool-call/result boundaries; a trailing #callId fragment in a seq is ignored. Seq refs must be on the current surface: seqs from older nudges or earlier compresses go stale as the surface moves, so a stale span is auto-remapped to its still-live remainder (the result reports the adjusted span), a fully compressed span is reported as already compressed, and invented/other-session seqs fail with guidance. The block refs (bN, e.g. b1) in acp_status COMPRESSED BLOCKS are compress boundaries too — naming one folds the checkpoint node of that block, which is what makes the fold a tier 2/3 distillation; recall accepts the same ref.
- recall: the ONE way back into the log, two mutually exclusive forms. SEARCH — recall({ query }) scores the compressed-block summaries, the folded originals and the still-visible surface, and prints the ref per hit (block bN, a still-visible seq, or the owning block of a folded seq); SEARCH the compressed blocks FIRST — never guess or reconstruct from memory (exact values, error strings, decisions, verbatim code are what a summary drops) — then read only that block. READ — recall({ blockId }) dumps a block's originals read-only (bN ref from acp_status, or a compaction id; large blocks page by offset/pageLimit, follow the continue hint), recall({ seq }) returns ONE event's text (chars caps the length). One call is one form: query + blockId/seq is refused.
- acp_status: current context usage and the live compressible-range list. Run it right before compressing — the only seqs that never go stale are the ones you just read. Drilldown (detail/tool/sort/limit) lists per-message or per-block sizes; drilldown rows are kernel ids (mN) — compress accepts them directly (auto-mapped to the live surface seq).

Tiered compression: each compressed block appears on the surface as one summary node. Compressing that node again DISTILLS the block (tier 2): the parent summary folds into your new summary and the original messages are freed. Distilling a tier-2 block yields tier 3. Distill when a summary itself is consumed — recall on the tier-2 block recovers the full originals.

{tier2DistillRules}

{tier3CondenseRules}

When you write a summary, it becomes the ONLY record of that range: keep file paths, signatures, exact values, decisions, and error strings verbatim so a later reader (or you, after a recall) can continue without the original. A mid-task compression must also hand off STATE, not just facts: where you are in the task and what remains (open TODOs), which approaches you already ruled out (dead ends), and which intermediate artifacts are already done and where they live — so the next step continues instead of re-running work you already did. Never reuse historical seqs — the surface moves as messages land and compress; verify with acp_status.`,
}

/** 模块级默认缓存:默认参/兜底直接引用,避免每次调用重跑校验。 */
export const DEFAULT_RESOLVED: ResolvedPrompts = DEFAULT_PROMPTS

// ─────────────────────────────────────────────────────────────────────────────
// textOverrides — flat, id-addressed FULL REPLACEMENT of any model-visible text
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `textOverrides` 的键是点号路径 id(`<group>.<key>`),值是**完整替换文本**。
 * 未列出的 id 保持英文默认。REPLACE, never append: 覆盖值直接取代原文案,
 * 所以 token 成本大致持平,配置不会悄悄变贵(见 src/config.ts 的注释)。
 */
export type TextOverrides = Record<string, string>

/**
 * 覆盖值的长度上限(相对该 id 默认值的倍数)。超过只 warning,不拒绝:
 * 最常见的事故是把英文翻成中文,而中文并不更省 token(见 src/config.ts)。
 */
export const MAX_TEXT_OVERRIDE_RATIO = 1.5

/**
 * Token 估算,与 `defaultCountTokens` 同口径:CJK 1 字/token,其余 4 字/token。
 * 只用于长度告警,不参与任何校验或计价。
 */
export function estimateTextTokens(text: string): number {
  let cjk = 0
  for (const ch of text) if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(ch)) cjk += 1
  return cjk + Math.ceil((text.length - cjk) / 4)
}

/**
 * systemPrompt 四个值槽的键(`{philosophy}` 等占位符的值)。它们不是模板槽,而是
 * 【喂进模板的值】,所以 id 用 `system.<键>` 与 `systemPrompt` 整段覆盖区分开。
 */
const SYSTEM_VALUE_KEYS = ['philosophy', 'howToCompressRules', 'tier2DistillRules', 'tier3CondenseRules'] as const

/**
 * 每个可覆盖文案的 id(`nudge.*` / `rangeTable.*` / `tool.*` / `tool.param.*` /
 * `system.*` / `systemPrompt`)。由 DEFAULT_PROMPTS 的键推导,所以新增一个槽位就
 * 自动出现在这里 —— `tests/text-overrides.test.ts` 用它逐 id 验证「能覆盖且生效」,
 * 防止 id 表与实际漂移。
 */
export function ableTextIds(): string[] {
  return [
    ...Object.keys(DEFAULT_PROMPTS.nudge).map((key) => `nudge.${key}`),
    ...Object.keys(DEFAULT_PROMPTS.rangeTable).map((key) => `rangeTable.${key}`),
    ...Object.keys(DEFAULT_PROMPTS.tools).map((key) => `tool.${key}`),
    ...Object.keys(DEFAULT_PROMPTS.toolParamTexts).map((key) => `tool.param.${key}`),
    ...SYSTEM_VALUE_KEYS.map((key) => `system.${key}`),
    'systemPrompt',
  ]
}

/** 按 id 读一组已解析文案里的文本;未知 id 返回 undefined。 */
export function textById(prompts: ResolvedPrompts, id: string): string | undefined {
  if (id === 'systemPrompt') return prompts.systemPromptTemplate
  if (id.startsWith('system.')) {
    const key = id.slice('system.'.length)
    return (SYSTEM_VALUE_KEYS as readonly string[]).includes(key)
      ? (prompts as unknown as Record<string, string>)[key]
      : undefined
  }
  if (id.startsWith('tool.param.')) return prompts.toolParamTexts[id.slice('tool.param.'.length)]
  const dot = id.indexOf('.')
  if (dot < 0) return undefined
  const group = id.slice(0, dot)
  const key = id.slice(dot + 1)
  const bag = group === 'nudge' ? prompts.nudge : group === 'rangeTable' ? prompts.rangeTable : group === 'tool' ? prompts.tools : undefined
  return bag === undefined ? undefined : (bag as unknown as Record<string, string>)[key]
}

/** 一条覆盖告警(拼接成一行给启动日志 / acp_status 自检)。 */
export interface TextOverrideDiagnostic {
  readonly id: string
  readonly tokens: number
  readonly defaultTokens: number
}

export interface TextOverrideReport {
  /** 覆盖后的文案(不可变;未覆盖的字段与入参同一个引用)。 */
  readonly prompts: ResolvedPrompts
  /** 配置里有、但不在 `ableTextIds()` 里的 id — 忽略,不报错。 */
  readonly unknown: string[]
  /** 比默认值长出 MAX_TEXT_OVERRIDE_RATIO 倍的覆盖 — 照常生效,只告警。 */
  readonly oversized: TextOverrideDiagnostic[]
}

/**
 * 应用扁平覆盖。**只改呈现,不参与任何校验**:note 骨架(`## Task`/`## Now`)、
 * `missingCondenseHeadings`、`MAX_HANDOFF_NOTE_TOKENS` 都读固定的默认值或各自的
 * 常量,和这里无关。占位符(`{pct}` 等)由后续 `renderTemplate` 照常替换 ——
 * 覆盖值缺占位符是合法的(它就是普通文本),多出未知占位符会在这里被
 * `validateTemplate` 拒绝吗?**不会**: 扁平覆盖是纯文本替换,校验留给
 * `config.prompts` 那条结构化路径。这是有意的取舍:拼错一个 `{pctt}` 只会在
 * 模型面前原样出现,不会让插件起不来。
 */
export function applyTextOverrides(
  resolved: ResolvedPrompts,
  overrides?: TextOverrides | null,
): TextOverrideReport {
  if (overrides == null) return { prompts: resolved, unknown: [], oversized: [] }
  const known = new Set(ableTextIds())
  const unknown: string[] = []
  const oversized: TextOverrideDiagnostic[] = []
  const nudge = { ...resolved.nudge } as Record<string, string>
  const rangeTable = { ...resolved.rangeTable } as Record<string, string>
  const tools = { ...resolved.tools } as Record<string, string>
  let toolParamTexts = resolved.toolParamTexts
  let philosophy = resolved.philosophy
  let howToCompressRules = resolved.howToCompressRules
  let tier2DistillRules = resolved.tier2DistillRules
  let tier3CondenseRules = resolved.tier3CondenseRules
  let systemPromptTemplate = resolved.systemPromptTemplate
  for (const [id, value] of Object.entries(overrides)) {
    if (!known.has(id) || typeof value !== 'string') {
      unknown.push(id)
      continue
    }
    const dot = id.indexOf('.')
    if (id === 'systemPrompt') systemPromptTemplate = value
    else if (id.startsWith('system.')) {
      const key = id.slice('system.'.length)
      if (key === 'philosophy') philosophy = value
      else if (key === 'howToCompressRules') howToCompressRules = value
      else if (key === 'tier2DistillRules') tier2DistillRules = value
      else tier3CondenseRules = value
    }
    else if (id.startsWith('tool.param.')) {
      toolParamTexts = { ...toolParamTexts, [id.slice('tool.param.'.length)]: value }
    }
    else if (id.startsWith('nudge.')) nudge[id.slice(dot + 1)] = value
    else if (id.startsWith('rangeTable.')) rangeTable[id.slice(dot + 1)] = value
    else tools[id.slice(dot + 1)] = value
    const defaultTokens = estimateTextTokens(textById(DEFAULT_PROMPTS, id) ?? '')
    const tokens = estimateTextTokens(value)
    if (defaultTokens > 0 && tokens > defaultTokens * MAX_TEXT_OVERRIDE_RATIO) {
      oversized.push({ id, tokens, defaultTokens })
    }
  }
  return {
    prompts: {
      nudge,
      rangeTable,
      tools,
      toolParamTexts,
      philosophy,
      howToCompressRules,
      tier2DistillRules,
      tier3CondenseRules,
      systemPromptTemplate,
    } as unknown as ResolvedPrompts,
    unknown,
    oversized,
  }
}

/** 诊断行(启动日志与 acp_status 共用一份文案,不各写一套)。 */
export function textOverrideWarningLines(report: TextOverrideReport): string[] {
  const lines: string[] = []
  if (report.unknown.length > 0) {
    lines.push(`textOverrides: ignored ${report.unknown.length} unknown id(s): ${report.unknown.join(', ')} — run ableTextIds() for the accepted ids`)
  }
  for (const item of report.oversized) {
    lines.push(
      `textOverrides: ${item.id} is ~${item.tokens} tokens vs ~${item.defaultTokens} default (${(item.tokens / item.defaultTokens).toFixed(2)}x) — overrides REPLACE the text, so this makes every request heavier`,
    )
  }
  return lines
}
