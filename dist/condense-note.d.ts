/**
 * Condense copy: how a fold is REPORTED — payback formatting, the refusal text
 * that names the gate, note shape and the note WEIGHT rule.
 *
 * Every number in this copy must speak one unit and one caliber: the refusal and
 * the rows next to it are read together, and a mixed caliber is what made a
 * model retry a fold that had already passed (an earlier pass G9).
 */
import { MIN_CONDENSE_SPAN_TOKENS } from './region.ts';
import { CondensePick } from './condense-elect.ts';
/** `1.0` — one decimal, the way every refusal/recommendation prints a payback. */
export declare function formatPayback(foldCostTokens: number, spanTokens: number): string;
/** Format a payback ratio the way the model-facing copy prints it (`2.3 req`). */
export declare function paybackLabel(foldCostTokens: number, spanTokens: number): string;
/**
 * Why no shape passed — with the arithmetic, per gate.
 *
 * The model cannot act on "nothing is foldable": it needs to know WHICH gate failed
 * and by how much, because two of the three are numeric thresholds it can influence
 * (fold a bigger stretch, or wait), while the third is a hard capability floor.
 */
export declare function condenseNoCandidateReason(input: {
    readonly startIndex: number;
    readonly endIndex: number;
    readonly nearest: {
        readonly startSeq: number;
        readonly endSeq: number;
        readonly tokens: number;
        readonly keptTokens: number;
        /** REAL (non-injected) tokens left on the surface — DIAGNOSTIC; the capacity gate fails on `keptTokens` (2026-11-29 ruling). */
        readonly workingSet: number;
        readonly foldCostTokens: number;
        readonly failed: ReadonlyArray<'capacity'>;
    };
    readonly surfaceTotal: number;
    readonly floorTokens: number;
    readonly payback: number | null;
    readonly eligibleRangeCount: number;
    readonly guardedRowCount: number;
    /** Same caliber the rows and the floor are printed in (an earlier pass G9). */
    readonly caliber?: {
        readonly ratio: number;
        readonly label: string;
    };
}): string;
/**
 * Refusal copy for a below-floor condense. The THREE branches ARE the point
 * (cross-review Q4): two-branch copy conflated "nothing wider is above the floor"
 * with "nothing is eligible at all", so a session whose reclaimable area is merely
 * FRAGMENTED by the guards was told to stop compressing — and a session with
 * nothing to fold was told to widen into a guard. Both are loops. Exported so
 * every branch is testable without building three fixtures.
 */
export declare function condenseFloorRefusal(pick: CondensePick, floor: number, requestLiveTokens?: number, caliber?: {
    readonly ratio: number;
    readonly label: string;
}): string;
/**
 * Still-foldable prefix description (problem 4, live session 011470e0 seq 791):
 * a multi-span batch is POSITION-ordered, so `firstSpan.start` can exceed
 * `lastSpan.end` numerically (a distilled checkpoint node carries a much higher
 * seq than the gap run after it). Printing `seqs 789..762` reads as a reversed
 * range. Exported so the rendering branch is unit-testable: a mixed distill+gap
 * pick MUST never print a descending `seqs X..Y` pair.
 */
export declare function describePrefixSpans(spans: ReadonlyArray<{
    readonly start: number;
    readonly end: number;
}>): string;
/**
 * A condense note replaces a stretch the model never named, so it must carry the
 * handoff the model would have written by hand: what the work IS, and what runs
 * next. A note missing either heading turns one fold into a re-run of consumed
 * exploration, which costs more than the fold saved.
 */
export declare const CONDENSE_TASK: RegExp;
export declare const CONDENSE_NOW: RegExp;
export declare function missingCondenseHeadings(note: string): string[];
/**
 * The four advisory fields of arXiv 2611.05306 Appendix A (Task and Now are the
 * two enforced above). ADVISORY, never a gate: a hard six-heading gate costs
 * resident prompt text plus a retry loop, and on an open-weight model that trade
 * measured worse than the missing fields (both cross-reviews rejected the hard
 * gate). A note missing the rest folds with a one-line warning.
 */
export declare const CONDENSE_FIELDS: ReadonlyArray<readonly [RegExp, string]>;
export declare function condenseNoteGaps(note: string): string[];
/**
 * Does the note actually COMPRESS? Three cross-reviews killed the earlier
 * post-fold duplication warning: it fires AFTER the fold lands, so obeying it
 * means rewriting the note and paying a second full re-prefill — costlier to act
 * on than to ignore — and lexical shingles flag exactly the verbatim identifiers,
 * paths and error strings a good note SHOULD carry.
 *
 * The replacement is deterministic, pre-fold and language-independent: compare
 * the note’s weight against the stretch it replaces. A note weighing a third of
 * the folded span is not a briefing, it is a second copy that stays resident in
 * every later request — the fold never earns its one-time re-prefill back.
 */
export declare const MAX_NOTE_WEIGHT_RATIO = 0.35;
/**
 * What a handoff note should weigh on this host. 2026-11-27 revision: information
 * beats brevity — the host's own compaction-basic prompt (dsh-compaction-basic
 * `COMPACTION_INSTRUCTION`, 8 sections, "preserve exact file paths, commands, error
 * strings, identifiers") ships with NO token budget at all, and the 400t regime
 * measurably starved notes of the Pointers/Verification content a resumed session
 * re-derives most expensively (measured live on this repo's own maintenance
 * session, 2026-11-27). 900 is the old-distribution p75 (~690t) with headroom —
 * the number keeps the MIN_CONDENSE_SPAN derivation and the budget DISPLAYS honest
 * without ever being a cap the model must chase.
 */
export declare const TYPICAL_HANDOFF_NOTE_TOKENS = 900;
/**
 * Absolute ceiling on a stored handoff note, independent of the weight ratio.
 *
 * The ratio alone does not bound a note: at `MAX_NOTE_WEIGHT_RATIO` an 84K stretch
 * admits 29K tokens, so it never fires on the folds that matter. This ceiling is the
 * one place a note is CLIPPED, and the 2026-11-27 revision sets its trade: the
 * information loss of clipping a note (re-derived work, lost exact values) costs far
 * more than the resident tokens the tail would have occupied. 4000 keeps every note
 * written under the information-first doctrine intact and only catches true runaway
 * narratives (the 2026-11-24 5.2K outlier). The skeleton headings sit at the TOP of
 * a note written to the skeleton, so a tail cut still drops narrative first.
 */
export declare const MAX_HANDOFF_NOTE_TOKENS = 4000;
/**
 * M-1 (2026-11-25, verdict §6): the largest TOTAL a single condense call submits.
 * The offline replay measured a real 16-segment batch at ~235Kt — one note cannot
 * honestly cover that in one response. Above this ceiling the condense path
 * submits the FIRST sub-80Kt batch only and reports the rest as follow-up
 * batches; each later call pays its own re-prefill but writes a note that
 * actually describes what it folded.
 */
export declare const CONDENSE_BATCH_SPLIT_TOKENS = 80000;
/**
 * F11 (cross-review 2026-11-25): the forced election prefers a multi-span batch
 * over the best single run only when the batch folds STRICTLY more than this
 * multiple of the run's volume (and does not fail more gates). Rationale: a
 * forced fold means the operator accepted a shape risk on purpose, so the batch
 * must buy enough extra volume to justify abandoning the run the gate order
 * would have taken — 2× is the smallest whole multiple that reads as "clearly
 * more"; below it the operator meant the smaller shape.
 */
export declare const FORCED_BATCH_MIN_ADVANTAGE = 2;
/** 单条模型段级 note 的字符上限：1-3 行小结，超长截尾。 */
export declare const MAX_SEGMENT_NOTE_CHARS = 600;
/** 段级 note 输入行（condense.spans 的元素）。 */
export interface SegmentSpanNote {
    readonly startSeq: number;
    readonly endSeq: number;
    readonly note: string;
}
/**
 * 归一模型提交的 `condense.spans`：字符串 seq 转 number、trim、空 note 丢弃、
 * 超长截尾。start > end 的条目按交换后的区间保留（与 content 的 swap 语义一致）。
 * 引擎不校验 spans 是否命中 elected spans——不命中的条目自然无人引用。
 */
export declare function normalizeSegmentNotes(raw: unknown): SegmentSpanNote[];
/**
 * 一个 submitted span 对应的段级 note 文本：取与该 span 区间**相交**的模型条目，
 * 按起始 seq 排序拼接。无命中返回 undefined（调用方落机械描述兜底）。
 * 相交而非包含：模型的分段与引擎 elected spans 不必逐边对齐。
 */
export declare function segmentNoteForSpan(notes: readonly SegmentSpanNote[], start: number, end: number): string | undefined;
/**
 * 机械描述行（兜底 b）：从 surface 元数据生成，不含任何模型摘要。给指针块的
 * 读者最低限度的定位信息（该段范围 + 行数 + 体积 + 工具构成）。
 */
export declare function mechanicalSpanLine(start: number, end: number, messages: number, tokens: number, toolMessages: number): string;
/**
 * Cut a note down to a token ceiling, keeping whole LINES from the top — with one
 * exception: a HEADING line (## Task …, up to #### and **bold** forms) is never
 * dropped, and its body is only dropped whole-line.
 *
 * The old head-kept cut could amputate a whole tail SECTION (Pointers,
 * Verification, Dead ends) while the model under the information-first doctrine
 * puts exactly those sections late in the note. Keeping every heading means the
 * truncated note still SHOWS which fields existed; a resumed reader can ask for
 * the missing body through recall instead of never learning the field was
 * there. A heading line costs ~3-5 tokens — bounded by the heading count, not by
 * the note size. Truncating costs nothing; refusing costs the model a full
 * rewrite, and output tokens are priced well above cached input.
 */
export declare function truncateNoteToCeiling(note: string, maxTokens: number): {
    note: string;
    droppedTokens: number;
};
/**
 * Re-exported from `region.ts` (single source: the NUDGE tests the same number to decide
 * whether every foldable gap is under it). Value: `TYPICAL_HANDOFF_NOTE_TOKENS /
 * MAX_NOTE_WEIGHT_RATIO` — the smallest span that can carry a note this host's models
 * actually write inside the weight cap. The kernel minimum (`minCompressRange`, TOKENS,
 * 1250 by default) sits below this and filters nothing for a handoff span; the real floor is
 * the note's weight (a review pass: a 750-token election, then the weight gate).
 */
export { MIN_CONDENSE_SPAN_TOKENS };
/**
 * Note weight, priced as the note is STORED: the summary frame prefix the checkpoint node
 * carries is part of what stays resident, so the ratio must count it or a note just under 35%
 * raw would exceed 35% once stored (a review pass). `storedTokens` lets a caller that
 * already counted the stored form pass it in instead of counting twice.
 */
export declare function noteWeightRatio(note: string, spanTokens: number, storedTokens?: number): number;
export declare function noteWeightRejection(note: string, spanTokens: number, storedTokens?: number): string;
