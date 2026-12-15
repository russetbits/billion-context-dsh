/**
 * M4 — ACP nudge: the kernel's compression recommendation, rendered as an
 * injected user message with a seq-based compressible-range table (D1:
 * "seq is the ref" — DSH has no in-memory message rewrite hook, so the model
 * targets ranges by surface seq rather than by <acp> tags).
 * @module billion-context-dsh/nudge
 */

import {
  COMPRESS_PHILOSOPHY,
  HOW_TO_COMPRESS_RULES,
  TIER2_DISTILL_RULES,
  TIER3_CONDENSE_RULES,
  defaultCountTokens,
  defaultPrompts,
  renderNudgeText,
  type CompressionCore,
  type CompressionState,
  type ContextBreakdown,
  type CoreMessage,
  type NudgeDecision,
} from './kernel/index.ts'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from './state.ts'
import { allLogMessages, eventsToCoreMessages, isCheckpointNode, surfaceEventsOf } from './messages.ts'
import { MIN_CONDENSE_SPAN_TOKENS, belowSurfaceFloor, belowSurfaceFloorFor, buildCompressibleSeqRanges, findOpenTurn, summarySeqOfKernelBlock, surfaceCarrierEntries, surfaceSummary, type FoldPricing, type KernelRangeView, type MediaPriceOf, type SeqCompressibleRange } from './region.ts'
import { mediaPriceViaMeter } from './host-tokens.ts'
import type { HostPressureFacts } from './host-pressure.ts'
import { displayInflation, costSinceLastCompress, lastRequestUsage, providerUsage, type ProviderUsage } from './usage.ts'
import { rememberRangeQuotes } from './range-quote.ts'
import { billPredatesLatestRewrite, foldAwaitingBill } from './usage.ts'
import { sessionEventsOf } from './session-events.ts'
import { foldPricingFor, kernelConfigFor, type KernelConfigInput } from './config.ts'
import { DEFAULT_RESOLVED, renderTemplate, type ResolvedPrompts } from './prompts.ts'
import { PTC_LEAK_CORRECTION, ptcText, type ResolvedCallStyle } from './ptc.ts'

/**
 * B6 nudge 瘦身（2026-09-08 方案 §4 B6）：哲学段与压缩规则段**不进 nudge**——
 * 它们已经住在系统提示与工具描述里（各注一次），每拍复读=同一份文本反复计费
 * （本会话实测：nudge 正文 6.1 KB/次 × 3 = 18.4 KB）。nudge 只留「该压缩了 + 压缩哪些」。
 *
 * kernel 侧的开关 `renderNudgeText(…, { omitGuidance: true })`（src/kernel/nudge-text.ts）
 * 让默认路径根本不再拼这些段。这里只守**模板路径**：宿主一旦覆盖任一 `prompts.nudge`
 * 槽位，整份模板就是我们自己的拼装，其中 `{philosophy}` 之类的占位符仍然被校验器接受
 * （兼容既有覆盖），所以必须剥掉落进正文的指引段，否则 B6 破功。
 */
const GUIDANCE_BLOCKS = [COMPRESS_PHILOSOPHY, HOW_TO_COMPRESS_RULES, TIER2_DISTILL_RULES, TIER3_CONDENSE_RULES] as const

/**
 * B6 剥段集合。默认是四个 kernel 常量;有值槽覆盖时必须传【覆盖后的】值 ——
 * 宿主覆盖 `prompts.philosophy` 后模板里的 `{philosophy}` 填的是自定义哲学,
 * 按 kernel 常量剥会漏掉它,等于把哲学又塞回每一拍 nudge(B6 破功)。
 */
export function guidanceSet(prompts: ResolvedPrompts): string[] {
  const values = [
    prompts.philosophy,
    prompts.howToCompressRules,
    prompts.tier2DistillRules,
    prompts.tier3CondenseRules,
  ]
  return [...new Set([...GUIDANCE_BLOCKS, ...values])]
}

export function stripNudgeGuidance(text: string, blocks: readonly string[] = GUIDANCE_BLOCKS): string {
  let out = text
  for (const block of blocks) out = out.split(block).join('')
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

/** Kernel inputs the nudge path shares with the compress tool. */
export interface NudgeEnvironment extends KernelConfigInput {
  readonly kernel: CompressionCore
  readonly store: AcpStateStore
  /** Resolved prompt templates (optional: falls back to DEFAULT_RESOLVED). */
  readonly prompts?: ResolvedPrompts
  /** How the model can REACH these tools this step (src/ptc.ts); default `native`.
   *  `prompts` must already be the matching variant — the engine swaps both
   *  together in `applyToolCallStyle`. */
  readonly toolCallStyle?: ResolvedCallStyle
  /** Append the one-shot direct-call correction (a leaked XML call was seen). */
  readonly ptcLeakNote?: boolean
  /**
   * Where the HOST backend triggers on this session (src/host-pressure.ts). When
   * present the nudge prints one line naming that ceiling — the usage percentage
   * is printed against the host's own denominator (the raw window), which alone
   * would no longer tell the model who folds the session.
   */
  readonly hostPressure?: HostPressureFacts
}

export interface NudgeOutcome {
  readonly message: UserMessage
  readonly emergency: boolean
}

/**
 * Resolve the best available token count for ACP pressure decisions.
 *
 * Priority chain:
 * 1. Provider-real prompt length: the newest billed request's
 *    `inputTokens + cacheReadTokens + cacheWriteTokens` (src/usage.ts
 *    `lastRequestUsage`), VERBATIM — no local movement added (the pressure figure is
 *    the bill, wherever one exists; every mixed figure shipped as a visible lie).
 *    says what the provider actually received, and the context window is measured
 *    against exactly that — an estimator-grade pressure (any tier below) underprices
 *    CJK-heavy text, so the |Δ| pacing gate reads roughly half the growth the session
 *    really carries and the nudge stays silent long past the point where the UI and the
 *    host backend both see pressure (live 2026-11-29: host UI read 81.6K/31% while the
 *    kernel reported `|change| 16862 < floor 22500`). The forward projection is left in
 *    OUR caliber on purpose: a shrink-then-grow surface within one turn must not be
 *    inflated by the tokenizer ratio that was fitted to the whole prompt (system prompt,
 *    tool registry and AGENTS.md included), or the change gate fires early.
 * 2. `sessionProjections.contextPressure.projectedTokens` — the host's own
 *    context-occupancy display (includes fixed overhead: system prompt, tool
 *    definitions, AGENTS.md, etc.); the fallback while no billed row exists yet.
 * 3. `tokenMeter.measure(session).surfaceTokens` — heuristic surface-only
 *    estimate (pure conversation messages, no fixed overhead). Falls back
 *    when sessionProjections is unavailable or has no provider anchor yet.
 * 4. `defaultCountTokens` character heuristic — last resort for tests and
 *    minimal hosts that lack the token-meter service.
 */
export function resolveTokenCount(agent: Agent, coreMessages: CoreMessage[]): number {
  // 1. Provider-anchored: what the last request really billed, plus our own delta since.
  const session = agent.session as Session | undefined
  if (session !== undefined) {
    const billed = lastRequestUsage(session)
    if (billed !== undefined && billed.tokens > 0) {
      // The ONLY pressure figure the nudge ever prints once a bill exists: the provider's own
      // number, verbatim (rule 2, tightened 2026-12-01). Every mixed figure we tried — bill
      // plus a locally measured surface movement, bill re-based through a fold marker, the
      // movement measured from a re-pointed anchor — was a place for the two calibers to
      // disagree, and each disagreement shipped as a visible lie: a fold that ADDED tokens
      // (session e5e60ad5, 2026-11-30), a total smaller than its own breakdown (92,656t
      // against parts summing to 112.8K). The bill is one step behind the current turn by
      // construction (the nudge renders in the pre-step, before the next request exists) and
      // that lag is honest: the number IS the last request. The compress tool's own result
      // reports the fold's effect immediately; the next bill confirms it.
      return billed.tokens
    }
  }
  // 2. Host projection (the UI number) while nothing has been billed yet.
  const projections = agent.ctx?.get?.('sessionProjections') as
    | { snapshot?: (session: unknown) => { values?: { contextPressure?: { projectedTokens?: number } } } }
    | undefined
  const projected = projections?.snapshot?.(agent.session)?.values?.contextPressure?.projectedTokens
  if (typeof projected === 'number' && projected > 0) return projected

  // 3. Fallback to tokenMeter surfaceTokens (heuristic, no fixed overhead).
  const meter = agent.ctx?.get?.('tokenMeter') as
    | { measure?: (session: unknown) => { surfaceTokens?: number } }
    | undefined
  const surface = meter?.measure?.(agent.session)?.surfaceTokens
  if (typeof surface === 'number' && surface > 0) return surface

  // 4. Last resort: character heuristic.
  return coreMessages.reduce((sum, message) => sum + defaultCountTokens(message.text ?? ''), 0)
}

/**
 * The kernel's decision and live state in the shape the range table needs.
 *
 * The kernel owns the compressible geometry (`nudge.compressibleRanges`); the
 * ref map turns a kernel ref back into a surface seq. Both objects come from
 * the SAME turn — the map must be the one `processTurn` just returned, never a
 * rehydrated store state, or the refs point at ids this surface does not have.
 */
function kernelRangeViewOf(nudge: NudgeDecision, state: CompressionState): KernelRangeView {
  return { ranges: nudge.compressibleRanges ?? [], refs: state.messageRefs }
}

/**
 * A-3：工具名指纹，渲染成 ` · tools: bash×12, read×5`；没有任何工具调用时返回
 * 空串，整段不进行（`{tools}` 占位符落在行尾，空串即行尾无残留）。
 */
function toolsSuffixOf(range: SeqCompressibleRange): string {
  if (range.tools.length === 0) return ''
  const list = range.tools.map((tool) => `${tool.name}\u00d7${tool.count}`).join(', ')
  return ` \u00b7 tools: ${list}`
}

/**
 * Range-row suffix naming the image/file blocks a span carries, so the model
 * does not read "~0 tokens" as "nothing to reclaim" for a picture-heavy span
 * (issue #117). Counts, not prices: the price sits in the token column.
 */
function mediaSuffixOf(range: SeqCompressibleRange): string {
  if (range.images === 0 && range.files === 0 && range.spills === 0 && !range.belowFloor) return ''
  const parts: string[] = []
  if (range.images > 0) parts.push(`+${range.images} image${range.images === 1 ? '' : 's'}`)
  if (range.files > 0) parts.push(`+${range.files} file${range.files === 1 ? '' : 's'}`)
  // Spilled overflow is the opposite signal from an image: the bytes are NOT in
  // the context and are still on disk, so folding this row loses nothing the
  // model cannot re-read narrow. Named last because it argues FOR the fold.
  if (range.spills > 0) parts.push(`${range.spills} spilled`)
  // The opposite warning: this row would leave the model with too little room to
  // work in. Fold a row that still leaves the floor — or fold nothing — rather than
  // strand the working set; the widest row is the one that strands it (a review pass).
  // See DEFAULT_FOLD_FLOOR_PCT in src/region.ts.
  if (range.belowFloor) parts.push('below floor')
  // ` | ` is the separator the same row already uses for the tool/text share
  // column (`[tool X% | text Y%]`) and the one AGENTS.md rule 19 documents; a
  // comma inside the bracket reads as prose.
  return ` [${parts.join(' | ')}]`
}

/**
 * A-9（2026-11-23）：批量口径汇总。
 *
 * 区间表每一行的 `fold ~N` 是「只折这一段要重读多少」，而折多段付的是同一笔
 * （rewrite point 由最早那段决定，保留量反而更少）。实测 2026-11-23 的真机
 * 区间表里，单段净收益全是负数（4426 − 46458），但把整片一起折却是 1.5 次请求
 * 回本 —— 只列单段 fold 等于把模型劝退。这里给出并集收益、共用的一次性成本与
 * 回本次数。
 *
 * `reclaimTokens` 取「不相交子集和」而不是简单相加：kernel 会给出不同粒度的
 * 重叠区间（如 881..951 与 907..941），直接相加会高估收益。按 end 升序贪心选
 * 不相交区间得到的是真实可折量的**下界**，对模型是安全的一侧。
 * `foldCostTokens` 取 union 末段的 suffix 价 —— 批量折的 re-prefill 由最后一段
 * 之后的内容决定，不是各行 fold 之和。
 */
export interface FoldPlan {
  readonly rows: number
  readonly reclaimTokens: number
  /** 一次性成本 = 折后**保留下来的**那部分要重读多少（不是折掉的部分）。 */
  readonly foldCostTokens: number
  /** `foldCostTokens / reclaimTokens` — a REQUEST count, reported for display
   *  (M-3: payback is no longer a gate; the capacity gate is the only one). */
  readonly paybackRequests: number
  /** The same election ranked by RECLAIM instead of payback — the figure the
   *  `condense` route actually lands, because condense takes the OLDEST prefix
   *  rather than the cheapest single row. Reported alongside the payback pick so
   *  the two directions cannot read as one recommendation (the table order is
   *  latest-first, the condense pick is oldest-first, and a lone "best batch"
   *  number made the tool look like it wanted the 3K row while 38K sat in the
   *  same table — live session 2026-12-10). */
  readonly maxReclaimTokens: number
  /** Rows in the max-reclaim election. */
  readonly maxReclaimRows: number
}

/** 手写摘要的常驻成本。2026-11-27 随信息优先口径放宽为 900（恢复对折叠收益的
 *  保守估计——note 是折掉的量里「省不回来」的部分，预算给大只会让 fold-plan
 *  更保守，不会压制 note 本身），与 src/condense-note.ts 的
 *  TYPICAL_HANDOFF_NOTE_TOKENS 保持同一依据。 */
export const TYPICAL_NOTE_TOKENS = 900

/**
 * The row that CONTAINS `range`, if any. Kernel ranges are cut at user turns and at
 * protected rows, so one stretch of work can appear as both a wide span and a narrower
 * span inside it (live 2026-12-10: `82msg 38253t` contained `40msg 16708t`). Folding the
 * narrow row after the wide one pays a second fold for work already removed, so the table
 * marks it. A pure function so the test pins the same judgement the renderer makes.
 */
export function nestedContainerOf<T extends { readonly start: number; readonly end: number }>(
  ranges: readonly T[],
  range: T,
): T | undefined {
  return ranges.find((other) => other !== range
    && other.start <= range.start
    && other.end >= range.end
    && (other.start < range.start || other.end > range.end))
}

/**
 * A-9 / M-1（2026-11-23~24）：批量折叠计划。
 *
 * 判定口径是**比例**，不是「压了有没有收益」这种二元问题：
 *   保留下来的量 = suffix[start] − Σ(折掉) + note      ← 下一请求要重读的量
 *   每请求收益   = Σ(折掉) − note
 *   回本次数     = 保留量 / 每请求收益
 * 只要 Σ 足够大，保留量就足够小，回本很快；反过来，表面尾部一段小内容虽然
 * 重读成本接近 0，但也省不下多少。所以选段的标准是**回本次数最小**，而不是
 * 「折得最多」或「成本最低」。
 *
 * `suffix[start]` 用 `foldCostTokens + tokens` 还原：`foldCostTokens` 是
 * rewrite point（该段 end 之后）的价，加上该段自身的 tokens 正好是它 START
 * 之后的全部可见量。
 *
 * 候选必须来自**全部**可压段（调用方不要先 slice），否则最优下界可能落在被
 * 截掉的后半段里 —— 真机上最老 6 段恰好最碎、fold 价最高。
 */
export function foldPlanOf(
  ranges: readonly SeqCompressibleRange[],
  notesTokens: number = TYPICAL_NOTE_TOKENS,
  pricing?: FoldPricing,
  session?: Session,
): FoldPlan | null {
  // 低于 floor 的段 compress/condense 都会拒（`belowWorkingSetFloor`），把它们算进
  // 批量计划只会给出一份必被驳回的方案 —— 交叉评审 2026-11-24 指出新算法「取满」
  // 会系统性偏向这种段。
  const usable = ranges.filter((range) => !range.belowFloor)
  if (usable.length === 0) return null
  const ordered = [...usable].sort((a, b) => a.start - b.start)
  const floor = pricing?.floorTokens
  // The batch floor gate below must judge in the SAME caliber the spans are priced in:
  // `floor` is a provider amount, `surfaceTotal`/`kept` are local estimates. Without a
  // session there is no paired billed/surface sample, and `billedRatioOf` would answer
  // exactly 1 — so the raw predicate IS the ratio-1 case, not a degraded path.
  const belowFloorOf = (total: number, keptLocal: number): boolean => (
    session === undefined
      ? belowSurfaceFloor(total, keptLocal, floor)
      : belowSurfaceFloorFor(session, total, keptLocal, floor)
  )
  let best: { payback: number; reclaim: number; cost: number; set: SeqCompressibleRange[] } | null = null
  // Same candidates, opposite objective. Payback answers "what is cheapest to do",
  // reclaim answers "what frees the most" — and `condense` is the second question.
  let biggest: { reclaim: number; cost: number; set: SeqCompressibleRange[] } | null = null
  for (let index = 0; index < ordered.length; index += 1) {
    // 从 head 起按 seq 升序贪心取互不相交的段：同一 head 下多折一段只增
    // 收益、不增重读成本（它本来就在 suffix 里），所以取满是正确的。
    const set: SeqCompressibleRange[] = []
    let lastEnd = Number.NEGATIVE_INFINITY
    for (let cursor = index; cursor < ordered.length; cursor += 1) {
      const range = ordered[cursor]!
      if (range.start <= lastEnd) continue
      set.push(range)
      lastEnd = range.end
    }
    // The NET saving, not the folded volume: rows the host re-injects (instruction
    // baseline, skill catalog) come straight back, so folding them saves nothing
    // (an earlier pass P2 — the payback denominator used to be the raw folded tokens).
    // A caller that hands us a range without the reinject column (a hand-built
    // fixture, a partial projection) reads `net = folded`, which is the honest
    // zero-allowance reading rather than a NaN.
    const netOf = (range: SeqCompressibleRange): number => range.netSavingTokens
      ?? Math.max(0, range.tokens - (range.reinjectTokens ?? 0))
    const reclaim = set.reduce((sum, range) => sum + netOf(range), 0)
    if (reclaim <= notesTokens) continue
    // Batch merge price (measured 2026-11-27, probe-batch fixture): a multi-span
    // batch's durable replace rewrites the surface at the EARLIEST span's start
    // edge, so the one re-prefill is everything after that edge minus what the
    // fold removes. `earliest` IS that span. The greedy walk is keyed on `head`
    // — SEQ VALUE order — while the surface is locally NON-MONOTONIC in seq values
    // after a replace (a checkpoint node written in place carries a much higher seq
    // than its neighbours), so `set[0]` is not necessarily the earliest SURFACE
    // span: a value-ordered head under-quotes the re-prefill (cross-review
    // 2026-11-28, both reviewers). `foldCostTokens` is `surfaceSuffixTokens[endIndex + 1]`
    // (rule 3) and decreases as position moves later, so the LARGEST value in the
    // set is its earliest-position span. On a monotonic surface that is `set[0]`
    // and the number is unchanged.
    const earliest = set.reduce(
      (front, range) => (range.foldCostTokens - (range.reinjectTokens ?? 0)
        > front.foldCostTokens - (front.reinjectTokens ?? 0)
        ? range
        : front),
      set[0]!,
    )
    // `foldCostTokens` now carries the re-inject allowance too, so the pure suffix is
    // `foldCostTokens − reinjectTokens`; the earliest span's own folded volume is
    // `tokens` (re-injected rows are inside it).
    const suffixAtStart = earliest.tokens + earliest.foldCostTokens - (earliest.reinjectTokens ?? 0)
    // For a single-span set this reduces to `earliest.foldCostTokens` exactly
    // (tokens + suffix-after-end = suffix at the start, for a contiguous span);
    // the H1 form read the LAST span's end instead and dropped the kept rows
    // between the spans, under-pricing a 6-row live batch by ~3×.
    const cost = Math.max(0, suffixAtStart - reclaim)
    // THE SAME gate `pickCondenseSpan` applies, on the BATCH's own numbers:
    // the capacity (working-set floor) gate — M-3 (2026-11-25) removed the payback /
    // cost ceilings as gates, so the recommendation here and the tool's verdict can
    // no longer disagree on them.
    // `liveAfterFoldTokens` already ADDS the re-inject allowance, so the surface total
    // is live-after + folded − re-injected (an earlier pass P1: the row's live figure and the
    // total must read the same quantity or the floor gate drifts).
    const surfaceTotal = earliest.liveAfterFoldTokens + earliest.tokens - (earliest.reinjectTokens ?? 0)
    const kept = Math.max(0, surfaceTotal - reclaim - notesTokens)
    if (reclaim < MIN_CONDENSE_SPAN_TOKENS) continue
    if (belowFloorOf(surfaceTotal, kept)) continue
    if (biggest === null || reclaim > biggest.reclaim + 1e-9
      || (Math.abs(reclaim - biggest.reclaim) < 1e-9 && cost < biggest.cost)) {
      biggest = { reclaim, cost, set }
    }
    const payback = cost / reclaim
    if (best === null || payback < best.payback - 1e-9
      || (Math.abs(payback - best.payback) < 1e-9 && reclaim > best.reclaim)) {
      best = { payback, reclaim, cost, set }
    }
  }
  if (best === null) return null
  return {
    rows: best.set.length,
    reclaimTokens: best.reclaim,
    foldCostTokens: Math.round(best.cost),
    paybackRequests: best.payback,
    maxReclaimTokens: Math.round(biggest?.reclaim ?? best.reclaim),
    maxReclaimRows: biggest?.set.length ?? best.set.length,
  }
}

/**
 * Lazy per-seq media price. The FIRST lookup triggers one meter measurement, so
 * the range walk only asks about seqs that really carry an attachment — a
 * media-free session never pays for the measurement (issue #117, issue #110).
 * Exported for the context-overflow recovery path, which ranks ranges with the
 * same vocabulary as the nudge table.
 */
export function meterMediaPriceResolver(
  agent: Agent,
  session: import('@deepseek-ai/dsh-session').Session,
): MediaPriceOf {
  let prices: ReadonlyMap<number, number> | null = null
  return (seq: number) => {
    if (prices === null) prices = mediaPriceViaMeter(session, agent.ctx)
    return prices.get(seq) ?? 0
  }
}

/**
 * `1.0` — the payback period in requests (`foldCost / tokens`), one decimal. `—` when the
 * row removes nothing (a ratio against zero is meaningless, not infinite on screen).
 *
 * NOT the same function as `condense-note.ts:formatPayback` on purpose: that one feeds refuse/
 * recommend COPY and returns `∞`, because "it never pays back" is the fact being stated;
 * this one fills a TABLE CELL where a zero-span row simply has no ratio, so `—` is right
 * and `∞` would read as a measured value. Keep both intents; do not merge them.
 */
function paybackTextOf(foldCostTokens: number, tokens: number): string {
  if (tokens <= 0) return '—'
  const value = foldCostTokens / tokens
  if (!Number.isFinite(value)) return '—'
  return (Math.round(value * 10) / 10).toFixed(1)
}

/**
 * Render the compressible-range table as seq refs for the model.
 *
 * The spans are the kernel's own (`compressibleRanges`, translated to surface
 * seqs) with the host guards applied on top — see buildCompressibleSeqRanges.
 * This function used to self-compute them from the surface as a labeled
 * `STOPGAP:` workaround for kernel ref-map drift; that drift is fixed in our kernel
 * (acp-kernel #207) and the workaround is gone (rule 11).
 */
export function rangeTable(
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts = DEFAULT_RESOLVED,
  mediaPriceOf?: MediaPriceOf,
  foldPricing?: FoldPricing,
): string {
  // Table-election alignment (2026-11-27, live session seq4356→4376): the
  // distillation candidates (the ACTIVE block carriers) are visible to the
  // condense election but stay OUT of `buildCompressibleSeqRanges`' geometry
  // (checkpoints are their own class, rule 3), so the model could never see
  // them as a table choice — and rule 7 makes distillation an EXPLICIT act.
  // Advertise the oldest..newest carrier pair as a dedicated `distill` line so
  // the model can point the call itself; block refs are what acp_status's
  // One caliber for every number this table prints: the provider-billed one, the same
  // `live` / `peak` / `window` vocabulary acp_status reports. A row counted with
  // `defaultCountTokens` and a live figure billed by the provider are two different
  // units in one sentence, and the model cannot put them in the same payback arithmetic
  // (an earlier pass P3). Gates stay on the local count — they are internal thresholds.
  const paired = displayInflation(session)
  const ratio = paired ?? 1
  const billed = (tokens: number): number => Math.round(tokens * ratio)
  // `netSavingTokens` is absent on a hand-built range (test fixture, partial
  // projection): read it as folded-minus-no-allowance, never NaN.
  const netOf = (range: SeqCompressibleRange): number => range.netSavingTokens
    ?? Math.max(0, range.tokens - (range.reinjectTokens ?? 0))
  // Checkpoint seqs row shows. Computed BEFORE the early returns so an empty
  // table still carries the line (fragmented surface = the case where the
  // explicit call is the only working move). Read-only: log-derived.
  // A barrier is a carrier the model can still SEE. `surfaceCarrierEntries` is the single
  // source of that predicate (src/region.ts): counting the log-derived registry instead made
  // the obstacle line name 186 barriers on a surface holding 3 checkpoint nodes. Already in
  // surface order, so the endpoints below are positional without a second sort.
  const carriersOnSurface = surfaceCarrierEntries(session)
  // Block-id-less carriers count here: the obstacle line says how many barriers the surface
  // is chopped into, a geometry fact independent of whether a distill span can be named.
  const liveCarriers = carriersOnSurface.length
  // A tier-2 distill span is actionable only when BOTH edges carry the kernel block id:
  // `startSeq` must resolve to a plain row and `endSeq` to a block ref. Blocks recovered
  // from a legacy row with no block ledger, or a checkpoint carried by the host's own
  // backend, have none — printing `startSeq: 'null'` handed the model a token it could not
  // execute (live 2026-11-29, and the dead row stayed in the nudge for 13 blocks). The gate
  // is the SELECTED pair, not the ledger count: a carrier can hold a block id and still be
  // off the surface, and indexing an empty selection would throw here.
  const distillable = carriersOnSurface.filter((carrier) => typeof carrier.entry.kernelBlockId === 'string')
  let distillLine: string | null = null
  if (distillable.length >= 2) {
    const head = distillable[0]!
    const tail = distillable[distillable.length - 1]!
    if (head.entry.kernelBlockId !== tail.entry.kernelBlockId) {
      // The endpoints are SURFACE POSITIONS, and a checkpoint node carries a HIGHER seq
      // than the neighbours it was replaced into — so a positionally ascending span can
      // read `start > end` in values (live 2026-11-25/26, and again 2026-11-29 with three
      // carriers printed as `b210..b209`). `resolveSurfaceRange` judges a span by position
      // only, so this pair is executable as printed. A model following its seq instinct and
      // swapping the ids does NOT throw — `applyCompression` detects the reversal, swaps the
      // edges back and reports it (`seqs … were reversed — swapped`, src/condense-apply.ts)
      // — but the repaired span is not the span the model meant to shadow. So print the
      // checkpoint seqs ascending (they are a location, not a boundary) and say plainly that
      // the two ids must be copied verbatim.
      const seqs = distillable.map((carrier) => carrier.entry.summarySeq as number).sort((a, b) => a - b)
      const ids = distillable.map((carrier) => carrier.entry.kernelBlockId as string)
      const listed = ids.length <= 10 ? ids.join(', ') : ids.slice(0, 10).join(', ') + ', …'
      distillLine = 'distill: ' + head.entry.kernelBlockId + '..' + tail.entry.kernelBlockId
        + ` — ${distillable.length} active blocks (${listed}, checkpoint seqs ${seqs[0]!}..${seqs[seqs.length - 1]!})`
        + ' — endpoints are surface POSITIONS, so the first id may carry a HIGHER seq than the last: copy both ids verbatim, never swap them by seq.'
        + ' Explicit tier-2 distill: compress({ content: [{ startSeq: \'' + head.entry.kernelBlockId + '\', endSeq: \'' + tail.entry.kernelBlockId + '\', summary: \'<note>\' }] }) — the originals behind those blocks stop being readable at message level; acp_status shows every block\'s Checkpoint seq.'
    }
  }
  // Duplicate spans (the kernel's multi-call sub-id edges for ONE seq range) are removed by
  // `buildCompressibleSeqRanges` itself, so the six rows the model sees are six different
  // stretches of work AND every other caller sees the same deduped list — one source, no
  // second filter to drift out of sync (a review pass).
  const allRanges = buildCompressibleSeqRanges(
    session,
    kernelView,
    {
      ...(mediaPriceOf === undefined ? {} : { mediaPriceOf }),
      // Stale instruction rows (superseded AGENTS.md injections, superseded skill
      // catalogs) are foldable for real — folding one while its newest copy stays
      // visible never re-triggers an injection (rule 16, live-measured) — so they
      // must not chop a span into fragments here. `compressibleSegmentsOf` still
      // flushes at the CURRENT copy of every scope: that copy sits in
      // `protectedSurfaceSeqs` AND outside `staleInstructionRowsOf`, so the newest
      // row remains a wall on every path and no offered span can cover it.
      foldStaleInstructionRows: true,
      // A row's price is the surface suffix after its END edge. The fixed request
      // head sits BEFORE every rewrite point, so it is outside this price; adding
      // the paired overhead here double-counted it (a review pass B1; the older
      // overhead-inclusive price still read ~2.8x under on a real fold).
      foldPricing,
    },
  )
  // 零范围:整块省略(保留现状的提前返回与 nudge 尾部 '\n')。
  // EXCEPTION — the distill line: a fragmented surface (zero rows) is exactly
  // where the explicit distill call is the ONLY working move, so the line is
  // computed BEFORE the early returns and survives them alone.
  const distillOnlyTable = (): string => distillLine === null
    ? ''
    : [
        '',
        renderTemplate(prompts.rangeTable.header, { surface: surfaceSummary(session) }),
        distillLine,
        prompts.rangeTable.footer,
      ].join('\n')
  // 没有一行单独够大、但整条 surface 上确实存在的段。它们不是「不可折」——`condense`
  // 选举的是最老的前缀，`chunkItems` 会把挨着的小段连着前缀一起吸收进同一批，
  // 所以只要前缀累计过阈值就折得掉。不说出来，模型看到空表就会以为无路可走，
  // 而唯一有效的动作恰恰是 condense。
  const strandedRanges = allRanges.filter((range) => range.tokens < MIN_CONDENSE_SPAN_TOKENS)
  const strandedTokens = strandedRanges.reduce((sum, range) => sum + range.tokens, 0)
  const strandedLine: string[] = strandedRanges.length === 0
    ? []
    : ['below-floor: ' + strandedRanges.length + ' span(s), ~' + billed(strandedTokens) + 't in total \u2014 each too small for a row of its own (a note-carrying fold needs ' + billed(MIN_CONDENSE_SPAN_TOKENS) + 't), but `condense` folds the oldest prefix and absorbs these spans into that batch, so none of them is unreachable.']
  const withStranded = (table: string): string => strandedLine.length === 0
    ? table
    : [table, ...strandedLine].filter((line) => line !== '').join('\n')
  if (allRanges.length === 0) return withStranded(distillOnlyTable())
  // 低于 MIN_CONDENSE_SPAN_TOKENS 的行在 condense 选举里永远不可当选：选举的
  // capacity 闸第一半要求 folded >= 该阈值（condense-elect 的三闸之一），而表行
  // 是模型 condense/content 选举的唯一输入，列出来只会占行数并误导模型去选一段
  // 必被拒的跨度（实机出现过 `seq 8937..8937 · 25t · payback
  // 488.5` 这种死行）。唯一例外是 cross-barrier distill 顺带折 gap，它不依赖表行。
  // 0 候选时走上面的空表提前返回。
  const candidates = allRanges.filter((range) => range.tokens >= MIN_CONDENSE_SPAN_TOKENS)
  if (candidates.length === 0) return withStranded(distillOnlyTable())
  // Cheapest rewrite point FIRST, not oldest first (cross-review 2026-11-24 G1).
  // `foldCostTokens` is everything after the rewrite point, so ascending order is
  // also the latest-first order: an earlier rewrite point re-reads more. The old
  // `slice(0, 6)` on an oldest-first array showed the six MOST EXPENSIVE rows while
  // the same payload's footer told the model to prefer the LATEST ones — the table
  // and its own advice disagreed, and the model followed the table.
  const ranges = [...candidates]
    .sort((a, b) => a.foldCostTokens - b.foldCostTokens || a.start - b.start)
    .slice(0, 6)
  // 计划只对**表里列出的**这几段求和：rows 与 reclaim 必须是模型看得见的东西。
  // 用全量候选会算出「27 段一次折」这种表里根本没显示的承诺，指不出去就是误导。
  // prefix fold 落地后 condense 折的是**最老的前缀**：它跨几段由 guard 与 floor
  // 决定，与表里这 6 行不是同一个集合，所以 plan 仍然只按可见行计价——这行教的是
  // content 路径的批量承诺，不是 condense 的跨度。
  const plan = foldPlanOf(ranges, TYPICAL_NOTE_TOKENS, foldPricing, session)
  // Barriers that a fragment surface strands. `surfaceCarrierEntries` rebuilds the ledger from
  // the log and never writes the surface, so this stays a read-only computation.
  // The condition is "a plain batch cannot pass the gates", not "every row is tiny":
  // rows can be large and still unreachable (a long protected tail makes every rewrite
  // point too expensive), and in that case the cross-barrier fold is still the way out.
  const obstacleLine = liveCarriers >= 2 && plan === null
    ? [`obstacle: barriers ${liveCarriers}, no plain fold clears the working-set gate (each foldable stretch is under the ${billed(MIN_CONDENSE_SPAN_TOKENS)}t a note-carrying fold needs) \u2014 distill explicitly instead: `
      + (distillLine === null
        // No two carriers on the surface carry a block id, so there is no distill line to
        // point at — sending the model to look for one would be a dead reference.
        ? `name single carriers instead: compress({ content: [{ startSeq: 'bN', summary }] }) over the checkpoint seqs acp_status lists (block-id boundaries are the tier-2 distill path — condense itself refuses to fold across them).`
        : 'copy the endpoints from the distill line below (block-id boundaries are the tier-2 distill path — condense itself refuses to fold across them).')]
    : []
  const lineTexts = ranges.map((range) =>
    renderTemplate(prompts.rangeTable.line, {
      start: range.start,
      end: range.end,
      count: range.count,
      tokens: billed(range.tokens),
      // EXACT: characters are counted, never estimated. Tokens above are our
      // CJK-biased estimate converted by the measured ratio — close, not certain.
      chars: range.chars.toLocaleString('en-US'),
      toolPct: range.toolPct,
      textPct: 100 - range.toolPct,
      media: mediaSuffixOf(range),
      foldCost: billed(range.foldCostTokens),
      // Payback period in REQUESTS: the re-prefill is paid once and the saving applies
      // to every later request, so `cost / saving` is the number of requests after
      // which the fold is ahead. Printed next to the cost because on a wide surface the
      // cost column alone reads "this fold costs more than it saves" — which is exactly
      // the misreading the payback number removes (the cost is one-time, the saving is not).
      payback: paybackTextOf(range.foldCostTokens, netOf(range)),
      tools: toolsSuffixOf(range),
    }),
  )
  // Rows can NEST: the kernel splits a stretch of work at user turns and at protected
  // rows, so the same messages show up as both a wide span and a narrower one inside it
  // (live 2026-12-10: `82msg 38253t` contained `40msg 16708t`, `21msg 16864t` and two
  // smaller ones). Folded one at a time, the narrow row pays a SECOND fold for work the
  // wide row already removed. Marked rather than deleted: a narrow row is the right
  // choice when only that part is consumed, and the model is the one who knows.
  const lines = lineTexts.map((text, index) => {
    const container = nestedContainerOf(ranges, ranges[index]!)
    return container === undefined
      ? text
      : text + ' \u2282 inside seq ' + container.start + '..' + container.end + ' (folding that row already takes this one)'
  })
  // Stamp ONLY what the rows actually printed. The default template no longer carries a cost
  // column, so on the default path nothing was ever shown to the model: remembering a quote
  // nobody read would make the fold result compare a real cost against a phantom price, which
  // is worse than printing nothing. Passing the empty list also CLEARS the map, so a stale
  // quote from an earlier turn that printed a cost column cannot survive into a turn that
  // did not print one. A custom `prompts.rangeTable.line` that keeps `{foldCost}` is the only
  // case where the comparison means something, and it still works.
  const printedQuotes = prompts.rangeTable.line.includes('{foldCost}')
    // Store what the row PRINTED (the billed conversion), not the local figure — the
    // fold result compares the cost actually paid against the quote the model read, and
    // with a paired ratio != 1 those two differ by exactly the caliber the ruling bans.
    //
    // The conversion here is the DISPLAY ratio on purpose (a review pass asked for the
    // safety ratio's upper-bound semantics instead). "Quote" means the number the model
    // was shown; substituting a more conservative number would make the fold result
    // report a quote nobody ever read. When the real bill exceeds that quote, the
    // result line SHOULD say so — that gap is the honest version of the caliber split,
    // and this stamp only exists for custom templates that still render {foldCost}.
    ? ranges.map((range) => ({ start: range.start, end: range.end, foldCostTokens: billed(range.foldCostTokens) }))
    : []
  const tableNodes = session.surface.nodes
  rememberRangeQuotes(
    session,
    printedQuotes,
    (tableNodes[tableNodes.length - 1] as number) ?? 0,
  )
  return [
    // 前导空串元素产生 nudge 中范围表前的唯一空行(§4:parts 层不再加分隔)。
    '',
    renderTemplate(prompts.rangeTable.header, { surface: surfaceSummary(session) }),
    // What each number IS, said once and plainly. The token figure is our own
    // counter converted by the measured ratio (an estimate, CJK-biased); the
    // character count is measured, not guessed. The model does arithmetic on
    // these, so it must know which one it can trust.
    paired === undefined
      // No bill has been paired yet, so NO provider number has touched these
      // figures — saying "calibrated by the last provider bill" here would be a
      // plain lie, and the model would treat a part-larger-than-whole number as
      // comparable (a review pass F6).
      ? 'Row size: the token figure is a RAW LOCAL ESTIMATE (no provider bill paired yet, so the rows can add up to MORE than the billed Context above); the "exact Nch" character count is MEASURED.'
      : 'Row size: the token figure is an ESTIMATE (our counter, calibrated by the last provider bill); the "exact Nch" character count is MEASURED.',
    renderTemplate(prompts.rangeTable.title, { count: ranges.length }),
    ...lines,
    ...(plan === null
      ? []
      : [renderTemplate(prompts.rangeTable.plan, {
          rows: plan.rows,
          reclaim: billed(plan.reclaimTokens),
          fold: billed(plan.foldCostTokens),
          payback: plan.paybackRequests.toFixed(1),
          maxReclaim: billed(plan.maxReclaimTokens),
          maxRows: plan.maxReclaimRows,
        })]),
    // The explicit DISTILL candidate (table-election alignment, 2026-11-27): a
    // dedicated line advertising the oldest..newest carrier pair so the model
    // can point a tier-2 call itself instead of hoping the election picks it.
    ...(distillLine === null ? [] : [distillLine]),
    // A FRAGMENTED surface is a different failure from an expensive one: every gap is
    // under the note-carrying minimum, so no plain fold can qualify no matter how long
    // the model waits. The move that still works is folding ACROSS the carriers, which
    // distils them (tier 2 — the originals behind them are gone). Advertised separately
    // from the rows because it is NOT a row and must not be compared with one.
    ...obstacleLine,
    ...strandedLine,
    prompts.rangeTable.footer,
  ].join('\n')
}

/**
 * The token count driving pressure decisions (and, through `processTurn`, every
 * range-row size the nudge prints). G1 口径注释（M-3）：这个数与 acp_status 的
 * `Request input sizes` 行同源（同一 tokenCount 进 kernel 状态），都是估算——
 * provider 侧 window 压力可能有出入，计费请求头才是权威。
 *
 * 数值来源：`resolveTokenCount`——最新 provider 账单原文（纯账单口径，涨跌都以账单
 * 对账单比较）；只在会话尚无任何账单时才走 projection/meter/字符启发式回退链。
 */
function measuredTokenCount(agent: Agent, coreMessages: CoreMessage[]): number {
  return resolveTokenCount(agent, coreMessages)
}

/**
 * The checkpoint node's own text — the framed summary the request actually carries.
 *
 * Read structurally instead of through `eventsToCoreMessages`: that projector walks the whole
 * conversation to pair tool calls with results and classify kinds, which a single `user/message`
 * row carrying one text block does not need (and this runs on every `agent/pre-step`).
 */
export function checkpointNodeText(event: Parameters<typeof isCheckpointNode>[0]): string {
  const content = (event.data as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        const text = (block as { text?: unknown }).text
        return typeof text === 'string' ? text : ''
      })
      .join('')
  }
  return ''
}

/**
 * Compute a SURFACE-ONLY context breakdown for display, aligned with
 * `acp_status` (kernel `buildStatusReport`/`renderOverview`).
 *
 * The kernel's own `computeContextBreakdown` (which the nudge text renders)
 * walks the message array it is fed — and `buildNudge` feeds it the FULL log
 * (`allLogMessages`, needed so T2/T3 distillation can anchor every block). So
 * a session with compressed blocks reports HISTORICAL totals there: every
 * original tool/text message already absorbed into a block is counted again,
 * e.g. `85.2K tool` for ~8.5K of live tool context. `acp_status` instead feeds
 * `buildStatusReport` the VISIBLE surface + active-block summaries, so its
 * breakdown reads the true current context. This function reproduces that
 * visible-surface reality for the nudge line so the two tools agree.
 *
 * Classification replicates kernel `computeContextBreakdown` (tool-call/
 * tool-result → tool, `system` role → system, `` code `` fence in text →
 * code, else text). SUMMARIES are the exception, twice over:
 *
 * - Kernel detects them by a `[Compressed conversation section]` text prefix, which never
 *   matches a DSH checkpoint node (ours carries `SUMMARY_FRAME_PREFIX` +
 *   `compactCheckpointSource`), so the kernel-side count reads 0 here.
 * - Counting them from kernel state (`state.blocks.filter(active)`) errs the other way:
 *   a block stays `active` even after a LATER fold folds its own checkpoint node away, so
 *   its summary is added although that text is no longer in the request at all. Live
 *   session 2026-11-29: 252 durable compactions, 215 of their carriers folded away, and
 *   the nudge printed `218K summaries` while the 37 carriers actually in the request were
 *   ~108K — which is essentially the whole billed prompt — and the sections summed to 253K
 *   against a 106K `total`.
 *
 * The only honest source is the checkpoint nodes the request itself carries, so the caller
 * passes their framed text in rather than a state object.
*/
export function computeSurfaceBreakdown(
  messages: readonly CoreMessage[],
  checkpointSummaries: readonly string[],
  total: number,
  change: number,
): ContextBreakdown {
  let system = 0
  let tool = 0
  let code = 0
  let text = 0
  for (const message of messages) {
    const tokens = defaultCountTokens(message.text ?? '')
    if (message.contentType === 'tool-call' || message.contentType === 'tool-result') {
      tool += tokens
    } else if (message.role === 'system') {
      system += tokens
    } else if ((message.text ?? '').includes('```')) {
      code += tokens
    } else {
      text += tokens
    }
  }
  // One checkpoint node per block still occupying the surface: a block folded away by a later
  // distill contributes nothing here, even while kernel state still calls it `active`.
  const summaries = checkpointSummaries.reduce((sum, summary) => sum + defaultCountTokens(summary), 0)
  return { system, tool, summaries, code, text, total, change }
}

/**
 * Max emergency nudge injections within a single user turn. Bounds the
 * positive-feedback loop where an unrelieved ≥emergency-threshold pressure
 * re-injects a durable emergency nudge on every pre-step forever (issue #108).
 * Mirrors billion-context-pi commit 414acd1 (cap emergency nudge injections per
 * user turn). Normal-pressure nudges remain limited to one per turn regardless.
 */
export const EMERGENCY_NUDGE_MAX_PER_TURN = 3

/**
 * The user-turn number in which this session's per-turn emergency budget was
 * last spent, keyed by the SESSION OBJECT and held weakly so an ended session's
 * entry is reclaimed with it (same shape as `pendingFoldQuote` in usage.ts).
 * Keying by object also fixes the false positive a session-id key had: a
 * resumed session with the same id but a NEW object inherited the previous
 * object's "budget spent" state and the panel promised a hold that was not
 * there (round-2 audit 2026-12-15). A turn-scoped entry makes a stale one
 * harmless: a new user turn changes the number and the disclosure disappears
 * by itself.
 */
const emergencyCapTurn = new WeakMap<Session, number>()

/** TRUE when this session's emergency budget for its current user turn is spent. */
export function emergencyCapSpent(session: Session): boolean {
  const turn = emergencyCapTurn.get(session)
  if (turn === undefined) return false
  return turn === (findOpenTurn(sessionEventsOf(session)) ?? 0)
}


/**
 * 方案 D layer 1 — the HARD emergency nudge rider. The kernel's own emergency
 * copy ("compress now") is still phrased as a recommendation; once the host's
 * compaction-basic passive fallback is disabled, this line is the only thing
 * standing between a ≥emergency-threshold session and a provider 400. It is an
 * ACTION INSTRUCTION, not advice: the model must call compress with a condense
 * IN THIS STEP. Rendered after the kernel text (never replacing it) and passed
 * through the PTC call-shape rewrite like every other model-visible line, so
 * the call form matches the session's calling convention.
 */
export const EMERGENCY_ACTION_RIDER_NATIVE =
  'ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ condense: { summary } }) NOW, before doing anything else in this turn — the next request may be rejected outright if you do not. Fold a row that STILL LEAVES the floor (a non-below-floor row in the table; if every row is below floor, pick the one the table says does not strand the working set).'

/**
 * The same rider for an emergency whose range table has NO row at all. The
 * normal rider closes by pointing at "a row in the table", and the kernel's
 * zero-row notice says there is no row to point at — three sentences arguing
 * with one another. This copy names the tool that works without a named row
 * (condense elects a span itself) instead of a table row that does not exist
 * (audit 2026-12-15, round 3).
 *
 * Deliberately NO cause clause: a zero-row table is not always a "chopped
 * surface" — `mergeRangesToThreshold` also drops every row when each sits under
 * `minCompressRange`, and protected-only surfaces print a row that cannot fold.
 * Naming one cause made the sentence false in the other cases (round-4 audit
 * 2026-12-15). Nor does it say "oldest": the cross-barrier fallback elects from
 * the last carrier backwards (`condense-elect.ts` `crossBarrierGeometry`).
 */
export const EMERGENCY_ACTION_RIDER_NO_ROWS =
  'ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ condense: { summary } }) NOW, before doing anything else in this turn — the next request may be rejected outright if you do not. There is no foldable row in the range table right now; condense elects a span without naming one.'

/**
 * The rider for the third table shape: no plain row survives, but `rangeTable`
 * keeps its `distill: bN..bM` line (the fragmented-surface exception). The
 * table then names a BLOCK PAIR, and `condense` refuses to cross that barrier —
 * so a condense instruction here argues with the table it is printed beside
 * (round-4 audit 2026-12-15).
 */
export const EMERGENCY_ACTION_RIDER_DISTILL =
  "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) NOW, before doing anything else in this turn — the next request may be rejected outright if you do not. The table lists no plain row; distill the block pair it names."

// 这里刻意没有一份手写的 PTC 孪生句。真实渲染（`buildNudgeText`）把原生文案过一遍
// `ptcText(…, style)`，按会话约定改写调用形状；在这里再写一份字面量就是一份没人读的
// 拷贝，针对它的测试也会在改写本身坏掉时保持绿色。

/**
 * Per-turn injection gate: WHICH turn the last normal nudge went out on, and at
 * what pressure tier.
 *
 * B-2（2026-11-23）：记 turn 而不记档位，会让「同一个 turn 内档位的升级」被自己
 * 吞掉 —— soft 档在 turn 开始时发一条，随后压力继续爬过 maxPct，真正的 hard
 * 催促却因为 `lastNudgeTurn === turn` 直接 return。存档位后只有「同 turn 且档位
 * 不升」才节流，升级仍能落地（acp-rs orchestrator.rs:532 同口径）。
 */
export interface NudgeGate {
  readonly turn: number
  /** 0 = soft（minPct 以上）、1 = hard（maxPct 以上）、2 = emergency。 */
  readonly tier: number
}

/**
 * The message list EVERY kernel path is fed — the one projection, shared by the nudge and
 * the compress paths so the two can never disagree about which history exists.
 *
 * It is the FULL log: T2/T3 distillation must anchor every block, and our own shadowed
 * originals stay for exactly that reason (`recall` still searches them).
 *
 * Rows a SECOND backend folded are NOT deleted here. Deleting them made the kernel feed
 * diverge from the compress feed (split-brain: two histories for one session) and, worse,
 * made `syncBlocks` see our block's messages as missing and DEACTIVATE our own block when
 * a foreign fold swallowed the stretch we had already folded. The foreign span instead
 * enters `state.blocks` as an OPAQUE block (src/state.ts, `native-<compactionId>`), so
 * `coveredMessageIds` keeps those rows out of the compressible geometry without ever
 * removing them from the feed — and `pendingByTier` refuses to recommend an opaque block,
 * which is what killed the live `ready: T1 816957` on a 98K surface.
 */
export function engineLogMessages(
  session: import('@deepseek-ai/dsh-session').Session,
): CoreMessage[] {
  return allLogMessages(session)
}

/**
 * Same numbers as the frame line, exposed as template values so a host override of
 * `prompts.nudge.normal` can state the whole pressure picture in ONE line instead of
 * getting one percentage and guessing at the rest.
 *
 * ONE denominator: the raw window. `ceiling` (the host's trigger line) is offered as an
 * absolute token count only — a percentage over it is the second denominator that made a
 * live session read `58%（占可用预算）` against the host UI's 31% and conclude the
 * arithmetic was broken.
 */
export interface PressureFrameValues {
  readonly tokens: number
  /** `tokens ÷ raw`, percent — the only occupancy percentage this frame prints. */
  readonly windowPct: number
  readonly ceiling: number
  readonly raw: number
  readonly room: number
  readonly change: string
  /** Where the host line sits in the window (`ceiling ÷ raw`), percent. */
  readonly linePct: number
  /** How much of the WINDOW is left before that line (`room ÷ raw`), percent. */
  readonly leftPct: number
}

/** Build the frame values; without a host ceiling the ceiling IS the window. */
export function pressureFrameValues(
  facts: HostPressureFacts | undefined,
  tokenCount: number,
  changeK: string,
): PressureFrameValues | undefined {
  // No host facts, no frame values: inventing a denominator from the token count made
  // every slot read as "100% of window" with the PROMPT LENGTH standing in for the window
  // (raw === ceiling === tokenCount, room 0) — a visible lie on every template host that
  // supplies no hostPressure, and it made the `frameValues?.x ?? fallback` chains in the
  // renderer dead code. `undefined` lets those fallbacks run; the renderer also falls back
  // `{pct}` to the kernel's own occupancy figure, which is the only honest number here.
  if (facts === undefined) return undefined
  const raw = Math.max(1, facts.rawLimit)
  const ceiling = Math.max(1, facts.ceiling)
  const pct = (value: number): number => Math.min(100, Math.round(value * 100))
  const room = Math.max(0, ceiling - tokenCount)
  return {
    tokens: tokenCount,
    windowPct: pct(tokenCount / raw),
    ceiling,
    raw: facts.rawLimit,
    room,
    change: changeK,
    linePct: pct(ceiling / raw),
    leftPct: pct(room / raw),
  }
}

/**
 * The pressure rows a nudge carries when a host ceiling is known: the billed length as a
 * share of the window, where the host line sits, and how much window is left to it.
 * `ceiling` still drives every DECISION; it only ever appears here as an absolute count.
 */
export function hostPressureLines(
  facts: HostPressureFacts,
  tokenCount: number,
  prompts: ResolvedPrompts = DEFAULT_RESOLVED,
  snapshotSeq?: number,
): string {
  const frame = pressureFrameValues(facts, tokenCount, '0')
  if (frame === undefined) return ''
  return [
    renderTemplate(prompts.nudge.caliber, { tokens: frame.tokens, windowPct: frame.windowPct, raw: frame.raw }),
    renderTemplate(prompts.nudge.hostPressure, {
      ceiling: frame.ceiling,
      raw: frame.raw,
      room: frame.room,
      linePct: frame.linePct,
      leftPct: frame.leftPct,
    }),
    // The row is durable: without this line a reader watches a frozen "58%" and files
    // it as a broken gauge, when the real reading has already moved.
    snapshotSeq === undefined ? '' : renderTemplate(prompts.nudge.snapshot, { seq: snapshotSeq }),
  ].filter((line) => line !== '').join('\n')
}

/**
 * Signed thousands for the change rider: `+5` grew, `-5` shrank, `0` nothing moved.
 * A fold that dropped the surface is the same class of news as growth, so the sign
 * carries in both directions (the old `> 0` test hid it — that is what printed
 * `+0K since last nudge` at a host-triggering occupancy).
 */
export function signedK(tokens: number): string {
  const k = Math.round(Math.abs(tokens) / 1000)
  return `${tokens > 0 ? '+' : tokens < 0 ? '-' : ''}${k}`
}

  /**
   * Decide and build one nudge message for the agent's next pre-step. Returns
 * null when the kernel recommends no nudge or the per-turn budget is spent:
 * normal-pressure nudges fire at most once per user turn, and emergency nudges
 * are capped at {@link EMERGENCY_NUDGE_MAX_PER_TURN} per user turn so an
 * unrelieved ≥threshold pressure cannot re-inject a durable nudge on every
 * pre-step forever (issue #108). Also advances the in-memory kernel state (ref
 * assignment) so the compress tool can resolve seq → mNNNNN refs.
 *
 * `onEmergencyCapHit` (optional) fires when the kernel still wants an
 * emergency nudge but the per-turn budget is spent — the host uses it to log
 * why the model stops receiving nudges (issue #108 review).
 */
export function buildNudge(
  agent: Agent,
  env: NudgeEnvironment,
  lastNudgeTurn: Map<string, NudgeGate>,
  emergencyNudges: Map<string, { turn: number; count: number }>,
  onEmergencyCapHit?: () => void,
): NudgeOutcome | null {
  const session = agent.session
  const state = env.store.stateFor(session)
  // Full log for the kernel (so block anchors survive — see handleCompress), minus the
  // rows another backend already folded (see {@link engineLogMessages}); the measured
  // token count stays a SURFACE measurement.
  const coreMessages = engineLogMessages(session)
  const surfaceEvents = surfaceEventsOf(session)
  const surfaceMessages = eventsToCoreMessages(surfaceEvents)
  const tokenCount = measuredTokenCount(agent, surfaceMessages)
  const config = kernelConfigFor(env)
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount })
  env.store.set(session, turn.state)
  // The kernel advances the pacing record (`lastNudgeShownTokens`) the moment it DECIDES
  // to inject. Every path below that drops the nudge instead of appending it must unwind
  // that stamp, or the next step compares against a number the model was never shown and
  // the nudge silences itself for the rest of the turn.
  const priorNudge = state.nudge
  const unwindRecord = (): void => {
    env.store.set(session, { ...turn.state, nudge: priorNudge })
  }

  const nudge = turn.nudge
  if (nudge === undefined || !nudge.shouldInject) return null
  // A fold whose bill has not come back yet silences the whole nudge, every band: the
  // newest surface-visible bill predates the fold (the fold's pair-hiding shadows the row
  // that carried the last usage, and the provider has not billed the folded request yet),
  // so every pressure figure available right now is the PRE-fold size the fold already
  // answered. Re-firing any band on it orders a second compression the surface cannot
  // offer (live 2026-12-03: the nudge re-fired at 72% right after a fold). The very next
  // request bills the folded surface, the pending quote settles, and nudging resumes on
  // fresh numbers. Unwind the record stamp — this step shows the model nothing.
  // `billPredatesLatestRewrite` extends the same silence to a HOST `/compact` (which
  // rewrites the surface WITHOUT writing the in-memory pending quote) and to the
  // post-restart window where that quote is gone: it reads the durable checkpoint
  // node's seq against the bill's seq, so a stale pre-rewrite bill can never fire a
  // band (the "100% used while the breakdown reads 0K" class).
  if (foldAwaitingBill(session) || billPredatesLatestRewrite(session)) {
    unwindRecord()
    return null
  }
  // The engine-side benefit floor was REMOVED on 2026-12-14 together with the kernel
  // one (`minFoldableTokens`). It gated on `actionableFoldVolume` — the largest fold the
  // current guards would accept — and that number shrinks with every fold, because each
  // fold leaves a barrier. A long session therefore drove its own foldable volume below
  // any production-sized floor and silenced the nudge exactly when the host's compaction
  // line was nearest; the status line even had to explain the silence ("muted — the
  // change gate would fire, but the actionable fold volume is under the floor"), which is
  // the gate arguing with itself. The change gate alone now decides cadence, and how much
  // a fold can reclaim is printed in the range table for the model to judge.
  // Media-bearing spans are invisible to every text estimator, so their price
  // comes from the host meter. Lazily: a media-free session never pays for a
  // measurement (meterMediaPriceResolver only measures on first lookup).
  const mediaPriceOf = meterMediaPriceResolver(agent, session)
  // The kernel computed `contextBreakdown` from the FULL log (allLogMessages),
  // so after any compression it reports HISTORICAL totals (a huge `tool` that
  // is really the compressed-away originals). Override it with the visible surface.
  // A checkpoint node is pulled OUT of the message buckets and handed to `summaries`
  // as its own text: that node IS the prompt's summary content, and the same exclusion
  // `/acp-prune` status applies keeps it out of the other buckets so nothing is counted
  // twice. Only nodes still ON the surface reach the projection at all, which is exactly
  // why this replaces the `state.blocks` walk — a block whose carrier was folded away by a
  // later distill is no longer billed, however `active` kernel state still calls it.
  // The breakdown is display-only and never drives injection, so this override is safe for
  // the decision path.
  const checkpointNodes = surfaceEvents.filter(isCheckpointNode)
  const statusMessages = eventsToCoreMessages(
    surfaceEvents.filter((event) => isCheckpointNode(event) === false),
  )
  nudge.contextBreakdown = computeSurfaceBreakdown(
    statusMessages,
    checkpointNodes.map(checkpointNodeText),
    tokenCount,
    nudge.contextBreakdown?.change ?? 0,
  )
  const emergency = nudge.breakdown?.emergencyOverride === 1
  const turnNumber = findOpenTurn(sessionEventsOf(session)) ?? 0
  // Pressure tier for this nudge (B-2). `emergency` is the kernel's own override;
  // otherwise hard = at or above the max threshold, soft = anything else that
  // still earned an injection.
  // The engine-side pressure tier speaks the SAME caliber as the kernel's
  // over-limit band: a fraction of the provider's raw window. Reading the
  // sustainable budget here made one nudge carry two percentages (live
  // 2026-12-07: the text said 58% of the window while this tier marked the
  // session as already past its 0.60 operating line at 74.1%).
  const limitTokens = env.modelContextRawLimit ?? env.modelContextLimit ?? 0
  const tier = emergency
    ? 2
    : limitTokens > 0 && tokenCount / limitTokens >= (env.nudgeMaxContextLimitPct ?? 0.7) ? 1 : 0
  if (!emergency) {
    // No per-turn throttle (2026-11-29 ruling): the kernel's single pacing record is the
    // ONLY cadence, and it is re-measured against every request the provider bills. A
    // long tool-running turn can take the prompt from 20% to 55% inside one user turn;
    // swallowing every later nudge there — while the kernel had already advanced the
    // record — is exactly the self-silencing failure (live session: +59K prompt growth
    // across turn 57 with zero injected nudges, status reading "3552t since the last
    // nudge" against a number the model had never seen). The map is still kept so
    // `/acp-prune status` can name the highest pressure tier this turn reached.
    const gate = lastNudgeTurn.get(session.id)
    if (gate === undefined || gate.turn !== turnNumber || tier > gate.tier) {
      lastNudgeTurn.set(session.id, { turn: turnNumber, tier })
    }
  } else {
    // Emergency nudge: bounded per user turn. Without this cap an unrelieved
    // ≥emergencyThreshold pressure re-injects a durable nudge on EVERY pre-step
    // (each appended as a user/message event), and the nudge's own tokens push
    // usage higher → a runaway feedback loop (issue #108; mirrors pi #223/#250
    // and commit 414acd1).
    const record = emergencyNudges.get(session.id)
    if (record !== undefined && record.turn === turnNumber) {
      if (record.count >= EMERGENCY_NUDGE_MAX_PER_TURN) {
        emergencyCapTurn.set(session, turnNumber)
        onEmergencyCapHit?.()
        unwindRecord()
        return null
      }
      record.count += 1
    } else {
      emergencyNudges.set(session.id, { turn: turnNumber, count: 1 })
    }
    // Record the tier too, so a normal nudge cannot follow an emergency one in
    // the same turn (the emergency budget already bounds its own repeats).
    lastNudgeTurn.set(session.id, { turn: turnNumber, tier })
  }

  const style: ResolvedCallStyle = env.toolCallStyle ?? 'native'
  // The log tail at render time — the row is appended right after, so this is the seq
  // the numbers were true for. `change` is taken from the OVERRIDDEN breakdown (the
  // kernel one is computed from the full log, which would name a Δ nobody can see).
  const logEvents = sessionEventsOf(session)
  const asOfSeq = logEvents.length > 0 ? logEvents[logEvents.length - 1]!.seq : undefined
  const changeK = signedK(nudge.contextBreakdown?.change ?? 0)
  const hostPressureLine = env.hostPressure === undefined
    ? undefined
    : hostPressureLines(env.hostPressure, tokenCount, env.prompts ?? DEFAULT_RESOLVED, asOfSeq)
  const frameValues = pressureFrameValues(env.hostPressure, tokenCount, changeK)
  const text = buildNudgeText(
    nudge,
    emergency,
    session,
    kernelRangeViewOf(nudge, turn.state),
    env.prompts,
    mediaPriceOf,
    style,
    // The correction rides the nudge the engine is already injecting — no extra
    // message, no extra injection surface (the leak is otherwise silent).
    style === 'ptc' && env.ptcLeakNote === true,
    providerUsage(agent),
    foldPricingFor(env),
    hostPressureLine,
    frameValues,
  )
  // Official machine-notice convention (dsh-time-context / dsh-tool-todo):
  // the body already carries the <system-reminder> frame (buildNudgeText) and
  // the source declares form 'snapshot' + sections, so the model reads the row
  // as injected context, not user input, and other consumers can parse it
  // structurally.
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin:acp-nudge',
      form: 'snapshot',
      sections: [{ name: 'acp-nudge', text }],
    },
    // V4 producer kind (issue #163): DSH ≥0.1.7's V4 admission rejects the
    // legacy wrapper shape `{ kind: 'plugin', plugin: … }` outright (a wedged
    // batch fails the NEXT turn with "format v4 message requires a
    // producer-owned source kind"). `plugin:<name>` is exactly what the host's
    // own V3→V4 migration emits for unregistered plugins, and DSH 0.1.5
    // sessions accept it too (probe-verified), so no version gate is needed.
  })
  return { message, emergency }
}

/**
 * Render the nudge message text. DEFAULT (no `config.prompts.nudge` override)
 * calls the kernel's own `renderNudgeText` with `omitGuidance: true` —
 * EFFICIENCY_NOTE/EMERGENCY_HEADER, context breakdown, tier rules, and the batch tip all
 * come from the kernel verbatim (the kernel-alignment principle), minus the philosophy
 * and rule blocks the kernel would otherwise append (they live in the system prompt;
 * see `stripNudgeGuidance` above for the template-path half of B6). Only the
 * ref-ID-oriented segments are replaced with our seq-based equivalents,
 * because DSH has no `<acp>` ref tags — see docs/dsh-porting-verification.md:
 * - `rangesStr` (mNNNNN refs) → the surface-seq range table;
 * - the emergency JSON example (startId/endId) → a seq example;
 * - the tier trigger block (block ids bN) → our tier line with surface seqs.
 * When a host overrides any `prompts.nudge` slot, the template path is used so
 * `config.prompts` keeps full control (custom copy wins over kernel defaults).
 */
export function buildNudgeText(
  nudge: NudgeDecision,
  emergency: boolean,
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts = DEFAULT_RESOLVED,
  mediaPriceOf?: MediaPriceOf,
  style: ResolvedCallStyle = 'native',
  leakNote = false,
   usage?: ProviderUsage,
   foldPricing?: FoldPricing,
   /** One line naming where the HOST backend triggers (see `NudgeEnvironment.hostPressure`). */
   hostPressureLine?: string,
    /** Same figures the frame line may interpolate (see `PressureFrameValues`). */
    frameValues?: PressureFrameValues,
 ): string {
  // A host override of any nudge slot → template rendering (config.prompts
  // keeps its v0.1.9 contract: custom copy wins). Only the pristine default
  // reference reaches the kernel path.
  //
  // The two paths do not render the same segments: the cache-cost line
  // (`prompts.nudge.cacheCost`, priced by `costSinceLastCompress`) is appended by
  // the template path only, because the kernel path's body is kernel-owned copy
  // and we swap only the ref-shaped segments. Overriding `cacheCost` alone
  // therefore changes nothing visible — it takes effect together with the
  // template path it lives on. Recorded as P11 in
  // docs/configurable-prompts-design.md.
  const adapted = prompts.nudge !== DEFAULT_RESOLVED.nudge
    ? {
        text: renderNudgeFromTemplates(nudge, emergency, session, kernelView, prompts, mediaPriceOf, style, usage, foldPricing, frameValues),
        // The template path renders host-owned copy and keeps its emergency example
        // verbatim by design, so no shape branch applies there; the plain rider stays.
        tableShape: 'rows' as EmergencyTableShape,
      }
    : adaptKernelNudgeToSeq(
        renderNudgeText(nudge, defaultPrompts, { omitGuidance: true }).text,
        nudge,
        session,
        kernelView,
        prompts,
        mediaPriceOf,
        style,
        foldPricing,
      )
  const text = adapted.text
  // A leaked direct call produced no call and no error (its markup landed as
  // assistant text), so the nudge we are already injecting is the only channel
  // that can name the failure. Gated on the mode: in native mode the direct
  // shape works, so the flag means nothing there.
  // The pressure block goes FIRST in the message: it is the only part that decides
  // whether this session is folded by the model or taken by the host, and it is the
  // part a reader scans for. A rider appended after the range table reads as trivia
  // and a frozen percentage there looked like a broken gauge (live: "58% 为什么不变").
  let out = hostPressureLine !== undefined && hostPressureLine !== '' ? `${hostPressureLine}\n\n${text}` : text
  // A leaked direct call produced no call and no error (its markup landed as
  // assistant text), so the nudge we are already injecting is the only channel
  // that can name the failure. Gated on the mode: in native mode the direct
  // shape works, so the flag means nothing there.
  out = leakNote && style === 'ptc' ? `${out}\n\n${PTC_LEAK_CORRECTION}` : out
  // 方案 D layer 1: at the emergency tier the copy escalates from advice to an
  // action instruction (the passive fallback the host's compaction-basic
  // provided is gone). Rendered through ptcText so the call shape matches the
  // session's convention without a second rewrite path.
  //
  // Zero-row surfaces take the sibling copy: the normal rider points at "a row in
  // the table", and the kernel's own notice says there is no row — the two would
  // contradict each other in the same injection (audit 2026-12-15, round 3).
  // Branch on the table the reader actually sees (round-4 audit 2026-12-15), never
  // on `nudge.compressibleRanges`: that field is blind to the distill line and to
  // protected-only tables, which is exactly how the rider contradicted the table.
  const emergencyRider =
    adapted.tableShape === 'none'
      ? EMERGENCY_ACTION_RIDER_NO_ROWS
      : adapted.tableShape === 'distill'
        ? EMERGENCY_ACTION_RIDER_DISTILL
        : EMERGENCY_ACTION_RIDER_NATIVE
  const body = emergency ? `${out}\n\n${ptcText(emergencyRider, style)}` : out
  // Official machine-notice convention (dsh-time-context / dsh-tool-todo): the
  // whole nudge is wrapped in a <system-reminder> frame so the model reads it as
  // injected context, not user input. Body occurrences of the closing tag are
  // escaped like every official producer does.
  return `<system-reminder>\n${body.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`
}

/**
 * Take the kernel-rendered nudge text and replace its ref-ID-oriented segments
 * with our surface-seq equivalents.
 *
 * The kernel was asked for `omitGuidance: true` on the way in, so the philosophy,
 * HOW_TO_COMPRESS_RULES and tier-2/3 rule blocks were never appended — there is
 * nothing to strip here (they live in the system prompt and the tool descriptions,
 * and re-billing ~6 KB of them on every nudge is what B6 exists to stop). What
 * stays kernel-verbatim: the frame, the context breakdown, the tier line and the
 * batch tip.
 *
 * Only the ref-ID-oriented segments are replaced with our seq-based
 * equivalents, because DSH has no `<acp>` ref tags — see
 * docs/dsh-porting-verification.md:
 */
function adaptKernelNudgeToSeq(
  text: string,
  nudge: NudgeDecision,
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts,
  mediaPriceOf?: MediaPriceOf,
  style: ResolvedCallStyle = 'native',
  foldPricing?: FoldPricing,
): { text: string; tableShape: EmergencyTableShape } {
  // B6 lives on the kernel side now (`omitGuidance`), so the incoming text
  // already carries no philosophy / rule blocks — only the seq adaptation below.
  let out = text
  // Tier nudges: replace the kernel trigger block (block ids bN) with our tier
  // line carrying surface seqs. The kernel never appended its TIER2/3 rule blocks
  // here (`omitGuidance`), so the only thing in this stretch is the bN example —
  // which DSH cannot act on, and swallowing it to the end of the text is exactly
  // what we want, because our own tier line ships ready-made `startSeq/endSeq`
  // parameters instead.
  // The engine's own table is the ONE source of the surface's table shape, and the
  // emergency copy must agree with the table it is printed beside (round-4 audit
  // 2026-12-15). Compute it BEFORE the example: `rangeTable` keeps `distill: bN..bM`
  // on a fragmented surface and may drop every plain row on a threshold, so
  // `nudge.compressibleRanges.length` cannot tell those shapes apart.
  const seqTable = rangeTable(session, kernelView, prompts, mediaPriceOf, foldPricing)
  const tableShape: EmergencyTableShape = seqTable === ''
    ? 'none'
    : /seq \d+\.\.\d+/.test(seqTable)
      ? 'rows'
      : seqTable.includes('distill: ')
        ? 'distill'
        : 'none'
  if ((nudge.tier === 2 || nudge.tier === 3) && (nudge.tierTargetBlocks?.length ?? 0) > 0) {
    out = replaceTierTrigger(out, nudge, session, prompts)
  } else if (out.includes('{ "topic":')) {
    // Emergency nudges: replace the kernel JSON example with the bare seq shape.
    // Detected by the example's own opening (`{ "topic":`), NOT by the retired
    // `"startId"` field name: the kernel learned to spell `startSeq`/`endSeq`
    // (audit B4, 2026-12-14), and keying off the old spelling silently disabled
    // this adapter — the emergency nudge then shipped the kernel's
    // `{ "topic": … }` example instead of the shape the host accepts.
    out = replaceEmergencyExample(out, style, tableShape)
  }
  // Replace the ref-ID range table (mNNNNN) with the surface-seq table.
  // A zero-range table leaves the kernel's own "[No specific ranges detected]"
  // notice intact — it is a better prompt than an empty table.
  if (seqTable !== '') out = replaceRangesStr(out, seqTable)
  // M-3: the kernel 💡 tip is replaced by the engine tip (which carries the
  // two-shapes contract); a host that overrides nudge.tip keeps its own line.
  if (prompts.nudge.tip !== '') out = replaceKernelTip(out, prompts.nudge.tip)
  // PTC: the kernel copy names the direct-call shape the host rejects, so the
  // rendered text (not the kernel templates — rule 9) switches to the SDK form.
  return { text: ptcText(out, style), tableShape }
}

/**
 * The rewrite-cost line: what the last compress cost in uncached input, and the
 * reason it costs anything. Rendered only when the host reports usage AND a
 * compress has been recorded in this session, so a fresh or meter-less session
 * keeps the nudge byte-identical to before.
 */
function cacheCostLine(prompts: ResolvedPrompts, session: import('@deepseek-ai/dsh-session').Session, usage: ProviderUsage | undefined): string {
if (prompts.nudge.cacheCost === '') return ''
const cost = costSinceLastCompress(session, usage)
if (cost === null) return ''
return renderTemplate(prompts.nudge.cacheCost, { uncached: cost.delta, count: cost.count })
}

/** Replace the kernel rangesStr segment (`Compressible ranges (N, oldest first):…`) with our seq table. */
function replaceRangesStr(text: string, seqTable: string): string {
  const match = text.match(/\n\n(?:Compressible ranges \(|\[No specific ranges detected)/)
  if (!match) return text
  const start = match.index!
  const rest = text.slice(start + 2)
  const next = rest.match(/\n\n/)
  const end = next !== null ? start + 2 + next.index! : text.length
  const before = text.slice(0, start)
  const after = text.slice(end)
  // seqTable starts with '\n' (the range table's leading blank line), so
  // `before` + '\n' + seqTable yields one blank line before the table.
  return before + '\n' + seqTable + after
}

/**
 * M-3 (2026-11-25): swap the KERNEL tip for the engine tip on the kernel path.
 * The vendored kernel tip advertises a PLAIN-STRING content form our schema
 * rejects (`ONE plain string holding every range`) and carries none of the
 * two-shapes contract — the Note segment that used to correct it is gone (M-3
 * merged it into the tip), so the kernel tip is REPLACED, not appended to. The
 * engine tip (prompts.nudge.tip) carries the contract in one line.
 */
function replaceKernelTip(text: string, tip: string): string {
  const at = text.lastIndexOf('\n\n\u{1F4A1} ')
  if (at === -1 || tip === '') return text
  return text.slice(0, at) + '\n\n' + tip
}

/**
 * The checkpoint seqs a tier line is allowed to name.
 *
 * `NudgeDecision.tierTargetBlocks` comes from kernel state, which keeps a block `active` after a
 * later fold folds away that block's OWN carrier node (the same split the summary figure hit). A
 * target whose carrier left the surface cannot be distilled: the seq printed here would be one the
 * model cannot address, and following it costs a rejected compress call. So the tier line reads the
 * surface, not the ledger.
 */
function liveTierSeqs(
  session: import('@deepseek-ai/dsh-session').Session,
  targets: readonly { blockId: string }[],
): number[] {
  const onSurface = new Set<number>()
  for (const node of session.surface.nodes) onSurface.add(node as number)
  return targets
    .map((block) => summarySeqOfKernelBlock(session, block.blockId))
    .filter((seq): seq is number => seq !== null && onSurface.has(seq))
    .sort((a, b) => a - b)
}

/** Replace the kernel tier trigger segment (`[TIER n …TRIGGER]…Example: compress(…)`) with our tier line. */
function replaceTierTrigger(
  text: string,
  nudge: NudgeDecision,
  session: import('@deepseek-ai/dsh-session').Session,
  prompts: ResolvedPrompts,
): string {
  const start = text.search(/\n\n(?:\[TIER \d|\[EMERGENCY — TIER \d)/)
  if (start === -1) return text
  const rest = text.slice(start + 2)
  const next = rest.match(/\n\nHOW TO COMPRESS/)
  const end = next !== null ? start + 2 + next.index! : text.length
  const summarySeqs = liveTierSeqs(session, nudge.tierTargetBlocks!)
  // No target has a carrier the request still carries: swallow the kernel block instead of
  // replacing it. Its copy offers `startId`/`endId` with block ids (a shape DSH cannot act on) and
  // names checkpoint seqs the model cannot address — leaving it in place would both fork the
  // seq dialect and burn a rejected compress call.
  if (summarySeqs.length === 0) return text.slice(0, start) + text.slice(end)
  const pending = nudge.tier === 2 ? nudge.breakdown?.pendingT2 : nudge.breakdown?.pendingT3
  const tokens = typeof pending === 'number' ? pending : 0
  const tierValue = nudge.tier === null ? 2 : nudge.tier
  const tierLine = renderTemplate(prompts.nudge.tier, {
    tier: tierValue,
    count: summarySeqs.length,
    prevTier: tierValue - 1,
    tokens,
    seqs: summarySeqs.join(', '),
    firstSeq: summarySeqs[0] ?? 'n/a',
    lastSeq: summarySeqs[summarySeqs.length - 1] ?? 'n/a',
  })
  return text.slice(0, start) + '\n\n' + tierLine + text.slice(end)
}

/**
 * What the engine's OWN range table looks like this turn — the single source the
 * emergency copy branches on (round-4 audit 2026-12-15: an example saying "no
 * foldable row" beside a table carrying a distill or protected line argued with
 * the table, and `nudge.compressibleRanges` alone cannot tell those shapes apart
 * because `rangeTable` keeps the distill line and may drop every plain row on a
 * threshold, not only on fragmentation).
 * - `rows`    — the table carries at least one plain `seq N..M` row.
 * - `distill` — no plain row survives, but the table keeps `distill: bN..bM`.
 * - `none`    — the table is empty (the kernel's own no-ranges notice stands).
 */
type EmergencyTableShape = 'rows' | 'distill' | 'none'

/** Replace the kernel emergency JSON example (startId/endId) with the shape the table actually offers. */
function replaceEmergencyExample(
  text: string,
  style: ResolvedCallStyle = 'native',
  shape: EmergencyTableShape = 'rows',
): string {
  const start = text.search(/\n\n\{ "topic":/)
  if (start === -1) return text
  const rest = text.slice(start + 2)
  const next = rest.match(/\n\nCompressible ranges |\n\n\[No specific/)
  const end = next !== null ? start + 2 + next.index! : text.length
  // The example must name the route the table beside it actually offers: seqs
  // for plain rows, the block pair for the distill line, condense only when the
  // table is empty (audit 2026-12-15, rounds 3-4).
  const example = shape === 'rows'
    ? style === 'ptc'
      ? '\n\nawait tools.compress({ content: [{ startSeq, endSeq, summary }] }) from inside `run_code` — use the seqs from the range table above.'
      : '\n\ncompress({ content: [{ startSeq, endSeq, summary }] }) — use the seqs from the range table above.'
    : shape === 'distill'
      ? style === 'ptc'
        ? "\n\nawait tools.compress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) from inside `run_code` — the table lists no plain row; distill the block pair it names."
        : "\n\ncompress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) — the table lists no plain row; distill the block pair it names."
      : style === 'ptc'
        ? '\n\nawait tools.compress({ condense: { summary } }) from inside `run_code` — no foldable row exists right now; condense elects a span itself.'
        : '\n\ncompress({ condense: { summary } }) — no foldable row exists right now; condense elects a span itself.'
  return text.slice(0, start) + example + text.slice(end)
}

/**
 * Template rendering path (used only when a host overrides a `prompts.nudge`
 * slot). Kept byte-compatible with the pre-refactor assembly: frame → breakdown
 * → growth → guidance → tier(+rules)/range table → tip.
 */
function renderNudgeFromTemplates(
  nudge: NudgeDecision,
  emergency: boolean,
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts,
  mediaPriceOf?: MediaPriceOf,
  style: ResolvedCallStyle = 'native',
  usage?: ProviderUsage,
  foldPricing?: FoldPricing,
  frameValues?: PressureFrameValues,
): string {
  // Cap the reported percentage at 100: a broken measurement (e.g. response
  // pressure folded in) must never surface as an absurd "230%" to the model.
  // `{pct}` is the WINDOW share, not the trigger-line share: the kernel decision reports
  // `contextUsage` against the effective limit (the host line once the ceiling is applied),
  // and printing that percentage next to the window-based rows is exactly the
  // mixed-denominator bug this frame exists to stop. Fall back to the kernel figure only
  // when no window facts exist (a session with no route window, or a unit fixture).
  const pct = frameValues?.windowPct ?? Math.round(Math.min(nudge.contextUsage, 1) * 100)
  const frame = renderTemplate(
    emergency ? prompts.nudge.emergency : prompts.nudge.normal,
    {
      pct,
      philosophy: prompts.philosophy,
      tokens: frameValues?.tokens ?? 0,
      windowPct: frameValues?.windowPct ?? pct,
      ceiling: frameValues?.ceiling ?? 0,
      raw: frameValues?.raw ?? 0,
      room: frameValues?.room ?? 0,
      change: frameValues?.change ?? '0',
      linePct: frameValues?.linePct ?? 0,
      leftPct: frameValues?.leftPct ?? 0,
    },
  )
  const parts: string[] = [frame]

  // Context breakdown (kernel style, from NudgeDecision.contextBreakdown).
  if (nudge.contextBreakdown) {
    const bd = nudge.contextBreakdown
    // The signed Δ first — the pacing signal — then the shares. In the old order the
    // Δ sat under a 5-field breakdown and was the line readers skipped.
    if (bd.change !== 0) {
      const change = renderTemplate(prompts.nudge.change, { change: signedK(bd.change) })
      if (change !== '') parts.push(change)
    }
    const breakdown = renderTemplate(prompts.nudge.breakdown, {
      system: Math.round(bd.system / 1000),
      tool: Math.round(bd.tool / 1000),
      summaries: Math.round(bd.summaries / 1000),
      code: Math.round(bd.code / 1000),
      text: Math.round(bd.text / 1000),
    })
    if (breakdown !== '') parts.push('', breakdown)
  }

  // HOW_TO_COMPRESS_RULES as guidance (kernel puts it in every nudge).
  if (prompts.nudge.guidance !== '') parts.push('', prompts.nudge.guidance)

  // Tier line (distillation / condensation suggestion) + tier-specific rules. A tier whose
  // targets have all lost their carrier node has nothing left to distill, so it falls through to
  // the range table instead of naming seqs the model cannot address.
  const tierSeqs = (nudge.tier === 2 || nudge.tier === 3)
    ? liveTierSeqs(session, nudge.tierTargetBlocks ?? [])
    : []
  if (nudge.tier !== null && tierSeqs.length > 0) {
    const pending = nudge.tier === 2 ? nudge.breakdown?.pendingT2 : nudge.breakdown?.pendingT3
    const tokens = typeof pending === 'number' ? pending : 0
    const tierLine = renderTemplate(prompts.nudge.tier, {
      tier: nudge.tier,
      count: tierSeqs.length,
      prevTier: nudge.tier - 1,
      tokens,
      seqs: tierSeqs.join(', '),
      firstSeq: tierSeqs[0] ?? 'n/a',
      lastSeq: tierSeqs[tierSeqs.length - 1] ?? 'n/a',
    })
    if (tierLine !== '') parts.push(tierLine)
    // Tier-specific rules from kernel (TIER2_DISTILL_RULES / TIER3_CONDENSE_RULES).
    const tierRules = nudge.tier === 2 ? prompts.tier2DistillRules : prompts.tier3CondenseRules
    parts.push('', tierRules)
  } else {
    // Range table for non-tier nudges (DSH-specific: seq-based, not ref-ID-based).
    const cacheCostText = cacheCostLine(prompts, session, usage)
    if (cacheCostText !== '') parts.push(cacheCostText)
    parts.push(rangeTable(session, kernelView, prompts, mediaPriceOf, foldPricing))
  }

  // Batch-compress tip (from kernel's nudge-text.ts style). M-3 (2026-11-25): the
  // standalone Note segment is GONE — the tip itself carries the two-shapes contract
  // (condense picks / content names, content must be an ARRAY), so the tail is ONE
  // line instead of two overlapping ones. A host that overrides only the tip now
  // owns the contract line wholesale (same hole B6 closed for guidance).
  if (prompts.nudge.tip !== '') parts.push('', prompts.nudge.tip)

  // B6：模板路径同样摘掉哲学/规则段——否则宿主只要覆盖任一 nudge 槽位（如只改 tip），
  // 整份 6 KB 指引就会重新贴回来（独立复核 2026-09-08 发现的软缺口）。
  return ptcText(stripNudgeGuidance(parts.join('\n'), guidanceSet(prompts)), style)
}
