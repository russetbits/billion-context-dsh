/**
 * Provider-anchored usage — what the provider actually billed, and what a
 * compression costs to undo.
 *
 * Every compress is a durable surface replace (design decision 1), so the next
 * request re-reads everything AFTER the rewrite point: the cheaper rewrite point
 * is the later one, and the expensive one is the oldest range. Nothing in the
 * engine could say that before, because the billing lived in the host projection
 * this module reads — `sessionProjections.snapshot(session).values.tokenUsage`,
 * the same read face src/nudge.ts and src/window.ts already use for
 * contextPressure. No new service, no kernel change, no persisted member (so rule
 * 15 is untouched); the per-compress baseline lives in a WeakMap and simply
 * disappears when the session object is dropped.
 * @module billion-context-dsh/usage
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isCheckpointNode, surfaceEventsOf } from './messages.ts'

/** Cumulative per-session billing, in the host token-meter's own buckets. */
export interface ProviderUsage {
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
}

/** The minimal projection read face (mirrors src/window.ts ProjectionProbe). */
type UsageProbe = { snapshot?: (session: unknown) => { values?: { tokenUsage?: Partial<ProviderUsage> } } } | undefined

/**
 * Cumulative provider usage, or undefined when the host has no tokenUsage unit
 * (a minimal host without dsh-token-meter). Never throws.
 */
export function providerUsage(agent: Agent): ProviderUsage | undefined {
  const projections = agent.ctx?.get?.('sessionProjections') as UsageProbe
  const raw = projections?.snapshot?.(agent.session)?.values?.tokenUsage
  if (raw === undefined || typeof raw.uncachedInputTokens !== 'number') return undefined
  return {
    uncachedInputTokens: raw.uncachedInputTokens ?? 0,
    cacheReadTokens: raw.cacheReadTokens ?? 0,
    cacheWriteTokens: raw.cacheWriteTokens ?? 0,
    outputTokens: raw.outputTokens ?? 0,
  }
}

/** Total request input billed so far (the total-length caliber). */
export function totalRequestInput(usage: ProviderUsage): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

/** Snapshot-identity cache, same pattern as the block ledger (rule 14). */
const peakCache = new WeakMap<readonly unknown[], { len: number; peak: number }>()


/**
 * Peak single-request input, scanned from the append-only log: the projection
 * keeps only the newest request, so there is no historical max to read.
 * Cached per snapshot identity (a frozen array while unchanged, fresh after an
 * append), so the scan runs once per snapshot instead of per status call.
 */
export function peakRequestInput(session: Session): number {
  const events = session.snapshotEvents() as readonly SessionEvent[]
  const asKey = events as readonly unknown[]
  const cached = peakCache.get(asKey)
  if (cached !== undefined && cached.len === events.length) return cached.peak
  let peak = 0
  for (const event of events) {
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const usage = (event.data as { usage?: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } }).usage
    if (usage === undefined) continue
    const total = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    if (total > peak) peak = total
  }
  peakCache.set(asKey, { len: events.length, peak })
  return peak
}

/**
 * The NEWEST request’s input tokens — the live working set the next request
 * re-prefills from. Read from the append-only log (the projection only keeps
 * cumulative totals), so it needs no tokenMeter.
 *
 * This is the paper’s PEAK-vs-total distinction turned into an actionable
 * number (arXiv 2611.05306 §2.4): a fold re-prefills everything the prompt
 * carries AFTER the rewrite point, so live + room is what decides whether a fold
 * pays at all.
 */
export function lastRequestInput(session: Session): number {
  return lastRequestUsage(session)?.tokens ?? 0
}

/**
 * The newest billed row AND the surface seq it was appended at. A calibration pair is only
 * sound when the billed request happened AFTER the anchor was set: after a restart the log
 * still carries the pre-restart billed number while the anchor is the post-restart surface,
 * and pairing them forges a tokenizer ratio the engine never observed (a review pass).
 */
export function lastRequestUsage(session: Session): { tokens: number; seq: number } | undefined {
  // Scan only SURFACE-visible assistant events, newest first. A full-log scan
  // (snapshotEvents) can return an assistant row that a later durable replace
  // has SHADOWED: the billed number still sits in the log, but the request it
  // describes no longer represents the surface the caller is asking about —
  // live 2026-11-26 a live session: after the hot reload the newest visible
  // assistant billed 166,975 while a shadowed pre-fold row still read 198,141,
  // so acp_status reported a stale +31K live. The surface (session.surface
  // nodes → events) is the same thing the next request is built from.
  const events = surfaceEventsOf(session) as readonly SessionEvent[]
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const usage = (event.data as { usage?: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } }).usage
    if (usage === undefined) continue
    return {
      tokens: (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      seq: event.seq,
    }
  }
  return undefined
}

/**
 * A PAIRED calibration sample: what the provider billed for a request and what
 * this plugin estimated for the SAME surface at the same moment. The emergency
 * fit check needs this pairing rather than a ratio of two different moments
 * (cross-review Q3): 'billed(now) / surface(now)' mixes the fixed host overhead
 * into the tokenizer ratio, which inflates it on a small surface (a false refusal
 * that lasts forever) while hiding the overhead entirely on the live-after side
 * (a false acceptance that pays the re-prefill and still overflows).
 *
 * In-memory only: the durable event shapes are frozen (rule 15), so a restarted
 * session has no sample and the caller falls back to a conservative constant.
 */
interface RequestPair { readonly billed: number; readonly surface: number }

const requestPairs = new WeakMap<Session, RequestPair>()

/**
 * Ceiling for the tokenizer ratio. It guards a catastrophic estimator mismatch,
 * NOT a heavy step: what a step carries beyond the surface is `requestOverhead`,
 * added ADDITIVELY (cross-review Q3), so clamping the ratio cannot hide a large
 * read — a 3x pair still shows up whole in the overhead term. 2.0 leaves headroom
 * for a surface our 1-char/token rule underprices, and the fit check LOGS the
 * value it used so a bad sample is visible instead of silent.
 */
export const MAX_TOKENIZER_INFLATION = 2

/** Floor: even with no measurable overhead the engine tokenizer is not cheaper than ours. */
export const MIN_TOKENIZER_INFLATION = 1.05

/**
 * What the emergency fit check assumes with no paired sample (a restarted session
 * keeps nothing in memory): conservative, because a false acceptance is the worse
 * failure.
 */
export const DEFAULT_OVERFLOW_INFLATION = 1.15

/**
 * The surface estimate taken at the PREVIOUS `agent/pre-step`, i.e. the moment
 * BEFORE the request whose usage row is the newest one on the log.
 *
 * a review pass S2: pairing the newest billed request with the surface of the
 * CURRENT step compares two different moments — the surface already carries the
 * previous step's assistant text and tool results, so `billed` is a snapshot of
 * a smaller prompt. Both derived quantities then move the WRONG way for the fit
 * check: the ratio drifts toward 1 and `billed - surface` shrinks (or clamps to
 * zero), which under-quotes a fold that still overflows — the expensive failure.
 * Carrying the previous step's surface makes the pair describe ONE request.
 */
export interface CalibrationAnchor {
  /** The surface the NEXT request will pair against. */
  readonly tokens: number
  readonly seq: number
}

/**
 * The surface estimate taken at the PREVIOUS `agent/pre-step`, i.e. the moment
 * BEFORE the request whose usage row is the newest one on the log.
 *
 * a review pass S2: pairing the newest billed request with the surface of the
 * CURRENT step compares two different moments — the surface already carries the
 * previous step's assistant text and tool results, so `billed` is a snapshot of
 * a smaller prompt. Both derived quantities then move the WRONG way for the fit
 * check: the ratio drifts toward 1 and `billed - surface` shrinks (or clamps to
 * zero), which under-quotes a fold that still overflows — the expensive failure.
 * Carrying the previous step's surface makes the pair describe ONE request.
 */
const surfaceAtPrevStep = new WeakMap<Session, CalibrationAnchor>()

/** The (billed, anchor-seq) pair already recorded. A request that never produced a usage row
 *  (abort, rate limit, provider rejection) leaves the newest billed row unchanged, so pairing
 *  that stale number with THIS step's anchor compares a request against a surface it never
 *  sent (a review pass) — a repeat records nothing. But a genuinely new request whose total
 *  happens to equal the previous one IS a fresh sample, so the guard requires BOTH components
 *  to repeat, not just the billed number (a review pass). */
const lastPaired = new WeakMap<Session, { billed: number; anchorSeq: number }>()

/**
 * The newest seq the anchor can be dated by. `surface.nodes` is NOT monotonic: a
 * `surfaceOp: replace` splices its checkpoint/tombstone seq IN PLACE (region.ts documents
 * this), so the tail node can carry a seq LOWER than the log's newest event. And the newest
 * billed row can be an `assistant/attempt`, which is never a surface node at all. Taking the
 * surface tail alone let a pre-fold `attempt` whose seq sits BELOW the fold’s in-place checkpoint
 * seq look NEWER than that anchor, pairing the two again — exactly the forgery
 * this dating exists to stop (a review pass, both halves).
 */
function lastRecordedSeq(session: Session): number {
  const nodes = session.surface.nodes
  const surfaceTail = nodes.length > 0 ? nodes[nodes.length - 1]! : 0
  const events = session.snapshotEvents() as readonly SessionEvent[]
  const logTail = events.length > 0 ? events[events.length - 1]!.seq : 0
  return Math.max(surfaceTail, logTail)
}

/**
 * Record a calibration pair from a pre-step: the newest billed request against
 * the surface measured at the step that preceded it, then store this step's
 * surface as the anchor for the next request. The first call has no anchor and
 * records nothing, so a restarted session keeps the conservative fallback. A
 * billed row older than the anchor is never paired (see `lastRequestUsage`).
 */
export function calibrateRequestPair(session: Session, billed: number, billedSeq: number, surfaceNow: number): void {
  const previous = surfaceAtPrevStep.get(session)
  if (previous !== undefined && billed > 0 && billedSeq > previous.seq) {
    const seen = lastPaired.get(session)
    if (seen === undefined || seen.billed !== billed || seen.anchorSeq !== previous.seq) {
      recordRequestPair(session, billed, previous.tokens)
      lastPaired.set(session, { billed, anchorSeq: previous.seq })
    }
  }
  if (surfaceNow > 0) {
    surfaceAtPrevStep.set(session, { tokens: surfaceNow, seq: lastRecordedSeq(session) })
  }
}

/**
 * Point the anchor at a surface the engine itself just rewrote. The overflow path folds the
 * surface and RETRIES the same request, so the billed number of that retry belongs to the
 * FOLDED surface, while the carried anchor still holds the pre-fold one — pairing them reads a
 * tokenizer inflation of ~2× on an engine that changed nothing (a review pass).
 */
export function setCalibrationAnchor(session: Session, surface: number): void {
  if (surface <= 0) return
  // The engine just rewrote the surface. Re-pointing the anchor means the NEXT bill pairs
  // against the folded surface instead of the pre-fold one — without this, an overflow retry
  // bills the folded prompt against a pre-fold anchor and reads a phantom ~2x inflation
  // (a review pass). It deliberately does NOT touch the pressure figure: that is the newest
  // bill, verbatim, and a fold changes nothing the provider has already billed.
  surfaceAtPrevStep.set(session, { tokens: surface, seq: lastRecordedSeq(session) })
}
/**
 * The route the calibration samples belong to. A provider/model switch changes BOTH derived
 * quantities at once — the tokenizer ratio and the fixed request overhead were measured on the
 * PREVIOUS route — so a stale pair can read a huge `requestOverhead` on a smaller-window route
 * and trip `requestOverhead >= window.limit`, stopping emergency recovery after one pass
 * (a review passa, rank 1). A route change drops the samples: the fallback
 * (`DEFAULT_OVERFLOW_INFLATION`, overhead 0) is the conservative reading, and one completed turn
 * on the new route pairs honestly again. First call records the route without dropping anything.
 */
const calibrationRoute = new WeakMap<Session, string>()

export function setCalibrationRoute(session: Session, routeKey: string): void {
  const previous = calibrationRoute.get(session)
  if (previous === routeKey) return
  calibrationRoute.set(session, routeKey)
  if (previous === undefined) return
  // Every calibration SAMPLE is route-scoped and goes: the old fit describes the old route.
  // The pressure FIGURE does not change with it — it is the newest bill, verbatim, and a bill
  // the old route paid is still the newest request the provider answered. A fold does not
  // re-point the anchor through here either: the next pre-step re-anchors against whatever
  // surface then exists, and the pairing gate (billedSeq > anchor.seq) refuses any bill a
  // fold has shadowed from pairing with the folded surface — measured 2026-12-01: the
  // freeze-window pairing attempt records nothing.
  requestPairs.delete(session)
  surfaceAtPrevStep.delete(session)
  lastPaired.delete(session)
  // The fold-quote calibration is route-scoped too: the prefix-cache behavior that decides
  // a fold's real bill belongs to the provider, so samples from the previous route must not
  // calibrate this one's column.
  lastFoldBill.delete(session)
  supersededFoldBill.delete(session)
  pendingFoldQuote.delete(session)
}

/** Record the newest billed request against the surface estimate of that same moment. */
export function recordRequestPair(session: Session, billed: number, surface: number): void {
  if (billed <= 0 || surface <= 0) return
  requestPairs.set(session, { billed, surface })
}

/** billed / surface for the paired sample, clamped; undefined when there is no sample. */
export function pairedInflation(session: Session): number | undefined {
  const pair = requestPairs.get(session)
  if (pair === undefined) return undefined
  return Math.min(MAX_TOKENIZER_INFLATION, Math.max(MIN_TOKENIZER_INFLATION, pair.billed / pair.surface))
}

/**
 * A fold quote waiting for its bill (A review passb), kept deliberately dumb.
 *
 * The engine quotes a fold from surface geometry, and live measurement says that quote
 * barely predicts the bill (12 fold/bill pairs: billed/quote spread 0.01–4.99, three of
 * them billed ≈0, five of them quoted MORE than the whole post-fold prompt — which a
 * marginal re-prefill cannot be). So the quote is kept as exactly what it can honestly
 * be, an UPPER bound, and the calibration side stores nothing but the raw pair: the quote
 * we printed and the uncached the next request actually billed. No ratio, no median, no
 * clobber heuristic — a formula here would be a second number to get wrong, and a model
 * can check two plain figures but not a derived one.
 */
type PendingFoldQuote = { quote: number; foldSeq: number }
const pendingFoldQuote = new WeakMap<Session, PendingFoldQuote>()

export type FoldBill = { quote: number; billed: number; cached: number; prompt: number }
const lastFoldBill = new WeakMap<Session, FoldBill>()
/**
 * A full-miss sample (cached === 0) describes the surface AS IT WAS when that bill
 * was paid. The next fold REWRITES that surface, so the sample stops describing what
 * a new reader needs and becomes an easy false prior — a live session (2026-12-08)
 * read a stale "NOTHING reused" line as a coin-flip warning about ITS OWN fold and
 * wrote a wrong prediction branch for it. Such samples are flagged here and the
 * shared phrase demotes them to history.
 */
const supersededFoldBill = new WeakMap<Session, boolean>()

/** Stamp the quote of a fold that just landed, dated by the newest seq on the session. */
export function recordPendingFoldQuote(session: Session, quote: number): void {
  if (quote <= 0) return
  // The fold about to be quoted rewrites the surface the previous bill described.
  // A full-miss sample must not ride into the new result line as a live warning.
  const previous = lastFoldBill.get(session)
  if (previous !== undefined && previous.cached === 0) supersededFoldBill.set(session, true)
  pendingFoldQuote.set(session, { quote, foldSeq: lastRecordedSeq(session) })
}

/**
 * The uncached / cache-hit split of the newest surface-visible billed row.
 * `lastRequestUsage` deliberately sums all three components into a whole-prompt figure
 * for the live/peak display; a fold bill needs the split, because `inputTokens` is the
 * re-prefill the provider actually charged for this request.
 */
export function lastRequestBreakdown(session: Session):
  { uncached: number; cached: number; prompt: number; seq: number } | undefined {
  const events = surfaceEventsOf(session) as readonly SessionEvent[]
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const usage = (event.data as { usage?: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } }).usage
    if (usage === undefined) continue
    const uncached = usage.inputTokens ?? 0
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    return { uncached, cached, prompt: uncached + cached, seq: event.seq }
  }
  return undefined
}

/**
 * TRUE while a fold has happened and the provider has not yet billed any request built on
 * the folded surface. The pending fold quote IS the marker: it is recorded at fold time
 * and consumed by the first billed row after the fold, so its presence means the newest
 * surface-visible bill predates the fold — a pre-fold figure that no nudge may act on
 * (the fold already answered that pressure; re-firing the occupancy bands on it orders
 * exactly the compression the model just performed, live 2026-12-03: after a fold the
 * nudge re-fired on the pre-fold bill at 72% until the next bill landed). The nudge path
 * skips WHOLE nudge injections during this window — not just the emergency band.
 */
export function foldAwaitingBill(session: Session): boolean {
  return pendingFoldQuote.get(session) !== undefined
}

/**
 * TRUE while the newest surface-visible bill predates the latest durable surface
 * rewrite — a checkpoint node. Such a bill describes the PRE-rewrite context, so no
 * nudge band may act on it.
 *
 * `foldAwaitingBill` already covers the engine's OWN folds through the in-memory
 * pending quote, but a HOST `/compact` (compaction-basic) rewrites the surface WITHOUT
 * writing that quote, and the WeakMap quote does not survive a restart anyway. This
 * reads the durable log instead: every rewrite — engine fold AND host compact — lands a
 * checkpoint node whose source is `compact-checkpoint` / legacy `plugin:'compact'`
 * (region.ts `checkpointSourceFor`, the ONE shape both writers emit), so comparing the
 * newest such node's seq against the bill's seq is a restart-safe staleness test. When
 * the next request bills the rewritten surface (a newer assistant row with usage, seq
 * past the checkpoint) this flips back to FALSE with no cleanup. FALSE when there is no
 * bill at all — that is the no-bill path `resolveTokenCount` already handles, not a
 * staleness signal.
 */
export function billPredatesLatestRewrite(session: Session): boolean {
  const usage = lastRequestUsage(session)
  if (usage === undefined) return false
  const events = surfaceEventsOf(session) as readonly SessionEvent[]
  let latestRewriteSeq = -1
  for (const event of events) {
    if (!isCheckpointNode(event)) continue
    if (event.seq > latestRewriteSeq) latestRewriteSeq = event.seq
  }
  return latestRewriteSeq > usage.seq
}

/**
 * One fold, one bill: the first billed row after the fold's seq answers the pending quote
 * and consumes it, so two folds before any request cannot stack onto one bill. A row at or
 * before the fold belongs to an earlier request (the an earlier pass/13 forgery class) and is
 * ignored. What is stored is the pair as observed — both numbers are directly readable in
 * the usage panel, so a wrong reading is visible rather than buried in a derived factor.
 */
export function recordFoldOutcome(session: Session, billedSeq: number, breakdown: { uncached: number; cached: number; prompt: number }): void {
  const pending = pendingFoldQuote.get(session)
  if (pending === undefined || breakdown.prompt <= 0 || billedSeq <= pending.foldSeq) return
  pendingFoldQuote.delete(session)
  supersededFoldBill.delete(session)
  lastFoldBill.set(session, { quote: pending.quote, billed: breakdown.uncached, cached: breakdown.cached, prompt: breakdown.prompt })
}

/**
 * One plain sentence about the last fold bill, shared by every place that prints it so the
 * copies cannot drift apart, and carrying no derived quantity. A bill with NOTHING reused
 * is stated as a fact rather than filtered out: that request re-read its whole prompt,
 * which is the signature of the request head changing (a system-prompt or registry edit),
 * and the number then belongs to the host rather than to the fold. The reader sees that
 * instead of being handed an excluded sample.
 */
export function foldBillPhrase(session: Session, quoteBilled?: (tokens: number) => number): string {
  const bill = lastFoldBill.get(session)
  if (bill === undefined) return ''
  const shown = (n: number) => n.toLocaleString('en-US')
  // TWO calibers in this sentence, and only the quote needs converting: `quote` is our
  // LOCAL estimate (`recordPendingFoldQuote` receives a local figure), while `billed` is
  // `breakdown.uncached` — the provider's own number, exactly as charged. A caller that
  // already plots in provider-est passes its converter here; leaving it out keeps the
  // old local wording for any caller with no ratio.
  const quoteShown = quoteBilled === undefined ? bill.quote : quoteBilled(bill.quote)
  const superseded = supersededFoldBill.get(session) === true
  const head = superseded ? 'An earlier fold' : 'The previous fold'
  const tail = bill.cached === 0
    ? (superseded
      ? ` with NOTHING reused — historical note only: that bill described the surface BEFORE the fold quoted below (it re-read its whole prompt, likely a changed request head), so it does not predict this fold's price.`
      : ` with NOTHING reused — that request re-read its whole prompt, so its bill is not the fold's.`)
    : ` (its request reused ~${shown(bill.cached)}t).`
  return ` ${head} was quoted ~${shown(quoteShown)}t and its next request billed ~${shown(bill.billed)}t${tail}`
}

/**
 * The last fold whose bill the provider has answered, plus how many such pairs this process
 * has seen. `undefined` before the first answered fold — callers print nothing rather than
 * inventing a coefficient.
 */
export function lastFoldBillOf(session: Session): FoldBill | undefined {
  return lastFoldBill.get(session)
}

/**
 * The factor that turns ONE of our local token estimates into what the provider
 * actually bills for it. `pairedInflation` is exactly that ratio (billed ÷ the
 * surface estimate measured with `defaultCountTokens`, the same caliber every
 * pricing column uses), so a display layer that multiplies by it reports numbers the
 * model can put into the same arithmetic as `live` / `peak` / `window` — which is what
 * the fold columns need (an earlier pass P3/P6: a table row priced locally and a live figure
 * billed by the provider are two different "tokens" in one sentence, and one fold was
 * showing two different "saved" numbers).
 *
 * With no paired sample the factor is `1`: an UNCALIBRATED figure is our own count,
 * not a guessed 15% haircut. The first completed turn on the route calibrates it.
 */
export function billedRatioOf(session: Session): number {
  return pairedInflation(session) ?? 1
}

/**
 * The same measured ratio, WITHOUT the `MIN_TOKENIZER_INFLATION` floor — for
 * DISPLAY only.
 *
 * The floor exists because a safety check must never assume the engine bills
 * less than we estimate. Display has the opposite duty: it must not turn a
 * cheaper-than-estimated provider into a more expensive one. Live Chinese
 * session (2026-12-10): the range table advertised 110.0K of compressible
 * context inside a 76.0K prompt, which is arithmetically impossible unless a
 * ratio BELOW the floor was lifted to it — i.e. the provider really billed less
 * per message than our counter estimated, and the floor turned that discount
 * into a surcharge. A quantity larger than the whole it belongs to is not a
 * rounding error; it is the floor laundering an estimate into a false fact.
 * `tests/caliber.test.ts` CL-2b pins the behaviour with a round 6900/10000 =
 * 0.69 sample, so the claim is reproducible without trusting this comment's
 * session numbers.
 * The upper clamp stays: it stops a degenerate pairing from inflating rows
 * without bound.
 */
export function displayInflation(session: Session): number | undefined {
  const pair = requestPairs.get(session)
  if (pair === undefined) return undefined
  return Math.min(MAX_TOKENIZER_INFLATION, pair.billed / pair.surface)
}

/** The printed caliber name for ONE ratio. Exported so a DISPLAY caller can label the
 *  ratio it actually used instead of re-deriving a different one (a review pass F2:
 *  `acp_status` printed x1.05 beside a range table priced at x0.69 in the same turn). */
export function caliberNameOf(ratio: number | undefined): string {
  return ratio === undefined ? 'local-est' : `provider-est (x${ratio.toFixed(2)})`
}

/**
 * The CALIBER label every printed token figure must carry (an earlier pass G9).
 *
 * A `local-est` figure is our own `defaultCountTokens` count with no paired
 * provider sample — the model must not put it in the same arithmetic as a
 * billed number. Once a pair exists the figure is the provider-billed count, and
 * the printed factor says exactly which conversion produced it. Never a guessed
 * haircut: an uncalibrated label says "estimate", it does not silently inflate.
 */
export function caliberLabelOf(session: Session): string {
  return caliberNameOf(pairedInflation(session))
}

/** Convert ONE local estimate into the printed billed count (an earlier pass P3). */
export function billedTokens(tokens: number, ratio: number): number {
  return Math.round(tokens * ratio)
}

/**
 * What the provider billed beyond our surface estimate — the fixed per-request
 * overhead (system prompt, tool registry, host rows). It stays live after a fold,
 * so a post-fold projection must carry it, not fold it away.
 */
export function requestOverhead(session: Session): number {
  const pair = requestPairs.get(session)
  if (pair === undefined) return 0
  return Math.max(0, pair.billed - pair.surface)
}

interface CompressBaseline { readonly uncached: number; readonly count: number }

const compressBaselines = new WeakMap<Session, CompressBaseline>()

/** Remember the billed uncached total at the moment of a successful compress. */
export function recordCompressCost(session: Session, usage: ProviderUsage | undefined): void {
  if (usage === undefined) return
  const previous = compressBaselines.get(session)
  compressBaselines.set(session, { uncached: usage.uncachedInputTokens, count: (previous?.count ?? 0) + 1 })
}

/**
 * Uncached input billed since the last recorded compress — the price the model
 * just paid for the invalidated prefix. null when no compress is recorded yet
 * (a fresh session) or the host reports no usage, so the nudge stays untouched.
 */
export function costSinceLastCompress(
  session: Session,
  usage: ProviderUsage | undefined,
): { delta: number; count: number } | null {
  const baseline = compressBaselines.get(session)
  if (baseline === undefined || usage === undefined) return null
  return { delta: Math.max(0, usage.uncachedInputTokens - baseline.uncached), count: baseline.count }
}
