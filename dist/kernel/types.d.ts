export type MessageRole = "user" | "assistant" | "system" | "tool";
export type MessageContentType = "text" | "tool-call" | "tool-result" | "reasoning";
export interface CoreMessage {
    id: string;
    role: MessageRole;
    contentType: MessageContentType;
    text?: string;
    toolName?: string;
    toolCallId?: string;
    /** Host-projected token count of the reasoning/thinking payload that rides
     *  along with this message every request but is NOT part of `text` (e.g. Pi's
     *  `{type:"thinking"}` parts, which are resent each turn but invisible in the
     *  visible text projection). Metering-only: never rendered, truncated, or
     *  indexed. The host MUST attach it to exactly one core per original message
     *  (e.g. the first emitted core) — split tool-call cores sharing a base id
     *  must not repeat it or totals are multiplied. */
    thinkingTokens?: number;
    /** Host-declared checkpoint carrier (#335): this message is the host's own
     *  rendered summary of an earlier compression block (e.g. a host-managed
     *  surface that does not use the kernel's prune/rebuild pipeline). The value
     *  is the distilled block's id. Semantics: a plain message-ref range does
     *  NOT supersede that block, so the kernel keeps a carrier of a still-active
     *  block visible (excluded from folding); block-ref boundaries (bN..bM,
     *  T2/T3 distillation) fold it like any message. A carrier of an
     *  inactive/unknown block folds normally. Reserved-prefix ids
     *  (`acp_summary_*`) stay kernel-internal and never need this marker. */
    summaryOfBlockId?: string;
}
export type CompressionTier = 1 | 2 | 3;
export type BlockGeneration = "young" | "old";
export interface CompressionBlock {
    blockId: string;
    runId: string;
    tier: CompressionTier;
    topic?: string;
    summary: string;
    directMessageIds: string[];
    effectiveMessageIds: string[];
    directBlockIds: string[];
    /** Token count of the original messages compressed by this block (for accurate reporting). */
    compressedTokens: number;
    createdAt: number;
    survivedCount: number;
    generation: BlockGeneration;
    active: boolean;
    /** Host-set: the user explicitly decompressed (expanded) this block, so its
     *  deactivated state is intentional and must survive syncBlocks re-activation.
     *  Absent/false for blocks deactivated by other means (orphan GC, tier
     *  distillation, consumed-by-parent) — those keep the legacy resurrection
     *  behavior. */
    expanded?: boolean;
    /** Opaque-consumed block: the rows it covers were folded by ANOTHER compaction
     *  backend on the same session. Registered so `coveredMessageIds` keeps those rows
     *  out of the compressible geometry (a foreign fold is not ours to re-do), but it
     *  never enters `pendingByTier`, the tier recommendation, or T2/T3 distillation —
     *  we cannot rewrite another backend's summary, and recommending its rows would
     *  report reclaimable bytes the surface keeps paying. Ids of such a block live in
     *  their own namespace, never `bN` (a `bN` on a block the kernel never created is a
     *  ref the model can name and `blockById` cannot resolve). */
    opaque?: boolean;
    /** Refold-in-place marker (#398): the block's content was restored into the
     *  live context by an inline decompress, so its folded state is temporary.
     *  compress() updates such a block IN PLACE (same id, replaced summary, flag
     *  cleared) when a request spans its full content and every active ancestor
     *  is likewise restored — instead of rejecting it as "already compressed".
     *  Optional: old persisted states lack the field, which reads as false. */
    restoredInline?: boolean;
    durationMs?: number;
    compressCallId?: string;
    startRef?: string;
    endRef?: string;
}
/** A compression block's current ref span, pre-resolved for display. */
export interface BlockSpan {
    blockId: string;
    tier: CompressionTier;
    startRef: string;
    endRef: string;
}
export interface MessageRefMap {
    byRaw: Record<string, string>;
    byRef: Record<string, string>;
}
export interface NudgeState {
    /** What the provider billed the prompt at the LAST injected nudge; 0 means
     *  no nudge has ever been shown. This is the only pacing record the gate
     *  reads — the movement signal is `tokenCount - this`. */
    lastNudgeShownTokens: number;
    /** Host-carried anchors the kernel round-trips (e.g. the last run id). */
    anchors: Record<string, unknown>;
}
export interface CompressionStats {
    tokensCompressed: number;
    compressionCount: number;
}
/** Emitted when the session's irreducible floor (system prompt + block
 *  summaries + protected zones + small uncompressible tail) exceeds
 *  modelContextLimit: usage stayed at/above truncate.threshold for N
 *  consecutive events while no tier could reclaim the benefit floor AND
 *  emergency truncation saved nothing (#300). Hosts surface this ONCE (UI +
 *  one-time model-side message) instead of repeating the emergency nudge
 *  forever — the kernel keeps emitting it every event while the condition
 *  holds; deduplication is the host's job. */
export interface TerminalEscapeSignal {
    /** Model/host-facing guidance text. */
    message: string;
    usage: number;
    tokenCount: number;
    modelContextLimit: number;
    /** Consecutive events the terminal condition has held. */
    stuckEvents: number;
}
export interface CompressionState {
    blocks: CompressionBlock[];
    messageRefs: MessageRefMap;
    nudge: NudgeState;
    stats: CompressionStats;
    /** Consecutive processTurn events at/above truncate.threshold where no tier
     *  could reclaim the benefit floor AND emergency truncation saved nothing
     *  (#300). Drives the terminalEscape signal; reset by usage dropping below
     *  threshold, viable compression appearing, truncation savings, or a
     *  successful applyCompression. Optional for pre-existing persisted states. */
    terminalStreak?: number;
    /** Padded refs (mNNNNN) of HIDDEN orphan compress call/result messages — the
     *  orphans beyond the keep-last-N window that hide-consumed removed from the
     *  visible view this turn. Written every processTurn by the hide-compress-calls
     *  node so boundary resolution can snap a range endpoint that lands on such a
     *  hidden-but-intact artifact to its adjacent visible message instead of
     *  dead-ending the whole range (#396). A drifted/dangling ref (#387) is NOT in
     *  this set and keeps the clear "cannot be anchored" error. Optional for
     *  pre-feature persisted states. */
    hiddenOrphanRefs?: string[];
    nextBlockId: number;
    nextRunId: number;
}
export interface TierConfig {
    enabled: boolean;
    /** Distill to tier 2 once the count of ACTIVE tier-1 blocks reaches this.
     *  Default 5. Independent of raw-message pending: summaries are ~10:1
     *  condensed, so a token-mass comparison against T1 pending would starve. */
    tier2Trigger: number;
    /** Condense to tier 3 once the count of ACTIVE tier-2 blocks reaches this.
     *  Default 10. */
    tier3Trigger: number;
}
export interface NudgeConfig {
    maxContextLimitPct: number;
    frequency: number;
    iterationThreshold: number;
    force: "soft" | "strong";
    /** Share of the window that counts as "the context moved", in either
     *  direction: the nudge fires when |provider-billed − record| reaches
     *  `modelContextLimit × this`. Default 0.10. Never below
     *  `compress.minCompressRange`, so a window too small to carry a legal fold
     *  cannot turn every step into a nudge. */
    changeFloorPct: number;
    /** A nudge must have something worth folding. Silent while the largest
     *  pending tier stays under this many tokens: the interruption costs the
     *  model a decision plus ~1.5K of injected text, and a fold that reclaims
     *  less than this leaves the session no better off than not asking.
     *
     *  Why TOKENS and not a window percentage (the earlier proposal, rejected):
     *  a fixed fraction means wildly different things across windows — 50% is a
     *  reasonable silence line on a 128K window and abandons two thirds of a 1M
     *  one. A reclaimable-amount threshold is the thing the decision is actually
     *  about, so it reads the same at every window size.
     *
     *  The EMERGENCY band ignores this floor: near the ceiling, silence is the
     *  failure, not the economy. Default 49152 (48K). */
    minFoldableTokens: number;
    /** Emergency override: always nudge when usage ≥ this fraction. Default 0.95
     *  (the DSH engine ships 0.85 on top of it — `DEFAULT_CONFIG` in `src/index.ts` —
     *  so the forced nudge lands before the host's 0.80 line instead of after it). */
    emergencyThresholdPct: number;
}
export interface TruncateConfig {
    threshold: number;
    /** Consecutive processTurn events at/above threshold with no viable
     *  compression and zero truncation savings before terminalEscape fires
     *  (#300). Default 3. Set 0 to disable the signal. */
    terminalEscapeAfter?: number;
}
export interface CompressValidationConfig {
    /** Minimum total TOKENS of original messages in a range to allow
     *  compression — the same caliber every nudge-path threshold uses. 0 = disabled.
     *  Default 1250 (the token equivalent of the historical 5000-char floor for
     *  latin text; it used to be compared against raw character counts, which
     *  made CJK ~4x harder to compress at the same token size). */
    minCompressRange: number;
    /** Maximum summary length (chars). Summary exceeding this is rejected unless summaryMaxChars override is used. 0 = disabled. Default 20000. */
    maxSummaryLength: number;
    /** Minimum summary length (chars). Summary shorter than this is rejected. 0 = disabled. Default 50. */
    minSummaryLength: number;
}
export interface Config {
    tiers: TierConfig;
    nudge: NudgeConfig;
    promotionThreshold: number;
    truncate: TruncateConfig;
    compress: CompressValidationConfig;
    protectedTools: string[];
    isToolProtected?: (toolName: string, toolInputText?: string) => boolean;
    /** Tool-name patterns (glob suffix allowed) protected in their LATEST
     *  instance only: the newest matching tool-call and its paired tool-result
     *  are protected from compression; older instances remain compressible. For
     *  cumulative-snapshot tools (e.g. todo_list) where only the newest result
     *  is the source of truth. */
    protectedLatestTools?: string[];
    /** Tool-name patterns (glob suffix allowed) excluded from the soft-protected
     *  recent zone (preserveRecentMessages / preserveRecentTokens / last user
     *  message). Matching tool calls/results stay compressible even while they
     *  sit in the recent tail, so large spent results (file bodies, command
     *  output) can be reclaimed immediately instead of aging out of the window.
     *  `undefined` = built-in default list (decompress/search_context/recall/read/bash);
     *  an explicit array — including `[]` — replaces the default verbatim
     *  (`[]` excludes nothing: every recent tool result keeps its zone
     *  protection while in the window). */
    neverPreserveRecentTools?: string[];
    /** Tool-name patterns (glob suffix allowed) REMOVED from the effective
     *  never-preserve list — the positive-facing knob: "protect these tools in
     *  the recent zone" without restating the whole built-in list. The common
     *  remedy for the batch-read fold→re-read loop (upstream billion-context
     *  #1198/#1277) is `["read"]`: freshly-read files then age out of the
     *  window normally instead of folding immediately. Effective exclusion =
     *  `(neverPreserveRecentTools ?? built-in) minus preserveRecentTools`;
     *  unset or empty = no subtraction (pure no-op). */
    preserveRecentTools?: string[];
    preserveRecentMessages: number;
    preserveRecentTokens: number;
    modelContextLimit: number;
    /**
     * The provider's TOTAL context window (the raw number the provider bills
     * against), when the host resolves it separately from the sustainable
     * `modelContextLimit`. Nudge pressure, occupancy percentages and the
     * over-limit/emergency bands measure against THIS denominator, so the
     * displayed percentage and the verdict behind it share one caliber — the
     * provider's own. `modelContextLimit` keeps governing whether a request
     * physically fits (emergency truncation, terminal-floor detection).
     * Absent = `modelContextLimit` stands in for both (legacy hosts).
     */
    modelContextRawLimit?: number;
    /**
     * The adapter's per-request output cap, reserved at the end of the window
     * on every request. When set together with `modelContextRawLimit`, the
     * nudge's emergency band becomes an ABSOLUTE provider-caliber line:
     * `tokenCount >= rawLimit - reservation` — the point where the billed
     * prompt plus one full-size completion would exactly fill the window the
     * provider enforces. Absent = the pct emergency threshold stands in.
     */
    outputReservationTokens?: number;
    /**
     * Where the HOST backend's own compaction triggers on this session
     * (`window.limit` after `hostPressureCeiling` replaced it — the same
     * number `compaction-basic` computes in `resolveCompactSpec`). When set,
     * the nudge's emergency line never fires later than a fixed margin below
     * it: the host folding the session is the expensive outcome the emergency
     * band exists to prevent, so an emergency decision line past that point
     * would only ever fire at the same pre-step the host acts on (measured
     * 2026-12-07: pct×raw landed 464 tokens before the host line — less than
     * the nudge's own injection cost). Absent = the pct line stands in (no
     * host backend readable, or the ceiling was not applied).
     */
    hostCompactionCeilingTokens?: number;
}
export interface CompressibleRange {
    startRef: string;
    endRef: string;
    count: number;
    tokens: number;
    toolPct: number;
    textPct: number;
    dangerous?: boolean;
    /** Count of user-role messages inside this range (set by
     *  buildCompressibleRanges / mergeRangesToThreshold). Summaries must capture
     *  every user request, so the count tells the model whether it needs a
     *  per-message listing before compressing. Absent on hand-built ranges. */
    userMsgs?: number;
    /** Messages-array index of this range's first message (buildCompressibleRanges
     *  / mergeBatch). formatRanges orders/merges by POSITION via these, never by
     *  ref number — ref order can be non-monotonic vs array order (subagent
     *  interleaving, mid-array summary nodes), and ref-number merging then yields
     *  endpoints resolveBoundaries collapses to a tiny slice (#887). Absent on
     *  hand-built ranges → formatRanges falls back to ref-number ordering. */
    startIndex?: number;
    /** Messages-array index of this range's last message. */
    endIndex?: number;
}
export interface ProtectedRange {
    startRef: string;
    endRef: string;
    count: number;
    tokens: number;
    tools: string[];
    /** Messages-array index of first message (see CompressibleRange.startIndex). */
    startIndex?: number;
    /** Messages-array index of last message. */
    endIndex?: number;
}
export interface ContextRanges {
    compressible: CompressibleRange[];
    protected: ProtectedRange[];
}
export interface Recommendation {
    contextRanges: ContextRanges;
    recommendedRanges: CompressibleRange[];
    nothingToCompress: boolean;
}
export interface ContextBreakdown {
    system: number;
    tool: number;
    summaries: number;
    code: number;
    text: number;
    total: number;
    /** Signed delta against the size shown at the last nudge (negative = the surface
     *  SHRANK, which a fold caused and the model must see just like growth). */
    change: number;
}
export interface NudgeDecision {
    shouldInject: boolean;
    reason: string;
    compressibleRanges: CompressibleRange[];
    protectedRanges?: ProtectedRange[];
    /** Active blocks with their current ref spans (creation order), pre-resolved
     *  by decideNudge so renderers need no raw state. The nudge lists what to
     *  compress; this ledger tells where existing blocks already stand, so a
     *  remembered block boundary can be cross-checked without an acp_status
     *  round-trip (#251). */
    activeBlockSpans?: BlockSpan[];
    /** When `tier` is set, the active lower-tier blocks that should be distilled
     *  into a single higher-tier block. Empty when no tier nudge. */
    tierTargetBlocks?: CompressionBlock[];
    contextUsage: number;
    tier: CompressionTier | null;
    breakdown: NudgeBreakdown;
    contextBreakdown?: ContextBreakdown;
}
/** Numeric debug/reason fields exposed alongside a nudge decision. Keeping
 *  these typed (rather than a bare Record<string, number>) means adapters
 *  that read e.g. emergencyOverride get a compile-time signal if a key is
 *  renamed or removed. */
export interface NudgeBreakdown {
    usage: number;
    /** Signed size delta since the last nudge (the gate fires on |change|). */
    change: number;
    /** The record `change` is measured against (0 = no nudge shown yet). */
    changeReference: number;
    /** Tokens of movement that make the next nudge worth showing. */
    changeFloor: number;
    /** At or above `maxContextLimitPct` — a label on the reason, not a gate. */
    overLimit: number;
    /** Inside the emergency band: every step gets a nudge, movement or not. */
    emergencyOverride: number;
    pendingT1: number;
    pendingT2: number;
    pendingT3: number;
    /** Max pending across all tiers; the terminal-floor check (#300) treats a
     *  streak of turns where this is 0 AND truncation saves nothing as a
     *  session that no kernel action can bring back under the line. */
    maxPending: number;
    [key: string]: number;
}
export interface ApplyCompressionResult {
    state: CompressionState;
    result: {
        blocksCreated: number;
        tokensCompressed: number;
        errors: string[];
        /** Non-fatal notices (e.g. protected messages excluded from a range).
         *  The compression still succeeded; the host should surface these to the
         *  model so it understands what was skipped. */
        warnings: string[];
        /** Kernel-side rewrites of the model's input (e.g. reversed refs
         *  normalized to ascending order), for hosts to render into the tool
         *  result so the model knows its input was changed (#310). Omitted when
         *  empty. */
        notes?: string[];
    };
}
export interface ProcessTurnResult {
    messages: CoreMessage[];
    state: CompressionState;
    nudge?: NudgeDecision;
    /** Terminal floor detected (#300): compression and truncation are both
     *  exhausted while usage stays at/above truncate.threshold. Emitted every
     *  event while the condition holds; hosts surface it once. */
    terminalEscape?: TerminalEscapeSignal;
    /** Set when emergency truncation ran at/above its threshold but reclaimed
     *  nothing — hosts should warn-log this (it was silent before, #300). */
    truncationSkipped?: string;
}
export interface StatusReport {
    contextUsage: number;
    tokenCount: number;
    modelContextLimit: number;
    activeBlocks: number;
    totalBlocks: number;
    tokensCompressed: number;
    breakdown: Record<string, number>;
}
