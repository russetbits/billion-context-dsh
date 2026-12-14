/**
 * Condense ELECTION: foldable geometry, the working-set floor gate, the pick and
 * the refusal wording that names which gate fired.
 *
 * Engine-picked folds must never cross the walls a model-driven fold may cross
 * (active user turn, instruction row, skill catalog), so the wall rules live
 * here rather than in the tool surface.
 */
import { type CompressionCore } from './kernel/index.ts';
import type { Session } from '@deepseek-ai/dsh-session';
import { type SeqCompressibleRange, type FoldPricing } from './region.ts';
export interface CondenseSpan {
    readonly start: number;
    readonly end: number;
    readonly endBlock: string | null;
    readonly carriers: ReadonlyArray<string>;
    readonly tokens: number;
}
/** The foldable PREFIX a condense submits, priced as ONE rewrite. */
export interface CondensePick {
    /**
     * The ranges to submit, oldest-first. ONE range carries the whole prefix; a
     * SECOND, gap-only range appears when the prefix ends on a gap that sits after
     * the last carrier (`condenseRangesOf` explains why the two cannot merge).
     */
    readonly spans: ReadonlyArray<CondenseSpan>;
    readonly tokens: number;
    /** Note tokens that stay resident after the fold — one note per submitted range. */
    readonly noteTokens: number;
    readonly keptTokens: number;
    /**
     * Working-set (REAL, non-injected) tokens remaining after this fold — a DIAGNOSTIC,
     * it gates nothing. The capacity gate (`gates.capacity`) is judged on `keptTokens`,
     * the CAPACITY figure: injected rows and the note occupy every later request too
     * (2026-11-29 ruling — "the fold floor reads the WHOLE visible surface"; judging it
     * on real rows only let a mostly-injected surface pass while the conversation was
     * gone). This field only surfaces how much of the kept figure is real conversation.
     */
    readonly workingSetTokens: number;
    /** The non-injected surface total — DIAGNOSTIC companion of `workingSetTokens`. */
    readonly workingSetTotal: number;
    readonly floorTokens: number;
    readonly belowFloor: boolean;
    /**
     * Whether ONE eligible row folded ALONE still leaves the floor. A refusal that
     * tells the model to fold bigger when nothing bigger is eligible is a loop
     * generator: every wider span is guarded (cross-review Q3).
     */
    readonly aboveFloorAvailable: boolean;
    /**
     * How many surface rows the guards refuse (current instruction copies, the
     * newest skill catalog, the active user turn). A session that is wide but
     * walled is NOT stuck — telling it to fold wider sends it into the guard
     * (cross-review Q4).
     */
    readonly guardedRowCount: number;
    /** How many eligible ranges the geometry produced at all (0 = nothing clears the kernel minimum). */
    readonly eligibleRangeCount: number;
    /** Active blocks this fold distils (summed over `spans`). */
    readonly carrierCount: number;
    /**
     * What ONE fold re-prefills: every token after the EARLIEST span's start minus
     * what the fold removes, PLUS what the host re-injects (`reinjectTokens`).
     */
    readonly foldCostTokens: number;
    /**
     * Tokens the host puts BACK after this fold (a baseline instruction copy and/or
     * the skill catalog). They are excluded from the saving and included in the
     * cost — they land after the rewrite point, so every later request carries them.
     */
    readonly reinjectTokens: number;
    /** `foldCostTokens / tokens` — requests needed for the permanent saving to repay the one-time rewrite. */
    readonly paybackRequests: number;
    /**
     * What the fold DOES. `fold` replaces consumed prose (the normal case);
     * `distill` is the cross-barrier fallback: it folds the gaps AND distils every
     * active carrier inside the span into one block, which is a TIER 2 operation —
     * the originals behind those carriers leave the visible surface but stay recall-readable (recall({ blockId }) still pages the full original messages — the log keeps the bytes).
     */
    readonly kind: 'fold' | 'distill';
    /** Blocks this fold distils into one (0 for a plain fold). */
    readonly distilledBlocks: number;
    /**
     * True when the elected shape came from a `batchGeometryAt` candidate (the M-1
     * multi-span batch path, normal or forced) — NOT from the plain-run election or
     * the cross-barrier distillation. F10 (cross-review 2026-11-25): the refusal
     * copy must judge the batch shape by its ORIGIN, not by `spans.length`, because
     * a one-run batch and a plain prefix are the same single span.
     */
    readonly fromBatch: boolean;
    /** The ONE gate verdict (M-3 2026-11-25): capacity. Payback/cost stay computed
     *  for display (`paybackRequests`, `foldCostTokens`) but gate nothing. */
    readonly gates: {
        /** Folded span is big enough to carry a handoff AND the remainder stays above the floor. */
        readonly capacity: boolean;
    };
}
export interface CondenseMiss {
    readonly reason: string;
    readonly candidates: SeqCompressibleRange[];
    /**
     * The geometry that came CLOSEST to passing, with every gate's numbers. Present
     * whenever any geometry existed: the refusal has to say which gate failed and by
     * how much, or the model is left guessing (and retries the same shape).
     */
    readonly nearest?: {
        readonly start: number;
        readonly end: number;
        readonly tokens: number;
        readonly keptTokens: number;
        /** REAL tokens left by the closest shape — DIAGNOSTIC; the capacity gate fails on `keptTokens`. */
        readonly workingSetTokens: number;
        readonly workingSetTotal: number;
        readonly floorTokens: number;
        readonly foldCostTokens: number;
        readonly paybackRequests: number;
        readonly failed: ReadonlyArray<'capacity'>;
    };
}
/** Position of a surface seq, or -1 when it is not on the surface. */
export declare function indexOfSurfaceSeq(session: Session, seq: number): number;
/** One entry of the prefix timeline: a compressible gap run or one block carrier. */
interface CondenseTimelineItem {
    readonly index: number;
    readonly start: number;
    readonly end: number;
    readonly tokens: number;
    /** Kernel block id when this item is an active block's checkpoint carrier. */
    readonly block: string | null;
}
/**
 * How many note tokens the fold is assumed to keep resident. The batch writes ONE
 * shared note that every submitted range carries (F1, cross-review 2026-11-25) —
 * the model does not write N summaries for an N-span batch — so the budget is ONE
 * note's size, never ×N. Capped at `MAX_NOTE_WEIGHT_RATIO × Σ` so the floor
 * arithmetic below and the write-time weight gate (which compares against the
 * whole batch Σ) cannot disagree about the same fold.
 */
export declare function condenseNoteBudget(tokens: number): number;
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
export declare function condenseRangesOf(items: ReadonlyArray<CondenseTimelineItem>): CondenseSpan[];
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
export declare function pickCondenseSpan(session: Session, turn: ReturnType<CompressionCore['processTurn']>, preserveRecent: number, foldPricing?: FoldPricing, election?: {
    readonly force?: boolean;
}): CondensePick | CondenseMiss;
export {};
