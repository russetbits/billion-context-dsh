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
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
/** Cumulative per-session billing, in the host token-meter's own buckets. */
export interface ProviderUsage {
    readonly uncachedInputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
}
/**
 * Cumulative provider usage, or undefined when the host has no tokenUsage unit
 * (a minimal host without dsh-token-meter). Never throws.
 */
export declare function providerUsage(agent: Agent): ProviderUsage | undefined;
/** Total request input billed so far (the total-length caliber). */
export declare function totalRequestInput(usage: ProviderUsage): number;
/**
 * Peak single-request input, scanned from the append-only log: the projection
 * keeps only the newest request, so there is no historical max to read.
 * Cached per snapshot identity (a frozen array while unchanged, fresh after an
 * append), so the scan runs once per snapshot instead of per status call.
 */
export declare function peakRequestInput(session: Session): number;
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
export declare function lastRequestInput(session: Session): number;
/**
 * The newest billed row AND the surface seq it was appended at. A calibration pair is only
 * sound when the billed request happened AFTER the anchor was set: after a restart the log
 * still carries the pre-restart billed number while the anchor is the post-restart surface,
 * and pairing them forges a tokenizer ratio the engine never observed (a review pass).
 */
export declare function lastRequestUsage(session: Session): {
    tokens: number;
    seq: number;
} | undefined;
/**
 * Ceiling for the tokenizer ratio. It guards a catastrophic estimator mismatch,
 * NOT a heavy step: what a step carries beyond the surface is `requestOverhead`,
 * added ADDITIVELY (cross-review Q3), so clamping the ratio cannot hide a large
 * read — a 3x pair still shows up whole in the overhead term. 2.0 leaves headroom
 * for a surface our 1-char/token rule underprices, and the fit check LOGS the
 * value it used so a bad sample is visible instead of silent.
 */
export declare const MAX_TOKENIZER_INFLATION = 2;
/** Floor: even with no measurable overhead the engine tokenizer is not cheaper than ours. */
export declare const MIN_TOKENIZER_INFLATION = 1.05;
/**
 * What the emergency fit check assumes with no paired sample (a restarted session
 * keeps nothing in memory): conservative, because a false acceptance is the worse
 * failure.
 */
export declare const DEFAULT_OVERFLOW_INFLATION = 1.15;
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
    readonly tokens: number;
    readonly seq: number;
}
/**
 * Record a calibration pair from a pre-step: the newest billed request against
 * the surface measured at the step that preceded it, then store this step's
 * surface as the anchor for the next request. The first call has no anchor and
 * records nothing, so a restarted session keeps the conservative fallback. A
 * billed row older than the anchor is never paired (see `lastRequestUsage`).
 */
export declare function calibrateRequestPair(session: Session, billed: number, billedSeq: number, surfaceNow: number): void;
/**
 * Point the anchor at a surface the engine itself just rewrote. The overflow path folds the
 * surface and RETRIES the same request, so the billed number of that retry belongs to the
 * FOLDED surface, while the carried anchor still holds the pre-fold one — pairing them reads a
 * tokenizer inflation of ~2× on an engine that changed nothing (a review pass).
 */
export declare function setCalibrationAnchor(session: Session, surface: number): void;
export declare function setCalibrationRoute(session: Session, routeKey: string): void;
/** Record the newest billed request against the surface estimate of that same moment. */
export declare function recordRequestPair(session: Session, billed: number, surface: number): void;
/** billed / surface for the paired sample, clamped; undefined when there is no sample. */
export declare function pairedInflation(session: Session): number | undefined;
export type FoldBill = {
    quote: number;
    billed: number;
    cached: number;
    prompt: number;
};
/** Stamp the quote of a fold that just landed, dated by the newest seq on the session. */
export declare function recordPendingFoldQuote(session: Session, quote: number): void;
/**
 * The uncached / cache-hit split of the newest surface-visible billed row.
 * `lastRequestUsage` deliberately sums all three components into a whole-prompt figure
 * for the live/peak display; a fold bill needs the split, because `inputTokens` is the
 * re-prefill the provider actually charged for this request.
 */
export declare function lastRequestBreakdown(session: Session): {
    uncached: number;
    cached: number;
    prompt: number;
    seq: number;
} | undefined;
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
export declare function foldAwaitingBill(session: Session): boolean;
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
export declare function billPredatesLatestRewrite(session: Session): boolean;
/**
 * One fold, one bill: the first billed row after the fold's seq answers the pending quote
 * and consumes it, so two folds before any request cannot stack onto one bill. A row at or
 * before the fold belongs to an earlier request (the an earlier pass/13 forgery class) and is
 * ignored. What is stored is the pair as observed — both numbers are directly readable in
 * the usage panel, so a wrong reading is visible rather than buried in a derived factor.
 */
export declare function recordFoldOutcome(session: Session, billedSeq: number, breakdown: {
    uncached: number;
    cached: number;
    prompt: number;
}): void;
/**
 * One plain sentence about the last fold bill, shared by every place that prints it so the
 * copies cannot drift apart, and carrying no derived quantity. A bill with NOTHING reused
 * is stated as a fact rather than filtered out: that request re-read its whole prompt,
 * which is the signature of the request head changing (a system-prompt or registry edit),
 * and the number then belongs to the host rather than to the fold. The reader sees that
 * instead of being handed an excluded sample.
 */
export declare function foldBillPhrase(session: Session, quoteBilled?: (tokens: number) => number): string;
/**
 * The last fold whose bill the provider has answered, plus how many such pairs this process
 * has seen. `undefined` before the first answered fold — callers print nothing rather than
 * inventing a coefficient.
 */
export declare function lastFoldBillOf(session: Session): FoldBill | undefined;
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
export declare function billedRatioOf(session: Session): number;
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
export declare function displayInflation(session: Session): number | undefined;
/** The printed caliber name for ONE ratio. Exported so a DISPLAY caller can label the
 *  ratio it actually used instead of re-deriving a different one (a review pass F2:
 *  `acp_status` printed x1.05 beside a range table priced at x0.69 in the same turn). */
export declare function caliberNameOf(ratio: number | undefined): string;
/**
 * The CALIBER label every printed token figure must carry (an earlier pass G9).
 *
 * A `local-est` figure is our own `defaultCountTokens` count with no paired
 * provider sample — the model must not put it in the same arithmetic as a
 * billed number. Once a pair exists the figure is the provider-billed count, and
 * the printed factor says exactly which conversion produced it. Never a guessed
 * haircut: an uncalibrated label says "estimate", it does not silently inflate.
 */
export declare function caliberLabelOf(session: Session): string;
/** Convert ONE local estimate into the printed billed count (an earlier pass P3). */
export declare function billedTokens(tokens: number, ratio: number): number;
/**
 * What the provider billed beyond our surface estimate — the fixed per-request
 * overhead (system prompt, tool registry, host rows). It stays live after a fold,
 * so a post-fold projection must carry it, not fold it away.
 */
export declare function requestOverhead(session: Session): number;
/** Remember the billed uncached total at the moment of a successful compress. */
export declare function recordCompressCost(session: Session, usage: ProviderUsage | undefined): void;
/**
 * Uncached input billed since the last recorded compress — the price the model
 * just paid for the invalidated prefix. null when no compress is recorded yet
 * (a fresh session) or the host reports no usage, so the nudge stays untouched.
 */
export declare function costSinceLastCompress(session: Session, usage: ProviderUsage | undefined): {
    delta: number;
    count: number;
} | null;
