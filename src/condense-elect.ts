/**
 * Condense ELECTION: foldable geometry, the working-set floor gate, the pick and
 * the refusal wording that names which gate fired.
 *
 * Engine-picked folds must never cross the walls a model-driven fold may cross
 * (active user turn, instruction row, skill catalog), so the wall rules live
 * here rather than in the tool surface.
 */

import { type CompressionCore } from './kernel/index.ts'

import type { Session } from '@deepseek-ai/dsh-session'

import { buildCompressibleSeqRanges, belowSurfaceFloorFor, MIN_CONDENSE_SPAN_TOKENS, blockRegistry, guardedSurfaceSeqsOf, reinjectForSpans, reinjectWithin, type KernelRangeView, type SeqCompressibleRange, resolveSurfaceRange, protectedSurfaceSeqs, surfaceSuffixTokens, workingSetSuffixTokens, workingSetTokensInSpan, type FoldPricing } from './region.ts'

import { caliberNameOf, displayInflation } from './usage.ts'

import { condenseNoCandidateReason, MAX_NOTE_WEIGHT_RATIO, TYPICAL_HANDOFF_NOTE_TOKENS, FORCED_BATCH_MIN_ADVANTAGE, CONDENSE_BATCH_SPLIT_TOKENS } from './condense-note.ts'

export interface CondenseSpan {
  readonly start: number
  readonly end: number
  readonly endBlock: string | null
  readonly carriers: ReadonlyArray<string>
  readonly tokens: number
}

/** The foldable PREFIX a condense submits, priced as ONE rewrite. */
export interface CondensePick {
  /**
   * The ranges to submit, oldest-first. ONE range carries the whole prefix; a
   * SECOND, gap-only range appears when the prefix ends on a gap that sits after
   * the last carrier (`condenseRangesOf` explains why the two cannot merge).
   */
  readonly spans: ReadonlyArray<CondenseSpan>
  readonly tokens: number
  /** Note tokens that stay resident after the fold — one note per submitted range. */
  readonly noteTokens: number
  readonly keptTokens: number
  /**
   * Working-set (REAL, non-injected) tokens remaining after this fold — a DIAGNOSTIC,
   * it gates nothing. The capacity gate (`gates.capacity`) is judged on `keptTokens`,
   * the CAPACITY figure: injected rows and the note occupy every later request too
   * (2026-11-29 ruling — "the fold floor reads the WHOLE visible surface"; judging it
   * on real rows only let a mostly-injected surface pass while the conversation was
   * gone). This field only surfaces how much of the kept figure is real conversation.
   */
  readonly workingSetTokens: number
  /** The non-injected surface total — DIAGNOSTIC companion of `workingSetTokens`. */
  readonly workingSetTotal: number
  readonly floorTokens: number
  readonly belowFloor: boolean
  /**
   * Whether ONE eligible row folded ALONE still leaves the floor. A refusal that
   * tells the model to fold bigger when nothing bigger is eligible is a loop
   * generator: every wider span is guarded (cross-review Q3).
   */
  readonly aboveFloorAvailable: boolean
  /**
   * How many surface rows the guards refuse (current instruction copies, the
   * newest skill catalog, the active user turn). A session that is wide but
   * walled is NOT stuck — telling it to fold wider sends it into the guard
   * (cross-review Q4).
   */
  readonly guardedRowCount: number
  /** How many eligible ranges the geometry produced at all (0 = nothing clears the kernel minimum). */
  readonly eligibleRangeCount: number
  /** Active blocks this fold distils (summed over `spans`). */
  readonly carrierCount: number
  /**
   * What ONE fold re-prefills: every token after the EARLIEST span's start minus
   * what the fold removes, PLUS what the host re-injects (`reinjectTokens`).
   */
  readonly foldCostTokens: number
  /**
   * Tokens the host puts BACK after this fold (a baseline instruction copy and/or
   * the skill catalog). They are excluded from the saving and included in the
   * cost — they land after the rewrite point, so every later request carries them.
   */
  readonly reinjectTokens: number
  /** `foldCostTokens / tokens` — requests needed for the permanent saving to repay the one-time rewrite. */
  readonly paybackRequests: number
  /**
   * What the fold DOES. `fold` replaces consumed prose (the normal case);
   * `distill` is the cross-barrier fallback: it folds the gaps AND distils every
   * active carrier inside the span into one block, which is a TIER 2 operation —
   * the originals behind those carriers leave the visible surface but stay recall-readable (recall({ blockId }) still pages the full original messages — the log keeps the bytes).
   */
  readonly kind: 'fold' | 'distill'
  /** Blocks this fold distils into one (0 for a plain fold). */
  readonly distilledBlocks: number
  /**
   * True when the elected shape came from a `batchGeometryAt` candidate (the M-1
   * multi-span batch path, normal or forced) — NOT from the plain-run election or
   * the cross-barrier distillation. F10 (cross-review 2026-11-25): the refusal
   * copy must judge the batch shape by its ORIGIN, not by `spans.length`, because
   * a one-run batch and a plain prefix are the same single span.
   */
  readonly fromBatch: boolean
  /** The ONE gate verdict (M-3 2026-11-25): capacity. Payback/cost stay computed
   *  for display (`paybackRequests`, `foldCostTokens`) but gate nothing. */
  readonly gates: {
    /** Folded span is big enough to carry a handoff AND the remainder stays above the floor. */
    readonly capacity: boolean
  }
}

export interface CondenseMiss {
  readonly reason: string
  readonly candidates: SeqCompressibleRange[]
  /**
   * The geometry that came CLOSEST to passing, with every gate's numbers. Present
   * whenever any geometry existed: the refusal has to say which gate failed and by
   * how much, or the model is left guessing (and retries the same shape).
   */
  readonly nearest?: {
    readonly start: number
    readonly end: number
    readonly tokens: number
    readonly keptTokens: number
    /** REAL tokens left by the closest shape — DIAGNOSTIC; the capacity gate fails on `keptTokens`. */
    readonly workingSetTokens: number
    readonly workingSetTotal: number
    readonly floorTokens: number
    readonly foldCostTokens: number
    readonly paybackRequests: number
    readonly failed: ReadonlyArray<'capacity'>
  }
}

/** Position of a surface seq, or -1 when it is not on the surface. */
export function indexOfSurfaceSeq(session: Session, seq: number): number {
  const nodes = session.surface.nodes
  for (let index = 0; index < nodes.length; index += 1) if ((nodes[index] as number) === seq) return index
  return -1
}

/** One entry of the prefix timeline: a compressible gap run or one block carrier. */
interface CondenseTimelineItem {
  readonly index: number
  readonly start: number
  readonly end: number
  readonly tokens: number
  /** Kernel block id when this item is an active block's checkpoint carrier. */
  readonly block: string | null
}

/**
 * How many note tokens the fold is assumed to keep resident. The batch writes ONE
 * shared note that every submitted range carries (F1, cross-review 2026-11-25) —
 * the model does not write N summaries for an N-span batch — so the budget is ONE
 * note's size, never ×N. Capped at `MAX_NOTE_WEIGHT_RATIO × Σ` so the floor
 * arithmetic below and the write-time weight gate (which compares against the
 * whole batch Σ) cannot disagree about the same fold.
 */
export function condenseNoteBudget(tokens: number): number {
  return Math.max(0, Math.min(TYPICAL_HANDOFF_NOTE_TOKENS, Math.floor(MAX_NOTE_WEIGHT_RATIO * tokens)))
}

/**
 * Chunk `items[from..to]` into plain spans at ITEM boundaries: the first chunk
 * fills up to `firstBudget`, every later chunk up to CONDENSE_BATCH_SPLIT_TOKENS.
 * Item boundaries are safe span edges — every item is a barrier-delimited
 * compressible run and an elected prefix is wall-free, so consecutive items
 * concatenate without crossing a guard, and each chunk stays a legal plain range.
 * A single item larger than its budget cannot be split here (splitting INSIDE one
 * needs balanced-edge resolution, which lives a layer up with the session) and
 * stays whole. Under budget this returns exactly ONE span spanning from..to.
 *
 * A chunk below MIN_CONDENSE_SPAN_TOKENS keeps absorbing the next item EVEN WHEN
 * that overshoots the budget (live regression 877f61cd / review M1): a no-carrier
 * prefix like [500t, 90000t] would otherwise split into batch1=[500t], and the
 * kernel's minCompressRange pre-check (src/kernel/compress.ts — total tokens of a
 * block-boundary-free range under the floor) hard-refuses the WHOLE compress call.
 * Lifting every sub-minimum chunk to the floor keeps batch1 legal; an absorbed
 * chunk may exceed CONDENSE_BATCH_SPLIT_TOKENS, which is fine because the apply-side
 * batch split never cuts a SINGLE span — it submits the oversized span whole.
 */
function chunkItems(
  items: ReadonlyArray<CondenseTimelineItem>,
  from: number,
  to: number,
  firstBudget: number,
): CondenseSpan[] {
  const spans: CondenseSpan[] = []
  let chunkFrom = from
  let budget = firstBudget
  while (chunkFrom <= to) {
    let chunkTo = chunkFrom
    let chunkTokens = 0
    // chunkTokens < MIN keeps a sub-minimum chunk absorbing the next item even past
    // the budget — see the note above (M1: batch1 below the kernel floor is refused).
    // The oversized-item absorption (review Major 1: no-carrier [3000, 90000] split into
    // [{3000},{90000}] stranded a 3K-reclaim batch 1 that cold-re-read the whole 90K) is
    // deliberately NARROW. An earlier unconditional `tokens > budget` form broke three
    // measured shapes (Gemini review 2026-12-06): a tail's firstBudget=remaining swallowed
    // every later item above it ([4300(b1),3000,78000,78000] → ONE 159000t span — batch 1
    // thin again, fix inert); consecutive oversized items merged without limit
    // ([90000,90000] → [180000], undoing the honest chunking this function exists for); a
    // FULL chunk kept absorbing ([40000,40000,90000] → [170000]). Absorb only when ALL hold:
    // full split budget (never the tail's leftover sizing), the current chunk clearly thin
    // (< QUARTER the split — Gemini round-2 2026-12-06: at < half, [39999,...] absorbed a
    // >80K item into 129999 and n1 then stacked a 79000 tail onto it for 208999; a quarter
    // keeps only genuinely thin predecessors like T13's [3000,90000]→[93000], and one absorbed
    // >80K item already puts the chunk ≥90K, blocking a second absorption by itself), and the
    // next item ALONE over the split cap.
    while (chunkTo <= to && (chunkTokens === 0 || chunkTokens < MIN_CONDENSE_SPAN_TOKENS || (budget === CONDENSE_BATCH_SPLIT_TOKENS && chunkTokens < CONDENSE_BATCH_SPLIT_TOKENS / 4 && items[chunkTo]!.tokens > CONDENSE_BATCH_SPLIT_TOKENS) || chunkTokens + items[chunkTo]!.tokens <= budget)) {
      chunkTokens += items[chunkTo]!.tokens
      chunkTo += 1
    }
    spans.push({
      start: items[chunkFrom]!.start,
      end: items[chunkTo - 1]!.end,
      endBlock: null,
      carriers: [],
      tokens: chunkTokens,
    })
    chunkFrom = chunkTo
    budget = CONDENSE_BATCH_SPLIT_TOKENS
  }
  // A TRAILING chunk below the minimum can never be folded on its own — the capacity
  // gate refuses submittedTokens < MIN_CONDENSE_SPAN_TOKENS, so an advisory telling the
  // model to "call condense again" for it would strand a dead batch (review A: no-carrier
  // [80000t, 100t] split into batch2=[100t]). Merge it back into its predecessor even past
  // the budget; apply's batch split submits an oversized single span whole, matching the
  // pre-chunking behavior. Only the LAST chunk can be sub-minimum (the inner loop lifts
  // every interior one), so one merge suffices.
  // n1 (review 2026-12-06): ALSO merge a normal-sized trailing chunk (< QUARTER split) into an
  // oversized predecessor (> split). The predecessor is submitted WHOLE by apply anyway, so
  // the tail rides along for free — one submission instead of two batches each paying their
  // own re-prefill ([90000,3000] → [93000], symmetric to T13's thin-predecessor absorption).
  // The `last < QUARTER split` guard (Gemini round-2 2026-12-06 — `< split` was too wide:
  // [90000,79000] merged into ONE 169000t span, and stacked on BUG-1's absorption
  // [39999,90000,79000] reached 208999t) keeps only a genuinely THIN tail riding along: two
  // oversized items stay apart ([90000,90000] — T16), a healthy 40K–79K tail stays its own
  // batch ([90000,79000]), and the merged result is always > split so it never re-triggers.
  const lastIdx = spans.length - 1
  const mergeTrailing = spans.length > 1 && (
    spans[lastIdx]!.tokens < MIN_CONDENSE_SPAN_TOKENS
    || (spans[lastIdx - 1]!.tokens > CONDENSE_BATCH_SPLIT_TOKENS && spans[lastIdx]!.tokens < CONDENSE_BATCH_SPLIT_TOKENS / 4)
  )
  if (mergeTrailing) {
    const last = spans.pop()!
    const prev = spans.length - 1
    spans[prev] = {
      start: spans[prev]!.start,
      end: last.end,
      endBlock: null,
      carriers: [],
      tokens: spans[prev]!.tokens + last.tokens,
    }
  }
  return spans
}

/**
 * Split the elected prefix into the ranges `applyCompression` receives.
 *
 * WHY one range is the cheapest shape — barriers, re-prefills and kept AREA, argued
 * from how prefix reuse actually works, never from a provider's reported counters.
 *
 * The physics: a prompt cache matches the LONGEST UNCHANGED PREFIX, so a fold
 * invalidates exactly the bytes after its rewrite point and nothing before it. One
 * range therefore pays one invalidated suffix; N ranges pay N of them, each measured
 * from its own rewrite point — and a batch submitted together still prices from the
 * EARLIEST of those points, so splitting the same content across calls only adds
 * rewrite points. The other two costs scale the same way: one kernel block per range
 * (= one barrier each), one re-prefill per submitted range, and the note text staying
 * resident — all three grow with the RANGE COUNT, not with how much the fold removes.
 *
 * Do NOT argue this from a provider's cache counters. A gateway may reuse a prefix
 * silently and report nothing (or report zeros), so those fields describe the
 * gateway's reporting, not whether reuse happened. The decision rests on the
 * invalidation geometry above.
 *
 * WHY SO FEW RANGES — this is the load-bearing fact of the whole design:
 * `applyCompression` creates ONE BLOCK PER RANGE (`applySingleRange` in
 * `src/kernel/compress.ts`), so submitting one range per block and
 * one per gap would turn a 50-block session into 95 blocks AND copy the single
 * model-written note 95 times (~85K resident tokens). The fold would cost more
 * than it saves. ONE range distilling every carrier collapses 50 blocks into 1.
 *
 * A carrier arm is only REQUIRED when a plain seq range would cross a live
 * checkpoint carrier: `src/tools.ts` refuses that (`liveCheckpointCarriersInSpan`
 * runs only when NEITHER edge is a block ref), while a range with a `bN` END arm
 * is exactly the tier 2/3 distillation call the refusal points the model at.
 * Measured 2026-11-24: `{gapStart .. b2}` (mixed edges) distilled two carriers
 * into one block, and `{b1 .. b3}` distilled three into one.
 */
export function condenseRangesOf(items: ReadonlyArray<CondenseTimelineItem>): CondenseSpan[] {
  if (items.length === 0) return []
  const carriersIn = (from: number, to: number): string[] => {
    const ids: string[] = []
    for (let i = from; i <= to; i += 1) {
      const block = items[i]!.block
      if (block !== null) ids.push(block)
    }
    return ids
  }
  const tokensIn = (from: number, to: number): number => {
    let sum = 0
    for (let i = from; i <= to; i += 1) sum += items[i]!.tokens
    return sum
  }
  let lastCarrier = -1
  for (let i = 0; i < items.length; i += 1) if (items[i]!.block !== null) lastCarrier = i
  // No carrier at all: the prefix is pure gap, so plain seq ranges are legal
  // (they cross no live carrier). Chunked like any tail — under the note budget
  // `chunkItems` collapses to exactly ONE span (the former atomic return); above
  // it the batch split gets honest note-sized batches instead of a single >80K
  // span submitted whole behind a truncated note.
  if (lastCarrier < 0) {
    return chunkItems(items, 0, items.length - 1, CONDENSE_BATCH_SPLIT_TOKENS)
  }
  const mainEnd = items[lastCarrier]!
  const spans: CondenseSpan[] = [{
    start: items[0]!.start,
    end: mainEnd.end,
    endBlock: mainEnd.block,
    carriers: carriersIn(0, lastCarrier),
    tokens: tokensIn(0, lastCarrier),
  }]
  // A gap that sits AFTER the last carrier cannot join the main range: the main
  // range's terminal arm must stay a block ref (that is what makes it legal), and
  // extending past it would leave BOTH arms as plain seqs while still crossing
  // every carrier inside. They are submitted as their own gap-only ranges — they
  // cross no carrier, so the guard does not apply.
  //
  // An oversized tail is chunked at ITEM boundaries into note-sized spans (live
  // session 877f61cd 2026-12-06): left as ONE span it forced the M-1 batch split
  // to isolate the thin carrier distill as batch 1 — a ~4.3K reclaim that
  // re-prefilled the whole ~190K tail (the next request billed 332,230t uncached,
  // a payback the engine's own result line admitted). The FIRST chunk is sized to
  // leave room for the distill span — but only when its first item can actually
  // fit beside it: an item that cannot share batch 1 anyway must not strand the
  // leftover budget as a sub-minimum fragment (review counterexample: main=79000,
  // tail=[2000,2000,40000] — leftover sizing isolated a 2000t chunk that lands in
  // batch 2 regardless; the full budget packs it with its neighbours). A single
  // item larger than its budget cannot be split here and stays whole.
  if (lastCarrier < items.length - 1) {
    const tailFrom = lastCarrier + 1
    const remaining = CONDENSE_BATCH_SPLIT_TOKENS - spans[0]!.tokens
    // Size the first chunk to `remaining` ONLY when the tail can fill a minimum-legal
    // chunk inside it. Summing from tailFrom until MIN_CONDENSE_SPAN_TOKENS gives the
    // smallest prefix that clears the floor; if even that overflows `remaining`, sizing
    // to remaining strands a sub-minimum fragment — the MIN-absorbing chunker then
    // overshoots and apply splits a thin batch 2 (review M2: main=77000, remaining=3000,
    // tail=[2000,5000,70000,4000] isolated a 7000t batch). Fall back to the full budget
    // so the chunks pack densely instead.
    let minPrefixTokens = 0
    for (let i = tailFrom; i <= items.length - 1; i += 1) {
      minPrefixTokens += items[i]!.tokens
      if (minPrefixTokens >= MIN_CONDENSE_SPAN_TOKENS) break
    }
    const firstBudget = remaining >= MIN_CONDENSE_SPAN_TOKENS && minPrefixTokens <= remaining
      ? remaining
      : CONDENSE_BATCH_SPLIT_TOKENS
    spans.push(...chunkItems(items, tailFrom, items.length - 1, firstBudget))
  }
  return spans
}

/**
 * The foldable PREFIX of the current surface, for condense.
 *
 * Geometry is the range table's own (buildCompressibleSeqRanges, rule 3), so a
 * condense can never shadow a row the durable surface forbids; the timeline adds
 * the ACTIVE block carriers, which that function deliberately excludes (it
 * flushes on every checkpoint). The election walks the merged timeline
 * oldest-first and stops at the first wall — a guarded row (current instruction
 * copy, newest skill catalog, active user turn) or the working-set floor. It
 * never SKIPS a wall: a prefix with a hole in it could not be submitted as one
 * range, which is the whole point of the design.
 *
 * How long the prefix turns out to be is decided by the guards, not by the block
 * count: on a real 87-node session (4 carriers on the surface, 41K tokens) the
 * oldest foldable prefix crossed exactly ONE carrier, because the last real user
 * turn sat near the front and every later carrier was inside the protected window.
 * A 50-block synthetic surface (tests/prefix-fold.test.ts P-8) crosses all 50. So
 * the useful question is never "how many blocks exist" but "how many of them are on
 * the OLD side of the guards" — `carrierCount` is what the pick reports.
 *
 * What the fold costs is REPORTED (`CondensePick.tokens` against the note), never
 * an election gate: the engine cannot predict how many requests a session has
 * left, and a cost model it cannot validate only removes folds a real session
 * needs. The floor check is `belowWorkingSetFloor` (arXiv 2611.05306 Appendix D),
 * the note-size check happens at write time (`noteWeightRatio`).
 */
export function pickCondenseSpan(
  session: Session,
  turn: ReturnType<CompressionCore['processTurn']>,
  preserveRecent: number,
  foldPricing?: FoldPricing,
  election?: { readonly force?: boolean },
): CondensePick | CondenseMiss {
  const byRaw = turn.state.messageRefs.byRaw
  const nodes = session.surface.nodes
  let firstSeq: number | undefined
  let lastSeq: number | undefined
  let refCount = 0
  for (const seq of nodes) {
    if (byRaw[String(seq)] === undefined) continue
    refCount += 1
    firstSeq ??= seq
    lastSeq = seq
  }
  if (firstSeq === undefined || lastSeq === undefined) {
    return {
      reason: 'the kernel holds no ref for any of the ' + nodes.length + ' live surface nodes \u2014 nothing has been projected yet',
      candidates: [],
    }
  }
  const view: KernelRangeView = {
    ranges: [{ startRef: byRaw[String(firstSeq)]!, endRef: byRaw[String(lastSeq)]! }],
    refs: { byRef: turn.state.messageRefs.byRef },
  }
  const ranges = buildCompressibleSeqRanges(session, view, {
    preserveRecent,
    foldStaleInstructionRows: true,
    ...(foldPricing === undefined ? {} : { foldPricing }),
  })
  const floorTokens = foldPricing?.floorTokens ?? 0
  // M-3 (2026-11-25): ONE gate. The payback/cost ceilings were removed as gates
  // (never independently decisive on a live session; the batch pricing covers the
  // "white fold" risk). Payback stays COMPUTED for display, never compared.
  const suffix = surfaceSuffixTokens(session)
  const surfaceTotal = suffix[0] ?? 0
  // a review pass: two calibers. `surfaceTotal`/`keptTokens` are the CAPACITY view
  // (every row, injected ones and the note included — that is what a later request
  // carries) AND the view the capacity gate judges (2026-11-29 ruling). The working-set
  // figures below are DIAGNOSTIC only: they surface how much of the kept figure is real
  // conversation, so an injected catalog cannot hide a vanished real context in the record.
  const wsSuffix = workingSetSuffixTokens(session)
  const wsTotal = wsSuffix[0] ?? 0
  const workingSetAfter = (from: number, to: number): number =>
    Math.max(0, wsTotal - Math.max(0, (wsSuffix[from] ?? 0) - (wsSuffix[to + 1] ?? 0)))
  /** Working set left by a MULTI-SPAN batch: every span's real bytes are removed. */
  const workingSetAfterSpans = (spans: readonly CondenseSpan[]): number => {
    let removed = 0
    for (const span of spans) removed += workingSetTokensInSpan(session, span.start, span.end)
    return Math.max(0, wsTotal - removed)
  }
  const indexOfSeq = new Map<number, number>()
  for (let index = 0; index < nodes.length; index += 1) indexOfSeq.set(nodes[index]!, index)
  const nodeTokens = (index: number): number => Math.max(0, (suffix[index] ?? 0) - (suffix[index + 1] ?? 0))
  const items: CondenseTimelineItem[] = []
  for (const range of ranges) {
    const index = indexOfSeq.get(range.start)
    if (index === undefined) continue
    items.push({ index, start: range.start, end: range.end, tokens: range.tokens, block: null })
  }
  for (const entry of blockRegistry(session)) {
    if (!entry.active || entry.summarySeq === null) continue
    const index = indexOfSeq.get(entry.summarySeq)
    // A carrier that is not on the surface cannot be folded. One numerically inside
    // a gap run CAN happen — seq values are NOT positionally monotonic (a checkpoint
    // node carries a higher seq than its neighbours, 2026-11-25 M1-4 test fixture:
    // carrier seq 21 sat numerically inside the gap run 2..7 while sitting
    // positionally AFTER it) — so the guard must compare POSITIONS, or the carrier
    // is priced twice (once inside the gap's tokens, once as its own item).
    if (index === undefined) continue
    if (items.some((item) => {
      const itemFrom = item.index
      const itemTo = indexOfSeq.get(item.end) ?? item.index
      return index >= Math.min(itemFrom, itemTo) && index <= Math.max(itemFrom, itemTo)
    })) continue
    items.push({
      index,
      start: entry.summarySeq,
      end: entry.summarySeq,
      tokens: nodeTokens(index),
      block: entry.kernelBlockId,
    })
  }
  items.sort((a, b) => a.index - b.index)

  // ---------------------------------------------------------------------------
  // CANDIDATE GEOMETRY
  //
  // Every foldable shape is generated ONCE and judged by the same three gates, so
  // there is no "prefix first, and when that fails try something else" order — that
  // fallback is gone, and with it the note/stretch drift it caused (the model's note
  // described the prefix while the engine folded a different row).
  //
  // A shape is a CONTIGUOUS run of timeline items: it starts at a gap run or a
  // carrier and ends at another one, and it may not cross a wall (a protected node:
  // the recent tail, the last real user turn, the newest instruction/catalog rows,
  // or a guarded row). Positions decide that, never seq values — the surface is
  // locally non-monotonic (a checkpoint node carries a much higher seq than its
  // neighbours), which is exactly the bug `recoverStaleRange` was fixed for.
  // ---------------------------------------------------------------------------
  const guarded = guardedSurfaceSeqsOf(session)
  const protectedSeqs = protectedSurfaceSeqs(session, preserveRecent)
  const wallPositions: number[] = []
  for (const seq of protectedSeqs) {
    const index = indexOfSeq.get(seq)
    if (index !== undefined) wallPositions.push(index)
  }
  for (const seq of guarded) {
    const index = indexOfSeq.get(seq)
    if (index !== undefined) wallPositions.push(index)
  }
  wallPositions.sort((a, b) => a - b)
  /** First wall STRICTLY after `position` (Infinity when none). */
  const firstWallAfter = (position: number): number => {
    let low = 0
    let high = wallPositions.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (wallPositions[mid]! <= position) low = mid + 1
      else high = mid
    }
    return low < wallPositions.length ? wallPositions[low]! : Number.POSITIVE_INFINITY
  }
  const blockedItem = (item: CondenseTimelineItem): boolean => guarded.has(item.start) || guarded.has(item.end)
  /**
   * What the host puts back when a candidate span covers the injected row it treats as
   * current (instruction baseline / skill catalog). Every geometry below charges it on
   * BOTH sides of the trade: it lands inside the one-time re-prefill and it is not a
   * saving, so the capacity gate must see the kept size WITH it and the cost column must
   * carry it (an earlier pass P1 — the candidate geometry used to price the bare suffix, while
   * the elected pick added the allowance, so the gate and the verdict disagreed).
   */
  const reinjectOf = (startSeq: number, endSeq: number): number => {
    const from = indexOfSeq.get(startSeq)
    const to = indexOfSeq.get(endSeq)
    if (from === undefined || to === undefined || to < from) return 0
    return reinjectWithin(session, from, to)
  }

  /**
   * The re-prefill a fold pays, priced from the REWRITE POINT: everything after
   * the fold's START seq is re-read once, including the shadowed holes and the
   * kept rows BETWEEN folds inside the range. `suffix[endIndex + 1]` equals this
   * only when the folded bytes are contiguous (start − tokens == end + 1); when
   * the range crosses a shadowed hole (a checkpoint node, a prior fold's carrier),
   * the end-suffix form under-reads every row the fold does NOT remove between the
   * rewrite point and the range end — live 2026-12-08, session eb90f472: a single
   * plain fold 3310..3356 crossing prior carriers quoted `re-prefills ~1396t`
   * against a next bill of 193,859, an impossible number. Same algorithm the
   * distill path already uses (below): suffix at start, minus what the fold
   * removes, plus the note it adds back, plus the re-inject allowance.
   */
  const foldCostFromStart = (startSeq: number, foldedTokens: number, noteTokens: number, reinjectTokens: number): number => {
    const startIndex = indexOfSeq.get(startSeq)
    // Fail-closed like the batch path below: an unknown rewrite point must not
    // quote a FREE fold. There is no cost gate left to fool (the payback and
    // cost ceilings were deleted — `gatesOf` holds only `capacity`), but a 0
    // would still sort first by cost and print as a fold that pays for itself;
    // an unpriceable fold must sort last and print as no figure (the printing
    // side drops non-finite prices, see condense-apply's `billed`).
    if (startIndex === undefined) return Number.POSITIVE_INFINITY
    const start = suffix[startIndex]
    if (start === undefined) return Number.POSITIVE_INFINITY
    return Math.max(0, start - foldedTokens + noteTokens) + reinjectTokens
  }

  interface Geometry {
    readonly startSeq: number
    readonly endSeq: number
    /**
     * Whether this shape STARTS at the compressible prefix's start (a cut inside the
     * first range counts — it folds the oldest bytes, just fewer of them). The model
     * writes its note BEFORE the call, so it can only predict the shape it asked for:
     * a shape that starts anywhere else would fold a stretch the note does not
     * describe (note drift), and that costs far more than a few thousand tokens.
     */
    readonly isPrefix: boolean
    readonly tokens: number
    readonly noteTokens: number
    readonly keptTokens: number
    /** REAL tokens still on the surface after this shape folds — DIAGNOSTIC; the gate uses `keptTokens`. */
    readonly workingSet: number
    readonly foldCostTokens: number
    /** Timeline item span, or -1 for a span CUT inside the first range. */
    readonly firstItem: number
    readonly lastItem: number
    /** Pre-built span for a CUT geometry (a cut is always ONE plain-seq span). */
    readonly cutSpan?: CondenseSpan
    readonly failed: ReadonlyArray<'capacity'>
  }

  const gatesOf = (tokens: number, keptTokens: number): {
    capacity: boolean
  } => ({
    // Two capacity conditions in one gate: the stretch must be able to CARRY a handoff
    // note at all (the stored-weight cap would reject a smaller one at write time), and
    // the fold must leave the whole visible surface above the floor. The floor compares
    // the CAPACITY figure (`keptTokens` — kept rows, the host's re-injected copy, and
    // the note this fold writes back), which is the same quantity the range rows and the
    // fold plan are priced with: judging the floor on `real` rows only let a surface made
    // almost entirely of summaries and injected copies pass, which made the
    // cross-barrier distillation — the most expensive rewrite point on the surface — the
    // only shape ever available (2026-11-29 ruling).
    capacity: tokens >= MIN_CONDENSE_SPAN_TOKENS
      && !belowSurfaceFloorFor(session, surfaceTotal, keptTokens, floorTokens),
    // Payback period, derived from the geometry alone (no session-length forecast):
    // the re-prefill is paid ONCE and the saving applies to every later request, so
    // the fold starts paying for itself after `cost / saving` requests. Compared as a
    // product (`cost <= span × ceiling`) to keep the default-2 boundary exact.
  })
  const failedOf = (gates: { capacity: boolean }): Geometry['failed'] => (
    gates.capacity ? [] : ['capacity']
  )

  // The prefix start is the OLDEST foldable item — the shape a caller can predict.
  const prefixStart = items.find((item) => !blockedItem(item))?.start
  const cumulative: number[] = [0]
  for (const item of items) cumulative.push(cumulative[cumulative.length - 1]! + item.tokens)
  const geometries: Geometry[] = []
  for (let first = 0; first < items.length; first += 1) {
    const head = items[first]!
    if (blockedItem(head)) continue
    const limit = firstWallAfter(head.index)
    for (let last = first; last < items.length; last += 1) {
      const tail = items[last]!
      if (blockedItem(tail)) break
      // The run may not reach or cross a wall.
      if (tail.index >= limit) break
      const tokens = cumulative[last + 1]! - cumulative[first]!
      const noteTokens = condenseNoteBudget(tokens)
      const reinjectTokens = reinjectOf(head.start, tail.end)
      // CAPACITY caliber: what a later request still carries — kept rows, the
      // host's re-injected copy, and the note this fold adds back.
      const keptTokens = Math.max(0, surfaceTotal - tokens + reinjectTokens + noteTokens)
      const startIndex = indexOfSeq.get(head.start) ?? head.index
      const endIndex = indexOfSeq.get(tail.end) ?? tail.index
      // Priced from the rewrite point (head.start), not the end: a run that
      // crosses a shadowed hole keeps the hole's neighbours billed after the
      // fold too — the end-suffix form dropped exactly those rows.
      const foldCostTokens = foldCostFromStart(head.start, tokens, noteTokens, reinjectTokens)
      const gates = gatesOf(tokens, keptTokens)
      geometries.push({
        startSeq: head.start,
        endSeq: tail.end,
        isPrefix: head.start === prefixStart,
        tokens,
        noteTokens,
        keptTokens,
        workingSet: workingSetAfter(startIndex, endIndex),
        foldCostTokens,
        firstItem: first,
        lastItem: last,
        failed: failedOf(gates),
      })
    }
  }

  // CUT INSIDE THE FIRST RANGE (lead's key point 2). When the oldest eligible range
  // is itself too big to fold — it would strand the floor, or blow the cost ceiling —
  // the right shape is a PREFIX OF THAT RANGE, not a different row. Cuts land on
  // node boundaries and go through `resolveSurfaceRange`, so the edges stay
  // tool-pairing balanced and anchorable.
  const cutFirstRange = (): Geometry | undefined => {
    const head = items.find((item) => !blockedItem(item))
    if (head === undefined) return undefined
    const headIndex = indexOfSeq.get(head.start)
    const headEndIndex = indexOfSeq.get(head.end)
    if (headIndex === undefined || headEndIndex === undefined) return undefined
    const limit = firstWallAfter(headIndex)
    const stop = Math.min(headEndIndex, limit - 1)
    let best: Geometry | undefined
    for (let position = headIndex; position <= stop; position += 1) {
      const endSeq = nodes[position] as number
      let resolved: { start: number; end: number }
      try {
        resolved = resolveSurfaceRange(session, head.start, endSeq)
      } catch {
        // No balanced+anchorable span ends here (rule 4) — this candidate simply
        // does not exist; the loop moves on to the next end edge.
        continue
      }
      const from = indexOfSeq.get(resolved.start)
      const to = indexOfSeq.get(resolved.end)
      if (from === undefined || to === undefined || to < from) continue
      const tokens = Math.max(0, (suffix[from] ?? 0) - (suffix[to + 1] ?? 0))
      const noteTokens = condenseNoteBudget(tokens)
      const reinjectTokens = reinjectWithin(session, from, to)
      const keptTokens = Math.max(0, surfaceTotal - tokens + reinjectTokens + noteTokens)
      const workingSet = workingSetAfter(from, to)
      const foldCostTokens = foldCostFromStart(resolved.start, tokens, noteTokens, reinjectTokens)
      const gates = gatesOf(tokens, keptTokens)
      if (failedOf(gates).length > 0) continue
      // Keep growing: the LARGEST cut that still passes the capacity gate is the one
      // that reclaims the most while staying legal.
      if (best !== undefined && tokens <= best.tokens) continue
      best = {
        startSeq: resolved.start,
        endSeq: resolved.end,
        // A cut inside the first range IS the prefix, just shorter: it starts where
        // the full prefix starts, so the note the model wrote still describes it.
        isPrefix: true,
        tokens,
        noteTokens,
        keptTokens,
        workingSet,
        foldCostTokens,
        firstItem: -1,
        lastItem: -1,
        cutSpan: { start: resolved.start, end: resolved.end, endBlock: null, carriers: [], tokens },
        failed: [],
      }
    }
    return best
  }

  /**
   * CROSS-BARRIER FALLBACK — fold the older side of the surface in ONE durable replace,
   * ending on the LAST active carrier's block ref. That single range folds every gap's
   * prose AND distils every carrier inside it into ONE block (kernel `applyCompression`
   * treats a range with a block-ref edge as tier 2/3), which is the only shape that
   * shrinks a surface made of MANY sub-minimum gaps: each gap alone is under
   * `MIN_CONDENSE_SPAN_TOKENS`, so no plain geometry can ever qualify.
   *
   * It runs ONLY when every normal geometry failed, and it is deliberately NOT judged
   * by the three gates: a fragment surface is exactly the case where every foldable
   * stretch is tiny, so the gates that exist to protect the working set would reject
   * the one move that reopens it. The kernels' own carrier rule is the guard here —
   * both edges must resolve (start plain seq, end block ref) or `resolveCompletedSpan`
   * refuses at write time.
   *
   * Cost: tier 2 is a REAL information loss — the originals behind those carriers stop
   * being readable at message level. That is why `kind: 'distill'` makes the result line
   * say so explicitly instead of folding silently.
   */
  const crossBarrierGeometry = (): { geometry: Geometry; spans: CondenseSpan[] } | undefined => {
    const carriers = items
      .map((item, index) => ({ item, index }))
      .filter((entry) => entry.item.block !== null && !blockedItem(entry.item))
    // Two carriers is the floor: one carrier needs no merge, and distilling a single
    // block into itself would only lose its originals for no gain.
    if (carriers.length < 2) return undefined
    const lastCarrier = carriers[carriers.length - 1]!
    // Every unblocked row before the last carrier is a candidate rewrite point. The
    // durable replace lands at the FIRST span's start, so everything from there to the
    // last span's end — including the gap rows this shape deliberately keeps visible —
    // is re-prefilled once. Always taking the oldest eligible row is what made this
    // fallback the most expensive fold on the surface (measured 2026-11-29: ~13,416t
    // reclaimed against ~127,253t of cold prefill on the next request). Scan from the
    // NEWEST eligible start and keep the cheapest legal candidate. A wall anywhere in
    // [start, lastCarrier] also bars every earlier start, so the first wall hit ends
    // the scan; a start that needs more carriers than the slice holds just walks back.
    const candidates: { geometry: Geometry; spans: CondenseSpan[] }[] = []
    // The candidate rewrite point is a CARRIER, not any row: `condenseRangesOf` starts
    // its span at the carrier it distils, so walking plain rows backwards would move
    // nothing while pretending to. Each carrier from the second-to-last backwards gives
    // a strictly later rewrite point, and a wall inside [start, lastCarrier] bars every
    // earlier carrier too — hence the break.
    for (let carrierIndex = carriers.length - 2; carrierIndex >= 0; carrierIndex -= 1) {
      const startItem = carriers[carrierIndex]!
      if (firstWallAfter(startItem.index) <= lastCarrier.index) break
      const slice = items.slice(startItem.index, lastCarrier.index + 1)
      const spans = condenseRangesOf(slice)
      if (spans.length === 0 || spans[spans.length - 1]!.endBlock === null) continue
      const folded = spans.reduce((total, span) => total + span.tokens, 0)
      if (folded < MIN_CONDENSE_SPAN_TOKENS) continue
      const noteTokens = condenseNoteBudget(folded)
      const endSeq = spans[spans.length - 1]!.end
      const reinjectTokens = reinjectOf(spans[0]!.start, endSeq)
      const keptTokens = Math.max(0, surfaceTotal - folded + reinjectTokens + noteTokens)
      const workingSet = workingSetAfterSpans(spans)
      // The rewrite point is the FIRST span's start, not the last span's end —
      // the same arithmetic the plain paths now share via foldCostFromStart.
      const foldCostTokens = foldCostFromStart(spans[0]!.start, folded, noteTokens, reinjectTokens)
      candidates.push({
        geometry: {
          startSeq: spans[0]!.start,
          endSeq,
          isPrefix: spans[0]!.start === prefixStart,
          tokens: folded,
          noteTokens,
          keptTokens,
          workingSet,
          foldCostTokens,
          firstItem: startItem.index,
          lastItem: lastCarrier.index,
          failed: [],
        },
        spans,
      })
    }
    // Same order as the normal election: cheapest per reclaimed token first (payback is a
    // SORT KEY, never a gate — M-3), then the larger reclaim. A later rewrite point is
    // cheaper to re-prefill but reclaims less, so the ratio, not the absolute cost, is
    // what decides: taking the newest carrier on a surface with a huge tail would fold
    // almost nothing while paying almost the same re-prefill. Candidates below the
    // note-carrying minimum are skipped above — a distill note that small is refused
    // downstream, so the model would pay the note rewrite for nothing.
    const chosen = candidates.sort((a, b) =>
      paybackOf(a.geometry) - paybackOf(b.geometry) || b.geometry.tokens - a.geometry.tokens)[0]
    return chosen
  }

  /**
   * MULTI-SPAN BATCHES (M-1, 2026-11-25): for every candidate lower bound i, the
   * batch folds EVERY unblocked item from i to the surface's foldable end — one
   * span per wall-free run, each run's carriers distilled via `condenseRangesOf`.
   * Verdict `m1-offline-verdict.md` §2/§3: walls + checkpoints are BARRIERS that
   * split the surface into per-segment ranges, and the full batch folds ALL of
   * them in ONE rewrite (~99% of the suffix at ~0.11 payback) — the wall itself
   * never folds (no span covers it), but spans live on BOTH sides of it, which
   * the `content` batch path already supports (M-1b precedent).
   */
  const batchGeometryAt = (first: number): { geometry: Geometry; spans: CondenseSpan[] } | undefined => {
    if (blockedItem(items[first]!)) return undefined
    // Runs of consecutive unblocked items; a run breaks at a blocked item AND at
    // any wall SITTING BETWEEN two items (a wall seq is never an item, so the
    // positional gap is the only signal it is there).
    const runs: Array<{ from: number; to: number }> = []
    let runFrom = -1
    let runTo = -1
    for (let index = first; index < items.length; index += 1) {
      const item = items[index]!
      if (blockedItem(item)) {
        if (runFrom >= 0) {
          runs.push({ from: runFrom, to: runTo })
          runFrom = -1
        }
        continue
      }
      if (runFrom >= 0) {
        // A wall between the previous item and this one splits the run: the wall
        // row itself must stay on the surface (no span may cover it).
        const previous = items[runTo]!
        const hasWallBetween = wallPositions.some((wall) => wall > previous.index && wall < item.index)
        if (hasWallBetween) {
          runs.push({ from: runFrom, to: runTo })
          runFrom = -1
        }
      }
      if (runFrom < 0) runFrom = index
      runTo = index
    }
    if (runFrom >= 0) runs.push({ from: runFrom, to: runTo })
    if (runs.length === 0) return undefined
    const spans: CondenseSpan[] = []
    for (const run of runs) {
      const runItems = items.slice(run.from, run.to + 1)
      if (runItems.some((item) => blockedItem(item))) continue
      const runSpans = condenseRangesOf(runItems)
      // One run that cannot resolve (e.g. its whole body is blocked) is SKIPPED,
      // not fatal: the other wall-free runs still fold (F8/F12, cross-review
      // 2026-11-25 — an empty run must not void the whole batch).
      if (runSpans.length === 0) continue
      spans.push(...runSpans)
    }
    if (spans.length === 0) return undefined
    const folded = spans.reduce((total, span) => total + span.tokens, 0)
    if (folded <= 0) return undefined
    const noteTokens = condenseNoteBudget(folded)
    const batchReinject = reinjectOf(spans[0]!.start, spans[spans.length - 1]!.end)
    const keptTokens = Math.max(0, surfaceTotal - folded + batchReinject + noteTokens)
    const workingSet = workingSetAfterSpans(spans)
    // Batch merge price (measured 2026-11-27, probe-batch fixture): a multi-span
    // batch's durable replace rewrites the surface at the EARLIEST span's start
    // edge, so the one re-prefill is everything after that edge minus what the
    // fold removes — `suffix[firstStartIndex] - folded`. The single-span identity
    // (`suffix[endIndex + 1]`) holds because startIdx - tokens = endIndex+1 for a
    // contiguous span; multi-span batches were under-quoted by the kept rows
    // (walls, guarded rows) sitting between the spans.
    const firstStartIndex = indexOfSeq.get(spans[0]!.start)
    // Fail-closed (F7, cross-review 2026-11-25): if the first span's start seq has no
    // suffix entry the re-prefill price is UNKNOWN, not zero — a 0 would let the
    // candidate pass the payback and cost gates on a number the engine never priced.
    if (firstStartIndex === undefined) return undefined
    const foldCostTokens = foldCostFromStart(spans[0]!.start, folded, noteTokens, batchReinject)
    return {
      geometry: {
        startSeq: spans[0]!.start,
        endSeq: spans[spans.length - 1]!.end,
        isPrefix: spans[0]!.start === prefixStart,
        tokens: folded,
        noteTokens,
        keptTokens,
        workingSet,
        foldCostTokens,
        firstItem: first,
        // The batch covers the LAST RUN's tail, not the whole item array (F6,
        // cross-review 2026-11-25): a blocked (guarded) tail after the final run
        // is NOT folded, so `lastItem` must name the last run's end — a geometry
        // record that claims the blocked rows would misstate what the fold took.
        lastItem: runs[runs.length - 1]!.to,
        failed: failedOf(gatesOf(folded, keptTokens)),
      },
      spans,
    }
  }
  const batchCandidates: Array<{ geometry: Geometry; spans: CondenseSpan[] }> = []
  for (let first = 0; first < items.length; first += 1) {
    const candidate = batchGeometryAt(first)
    if (candidate !== undefined) batchCandidates.push(candidate)
  }

  const force = election?.force === true
  const passing = geometries.filter((geometry) => geometry.failed.length === 0)
  // Order: cheapest rewrite point first (the whole point of the change — the old
  // prefix-only order elected a shape whose cost the floor then refused), then the
  // bigger saving, then the older start so the tie is stable across turns.
  // POSITION 1 is predictability, not cost: the model writes its note before the call,
  // so a shape that starts at the prefix start is the only one it can describe. Cost,
  // saving and position only order shapes WITHIN the same class. Measured reason: with
  // the cheapest-first order alone the engine systematically preferred MIDDLE/TAIL
  // rows (an earlier rewrite point always costs more), which is exactly the note drift
  // the rewrite was meant to remove.
  const byCost = (a: Geometry, b: Geometry): number =>
    Number(b.isPrefix) - Number(a.isPrefix)
    || a.foldCostTokens - b.foldCostTokens
    || b.tokens - a.tokens
    || a.startSeq - b.startSeq
  // M-1 (2026-11-25): elect the batch FIRST. For every candidate lower bound the
  // verdict's §3 measured the full batch at ~0.11 payback where the best single run
  // read ~0.20 while folding only the youngest (least consumable) stretch. Ties
  // prefer the larger saving, then FEWER spans (fewer blocks, one note per span).
  // isPrefix first: the model writes its note before the call, so the elected shape
  // must stay predictable — the oldest batch always starts at the prefix start.
  let chosenSpans: CondenseSpan[] | undefined
  let chosenKind: 'fold' | 'distill' = 'fold'
  const paybackOf = (geometry: Geometry): number =>
    geometry.tokens > 0 ? geometry.foldCostTokens / geometry.tokens : Number.POSITIVE_INFINITY
  // SAME order for both classes: isPrefix first (predictability), then the
  // LOWEST PAYBACK (verdict §3: the full batch reads ~0.11 where the best single
  // run reads ~0.20 or worse), then the bigger saving, then fewer spans.
  // The normal batch path inlines the same keys below; `byElection` is what the
  // FORCED path sorts its batch candidates with (F9: previously dead code — the
  // forced path now honors the same marginal comparison once the gate-failure
  // count is settled).
  const byElection = (a: { geometry: Geometry; spans?: ReadonlyArray<unknown> }, b: { geometry: Geometry; spans?: ReadonlyArray<unknown> }): number =>
    Number(b.geometry.isPrefix) - Number(a.geometry.isPrefix)
    || paybackOf(a.geometry) - paybackOf(b.geometry)
    || b.geometry.tokens - a.geometry.tokens
    || (a.spans?.length ?? 0) - (b.spans?.length ?? 0)
  let chosen: Geometry | undefined = passing.sort(byCost)[0]
  // M-1 (2026-11-25): among passing batches pick the LOWEST PAYBACK (verdict §3),
  // then the bigger saving, then fewer spans. The batch wins whenever its payback
  // is strictly better than the elected single run's AND it folds at least as
  // much: the batch contains every run the single shape could fold, so a better
  // payback at an equal-or-larger Σ is a strict improvement (verdict §3 measured
  // ~0.11 vs ~0.20 on a real session). isPrefix is already part of the batch
  // sort — the oldest batch starts at the prefix start, so the note stays
  // describable (the E-11 note-drift concern does not apply to a batch that
  // CONTAINS the prefix).
  const batchPassing = batchCandidates
    .filter((candidate) => candidate.geometry.failed.length === 0)
    .sort((a, b) =>
      // F14 (cross-review 2026-11-25, deliberate, not a bug): `isPrefix` first
      // means a non-prefix batch never competes while a prefix batch exists —
      // even when the non-prefix one pays back better. This is the E-11 note
      // predictability contract kept intact for batches: the model writes its
      // note BEFORE the call from the range table, so the elected shape must
      // start at the prefix start or the note describes a stretch the engine
      // did not fold. Cost, payback and span count only order WITHIN the prefix
      // class.
      Number(b.geometry.isPrefix) - Number(a.geometry.isPrefix)
      || paybackOf(a.geometry) - paybackOf(b.geometry)
      || b.geometry.tokens - a.geometry.tokens
      || a.spans.length - b.spans.length)[0]
  if (batchPassing !== undefined
    && (chosen === undefined
      || (paybackOf(batchPassing.geometry) < paybackOf(chosen)
        && batchPassing.geometry.tokens >= chosen.tokens))) {
    chosen = batchPassing.geometry
    chosenSpans = batchPassing.spans
  }
  if (chosen === undefined) {
    const cut = cutFirstRange()
    if (cut !== undefined) chosen = cut
  }
  if (chosen === undefined && force) {
    // `force` is the operator's ONE override: it may fold a shape that fails the
    // gates (never one that crosses a guard, which is not in `geometries` at all).
    // Ordering: fewer failed gates first, then the SAME election order as the
    // normal path (`byElection`, F9 — the comparator was dead code until the
    // forced path took it up), so the forced pick honors payback/saving/span-count
    // instead of raw size alone.
    const forcedBatch = batchCandidates
      .slice()
      .sort((a, b) => a.geometry.failed.length - b.geometry.failed.length || byElection(a, b))[0]
    const forcedRun = [...geometries].sort((a, b) => a.failed.length - b.failed.length || byCost(a, b))[0]
    // The batch is forced over the single run only when it folds STRICTLY more —
    // at least FORCED_BATCH_MIN_ADVANTAGE × the run's volume — and does not fail
    // MORE gates than the run does (an extra failed gate is a real regression even
    // under force). The ×2 threshold: a forced fold is the operator accepting a
    // shape risk on purpose, so the batch must buy enough extra volume to justify
    // abandoning the run the gate order would have taken; 2× is the smallest whole
    // multiple that reads as "clearly more", and below it the operator meant the
    // smaller shape.
    chosen = forcedBatch !== undefined
      && (forcedRun === undefined
        || (forcedBatch.geometry.failed.length <= forcedRun.failed.length
          && forcedBatch.geometry.tokens > forcedRun.tokens * FORCED_BATCH_MIN_ADVANTAGE))
      ? forcedBatch.geometry
      : forcedRun
    if (chosen !== undefined && forcedBatch !== undefined && chosen === forcedBatch.geometry) chosenSpans = forcedBatch.spans
  }

  if (chosen === undefined) {
    // LAST resort, and only when the normal path has nothing: a fragmented surface
    // (every gap under the note-carrying minimum) is folded across its carriers in ONE
    // transaction. `force` is checked first because an operator forcing a fold means a
    // fold, not a distillation.
    const cross = crossBarrierGeometry()
    if (cross !== undefined) {
      chosen = cross.geometry
      chosenSpans = cross.spans
      chosenKind = 'distill'
    }
  }

  if (chosen === undefined) {
    if (ranges.length === 0) {
      return {
        reason: 'no continuous run clears the kernel minimum range (counted in TOKENS, compress.minCompressRange, default 1250) \u2014 ' + refCount + ' projected nodes, nothing contiguous enough to fold',
        candidates: ranges.slice(0, 6),
      }
    }
    // Name the CLOSEST shape and every gate's arithmetic. The three gates are the
    // only reasons a fold is refused, so the refusal can be actionable without a
    // generic "nothing to fold" story.
    // "Closest" means FEWEST failed gates first, then the BIGGEST saving: a tiny run
    // that fails only the minimum-size gate is not closer to passing than a large run
    // that fails the floor, and leading with the cheapest rewrite point would name a
    // 70-token stub that no amount of waiting turns into a fold.
    const nearest = [...geometries].sort((a, b) => a.failed.length - b.failed.length || b.tokens - a.tokens)[0]
    const payback = nearest === undefined || nearest.tokens === 0
      ? null
      : nearest.foldCostTokens / nearest.tokens
    return {
      reason: nearest === undefined
        ? 'no foldable geometry exists at all \u2014 every eligible run is walled off by a guard or clears the kernel minimum by nothing'
        : condenseNoCandidateReason({
            nearest,
            startIndex: items[nearest.firstItem]?.index ?? 0,
            endIndex: items[nearest.lastItem]?.index ?? 0,
            surfaceTotal,
            floorTokens,
            payback,
            eligibleRangeCount: ranges.length,
            guardedRowCount: guarded.size,
            // an earlier pass G9: the refusal prints the SAME caliber the rows next to it
            // print, so a floor and a run size are comparable in one sentence.
            // DISPLAY ratio (a review pass F1): the refusal is read beside the range
            // table, so it must speak the caliber the table printed. The capacity
            // GATE keeps `billedRatioOf` — a fit check must stay conservative.
            caliber: { ratio: displayInflation(session) ?? 1, label: caliberNameOf(displayInflation(session)) },
          }),
      candidates: ranges.slice(0, 6),
      ...(nearest === undefined || payback === null
        ? {}
        : {
            nearest: {
              start: nearest.startSeq,
              end: nearest.endSeq,
              tokens: nearest.tokens,
              keptTokens: nearest.keptTokens,
              workingSetTokens: nearest.workingSet,
              workingSetTotal: wsTotal,
              floorTokens,
              foldCostTokens: nearest.foldCostTokens,
              paybackRequests: payback,
              failed: nearest.failed,
            },
          }),
    }
  }

  const spans: CondenseSpan[] = chosenSpans
    ?? (chosen.cutSpan !== undefined
      ? [chosen.cutSpan]
      : condenseRangesOf(items.slice(chosen.firstItem, chosen.lastItem + 1)))

  // TABLE-ELECTION ALIGNMENT (2026-11-27, live session seq4356→4361→4365→4376):
  // the model writes its note BLIND from the nudge range table, so the elected
  // stretch MUST overlap the rows that table shows. The timeline above adds the
  // ACTIVE block carriers, which `buildCompressibleSeqRanges` deliberately
  // excludes (host guards: checkpoints are their own class, rule 3/16), so an
  // election can pick a stretch made almost entirely of OLD checkpoint
  // carriers plus a thin new tail — a tier-2 distillation the table never
  // offered. The note written for the table rows then lands on carrier
  // distillation (note mismatch) and the rows themselves stay untouched.
  // Rule 7: distillation is an EXPLICIT model act (bN..bM boundaries or a
  // {firstSeq}/{lastSeq} template call) — the election must never select it
  // silently. Refuse and point at the explicit forms.
  const tableRows = ranges.filter((range) => range.tokens >= MIN_CONDENSE_SPAN_TOKENS)
  const pickFromIndex = indexOfSeq.get(spans[0]!.start)
  const pickToIndex = indexOfSeq.get(spans[spans.length - 1]!.end) ?? pickFromIndex
  const overlapsTable = pickFromIndex !== undefined && pickToIndex !== undefined && tableRows.some((range) => {
    const from = indexOfSeq.get(range.start)
    const to = indexOfSeq.get(range.end) ?? from
    if (from === undefined || to === undefined) return false
    const lo = Math.min(from, to)
    const hi = Math.max(from, to)
    return Math.min(pickFromIndex, pickToIndex) <= hi && Math.max(pickFromIndex, pickToIndex) >= lo
  })
  if (!overlapsTable) {
    const carriers = spans.flatMap((span) => span.carriers)
    return {
      reason: 'the elected stretch sits OUTSIDE the current range table: it consists mainly of already-compressed checkpoint carriers'
        + (carriers.length > 0 ? ' (' + carriers.join(', ') + ')' : '')
        + ', which the host guards keep out of the table geometry — folding them from a condense would distill tier-2 originals under a note written for the table rows (note mismatch), so the election refuses it. Distillation is an EXPLICIT act: name the blocks yourself, e.g. compress({ content: [{ startSeq: \'b1\', endSeq: \'b3\', summary: \'<your note>\' }] }) (block-id boundaries distill b1..b3 into one block), or fold a row the table shows with an explicit content range compress({ content: [{ startSeq: <rowStart>, endSeq: <rowEnd>, summary: \'<your note>\' }] }). Run acp_status again for the latest table and its Checkpoint seqs row.',
      candidates: ranges.slice(0, 6),
    }
  }
  // M-3 (2026-11-25): with the payback/cost gates gone, the cross-barrier SHAPE can
  // also arrive through the plain batch path (a run whose spans end on a block ref
  // used to be refused at ~2.3 payback, so only the dedicated fallback ever produced
  // it). The tier-2 semantics follow the SHAPE, not the path that produced it: any
  // span that ends on a carrier — or carries one — is a distillation, and the result
  // line must keep saying so (the originals behind those carriers stop being
  // readable at message level).
  const kind: 'fold' | 'distill' = spans.some((span) => span.endBlock !== null || span.carriers.length > 0)
    ? 'distill'
    : chosenKind
  const folded = spans.reduce((total, span) => total + span.tokens, 0)
  // The host re-injects one copy per IDENTITY whenever a span removes the copy it
  // considers current (see `reinjectForSpans`). Those bytes land AFTER the rewrite point,
  // so they are re-prefilled once AND stay resident: charging them to `folded` is what
  // made the live quote read 71,244t saved / 49,341t cost while the next request billed
  // 116,731 uncached.
  const reinjectTokens = reinjectForSpans(session, spans.reduce<Array<{ fromIndex: number; toIndex: number }>>((acc, span) => {
    const fromIndex = indexOfSeq.get(span.start)
    const toIndex = indexOfSeq.get(span.end)
    if (fromIndex === undefined || toIndex === undefined) return acc
    acc.push({ fromIndex, toIndex })
    return acc
  }, []))
  const noteTokens = condenseNoteBudget(folded)
  // CAPACITY caliber (what a later request carries): kept rows + the host's re-injected
  // copies + the note this fold writes back. The capacity gate judges THIS figure
  // (`gatesOf(folded, kept)` below, 2026-11-29 ruling); `workingSet` is diagnostic only.
  const kept = Math.max(0, surfaceTotal - folded + reinjectTokens + noteTokens)
  const workingSet = workingSetAfterSpans(spans)
  // Batch merge price (measured 2026-11-27, probe-batch fixture): the durable
  // replace of a MULTI-span batch rewrites the surface at the EARLIEST span's
  // start edge (the checkpoint node of the first range lands there), so the
  // one re-prefill is everything after that edge minus what the fold removes:
  // `suffix[firstStartIndex] - folded`. For a single contiguous span this reduces
  // exactly to the old `suffix[endIndex + 1]` (startIdx - tokens = endIndex+1),
  // which is why single-row pricing was never wrong — only batches were, by the
  // kept rows (barriers, guarded walls) sitting BETWEEN the spans.
  const firstStartIndex = indexOfSeq.get(spans[0]!.start)
  // The geometry's own cost already carries its reinject allowance (an earlier pass P1), so the
  // unknown-start branch must NOT add the pick-level allowance a second time.
  const foldCostTokens = firstStartIndex === undefined
    ? chosen.foldCostTokens
    : foldCostFromStart(spans[0]!.start, folded, noteTokens, reinjectTokens)
  const gates = gatesOf(folded, kept)
  return {
    spans,
    tokens: folded,
    noteTokens,
    keptTokens: kept,
    workingSetTokens: workingSet,
    workingSetTotal: wsTotal,
    floorTokens,
    belowFloor: belowSurfaceFloorFor(session, surfaceTotal, kept, floorTokens),
    aboveFloorAvailable: passing.length > 0,
    guardedRowCount: guarded.size,
    eligibleRangeCount: ranges.length,
    carrierCount: spans.reduce((total, span) => total + span.carriers.length, 0),
    kind,
    fromBatch: kind === 'fold' && chosenSpans !== undefined,
    distilledBlocks: kind === 'distill'
      ? spans.reduce((total, span) => total + span.carriers.length, 0)
      : 0,
    foldCostTokens,
    reinjectTokens,
    paybackRequests: folded > 0 ? foldCostTokens / folded : Number.POSITIVE_INFINITY,
    gates,
  }
}
