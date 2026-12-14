import { assignRefs, highestUsedIndex, indexToRef } from "./refs.ts";
import { prune, isSummaryMessageId } from "./prune.ts";
import { syncBlocks } from "./sync.ts";
import { advanceSurvival, activeBlocks, blockById } from "./state.ts";
import { allocateBlockId, allocateRunId, createInitialState } from "./state.ts";
import { countMessageTokens, defaultCountTokens } from "./tokenize.ts";
import { validateConfig } from "./config.ts";
import {
  BoundaryNotFoundError,
  resolveBoundaries,
  blockVisibleInRange,
  parseBoundary,
} from "./boundaries.ts";
import type { ResolvedRange } from "./boundaries.ts";
import { activeAncestorIds } from "./decompress.ts";
import { truncateLargeToolOutputs } from "./truncate-tools.ts";
import { hideConsumedCompressCalls } from "./hide-consumed.ts";
import { activeBlockSpans, resolveBlockSpan } from "./block-map.ts";
import {
  ALWAYS_PROTECTED_TOOLS,
  collectLatestProtected,
  hasMediaPayload,
  isMessageLatestProtected,
  isMessageProtected,
} from "./protected.ts";
import { isToolMessage } from "./message-kind.ts";
import { adjustBoundariesForToolPairs } from "./tool-pairs.ts";
import { adjustBoundariesForReasoningPairs } from "./reasoning-pairs.ts";
import { computeIntegrityWithdrawals } from "./turn-integrity.ts";
import {
  computeProtectedRefs,
  buildCompressibleRanges,
  mergeRangesToThreshold,
} from "./recommend.ts";
import {
  runPipeline,
  type PipelineContext,
  type PipelineNode,
  type NodeIO,
  type NodeEffects,
} from "./pipeline.ts";
import type {
  ApplyCompressionResult,
  CompressionBlock,
  CompressionState,
  CompressionTier,
  Config,
  ContextBreakdown,
  CoreMessage,
  NudgeDecision,
  NudgeState,
  ProcessTurnResult,
  Recommendation,
  StatusReport,
} from "./types.ts";

/**
 * Fixed lead the emergency band keeps below the host's own compaction trigger
 * line (when the engine could read one). Sized to cover the nudge's own
 * injection cost (~1.5K, measured on the six-row range table) — the
 * "one step of prompt growth" part is UNMEASURED: a large tool result can
 * move the prompt more than this in one step, and the emergency would then
 * fire at the same pre-step the host acts on anyway. Deliberately small —
 * the emergency band stays a capacity warning, not a policy line; widen it
 * only with a measurement of real per-step growth.
 */
const NUDGE_EMERGENCY_HOST_MARGIN_TOKENS = 4096;

export interface Ports {
  countTokens?: (text: string) => number;
}

export interface CompressionCore {
  processTurn(input: ProcessTurnInput): ProcessTurnResult;
  applyCompression(input: ApplyCompressionInput): ApplyCompressionResult;
  defaultNodes(): PipelineNode[];
  decompress(
    blockId: string,
    state: CompressionState,
  ): CompressionBlock | undefined;
  search(query: string, state: CompressionState): CompressionBlock[];
  status(
    state: CompressionState,
    tokenCount: number,
    config: Config,
  ): StatusReport;
}

export interface ProcessTurnInput {
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  tokenCount: number;
}

export interface ApplyCompressionInput {
  ranges: {
    startRef: string;
    endRef: string;
    summary: string;
    topic?: string;
    compressCallId?: string;
    summaryMaxChars?: number;
  }[];
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  protectedMessageIds?: Set<string>;
  /** Host tokenizer for the summary-length check (falls back to the default heuristic). */
  countTokens?: (text: string) => number;
}

/**
 * Per-range classification from a single resolveBoundaries pass. "ok" ranges
 * go on to applySingleRange (which re-resolves internally for tool-pair
 * adjustment); "consumed" means the refs existed but their messages were
 * hidden by an existing block; "unknown" means a ref never existed in this
 * session; "invalid" means a ref failed to parse (e.g. "foo").
 */
type RangeResolution =
  | { status: "ok"; resolved: ResolvedRange }
  | { status: "consumed"; error: BoundaryNotFoundError }
  | { status: "unknown"; error: BoundaryNotFoundError }
  | { status: "invalid"; error: Error };

function rangeError(
  spec: { startRef: string; endRef: string },
  message: string,
): string {
  return `range ${spec.startRef}..${spec.endRef}: ${message}`;
}

function numericBlockId(id: string): number {
  const parsed = /^b(\d+)$/.exec(id);
  return parsed ? Number(parsed[1]) : 0;
}

function refGateDiagnostics(
  state: CompressionState,
  requestedRanges: number,
  unknownCount: number,
): string {
  const highest = highestUsedIndex(state.messageRefs);
  const highestRef = highest > 0 ? indexToRef(highest) : "none";
  return `[diagnostics: session highest ref=${highestRef}, unknown ranges in request=${unknownCount}/${requestedRanges}, session history=${state.stats.compressionCount} compression(s), ${state.blocks.length} block(s)]`;
}

function danglingMessageRefs(
  state: CompressionState,
  messages: CoreMessage[],
  spec: { startRef: string; endRef: string },
): string[] {
  const visible = new Set(messages.map((m) => m.id));
  const dangling: string[] = [];
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed || parsed.kind !== "message") continue;
    const rawId =
      state.messageRefs.byRef[parsed.raw] ??
      state.messageRefs.byRef[indexToRef(parsed.numericId)];
    if (!rawId || visible.has(rawId)) continue;
    const covered = state.blocks.some(
      (block) => block.active && block.effectiveMessageIds.includes(rawId),
    );
    if (!covered) dangling.push(parsed.raw);
  }
  return dangling;
}

// Active block(s) whose coverage includes any boundary ref of the spec.
// Unlike danglingMessageRefs (which only tests message refs), block-ref
// boundaries are expanded through their effectiveMessageIds so a stale bN
// ref resolves to the higher-tier block that now owns its content.
function coveringBlockIds(
  state: CompressionState,
  spec: { startRef: string; endRef: string },
): string[] {
  const found = new Set<string>();
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed) continue;
    let rawIds: string[] = [];
    if (parsed.kind === "message") {
      const rawId =
        state.messageRefs.byRef[parsed.raw] ??
        state.messageRefs.byRef[indexToRef(parsed.numericId)];
      if (rawId) rawIds = [rawId];
    } else {
      rawIds =
        blockById(state, `b${parsed.numericId}`)?.effectiveMessageIds ?? [];
    }
    if (rawIds.length === 0) continue;
    for (const candidate of activeBlocks(state)) {
      if (rawIds.some((id) => candidate.effectiveMessageIds.includes(id))) {
        found.add(candidate.blockId);
      }
    }
  }
  return [...found].sort((x, y) => numericBlockId(x) - numericBlockId(y));
}

// Block-ID-boundary advice is only actionable when tier distillation is ready;
// emitting it otherwise sends the model to retry bN..bM ranges that cannot
// fire yet (the misleading hint behind ranxianglei/billion-context-pi#470).
function tierActionHint(config: Config, state: CompressionState): string {
  if (!config.tiers.enabled) return "";
  const t2 = activeBlocks(state).filter((b) => b.tier === 2);
  if (t2.length >= config.tiers.tier3Trigger) {
    return ` Tier condensation is actionable now: compress({ content: [{ startSeq: "${t2[0]!.blockId}", endSeq: "${t2[t2.length - 1]!.blockId}", summary: "...", topic: "..." }] }) merges those tier-2 blocks into one tier-3 block.`;
  }
  const t1 = activeBlocks(state).filter((b) => b.tier === 1);
  if (t1.length >= config.tiers.tier2Trigger) {
    return ` Tier distillation is actionable now: compress({ content: [{ startSeq: "${t1[0]!.blockId}", endSeq: "${t1[t1.length - 1]!.blockId}", summary: "...", topic: "..." }] }) merges those tier-1 blocks into one tier-2 block.`;
  }
  return "";
}

type RefoldDecision =
  | { kind: "refold"; blocks: CompressionBlock[] }
  | { kind: "blocked"; reasons: string[] };

/** Ref-number span [lo, hi] of a spec boundary: m-refs contribute their
 * number, block refs expand through resolveBlockSpan. */
function requestedRefoldSpan(
  state: CompressionState,
  spec: { startRef: string; endRef: string },
): { lo: number; hi: number } | null {
  const nums: number[] = [];
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed) return null;
    if (parsed.kind === "message") {
      nums.push(parsed.numericId);
      continue;
    }
    const block = blockById(state, `b${parsed.numericId}`);
    if (!block) return null;
    const span = resolveBlockSpan(block, state.messageRefs.byRaw);
    if (!span) return null;
    const lo = parseBoundary(span.startRef);
    const hi = parseBoundary(span.endRef);
    if (!lo || !hi) return null;
    nums.push(lo.numericId, hi.numericId);
  }
  return { lo: Math.min(...nums), hi: Math.max(...nums) };
}

/** #398 refold-in-place gate for a consumed range: every active block inside
 * the requested span must be restored-inline (with a fully restored ancestor
 * chain) and at least one must be — then it updates those in place instead of
 * rejecting as "already compressed". Otherwise the blocking blocks are listed
 * by id ("blocked by bN (not restored)" / "partially covered bN"). */
function evaluateRefold(
  state: CompressionState,
  spec: { startRef: string; endRef: string },
): RefoldDecision {
  const span = requestedRefoldSpan(state, spec);
  if (!span) return { kind: "blocked", reasons: [] };
  const reasons: string[] = [];
  const blocks: CompressionBlock[] = [];
  for (const block of state.blocks) {
    if (!block.active) continue;
    const resolved = resolveBlockSpan(block, state.messageRefs.byRaw);
    if (!resolved) {
      reasons.push(`partially covered ${block.blockId}`);
      continue;
    }
    const ownLo = parseBoundary(resolved.startRef)?.numericId;
    const ownHi = parseBoundary(resolved.endRef)?.numericId;
    if (ownLo === undefined || ownHi === undefined) continue;
    if (ownHi < span.lo || ownLo > span.hi) continue;
    if (!block.restoredInline) {
      reasons.push(`blocked by ${block.blockId} (not restored)`);
      continue;
    }
    // Overlapping but not fully contained in the request: part of the block
    // would keep the stale summary while the range gets a new one.
    if (ownLo < span.lo || ownHi > span.hi) {
      reasons.push(`partially covered ${block.blockId}`);
      continue;
    }
    const blockers = activeAncestorIds(state, block.blockId).filter(
      (ancestorId) => !blockById(state, ancestorId)?.restoredInline,
    );
    if (blockers.length > 0) {
      for (const id of blockers)
        reasons.push(`blocked by ${id} (not restored)`);
      continue;
    }
    blocks.push(block);
  }
  const uniqueReasons = [...new Set(reasons)];
  if (uniqueReasons.length > 0)
    return { kind: "blocked", reasons: uniqueReasons };
  if (blocks.length > 0) return { kind: "refold", blocks };
  return { kind: "blocked", reasons: [] };
}

/** In-place refold (#398): same block id/coverage/tier, new summary (+topic),
 * fresh runId, restoredInline flag cleared. Summary passes the same length
 * checks as a fresh compression. */
function applyRefolds(input: {
  spec: ApplyCompressionInput["ranges"][number];
  state: CompressionState;
  runId: string;
  config: Config;
  blockIds: string[];
  countTokens?: (text: string) => number;
}): void {
  // Carry the host tokenizer so the refold path measures the summary the SAME way
  // the create path does (`SingleRangeInput.countTokens`): one text must not pass
  // one entry point and fail the other (audit 2026-12-15).
  validateSummaryLength(input.spec, input.config.compress, input.countTokens);
  const targets = new Set(input.blockIds);
  input.state.blocks = input.state.blocks.map((block) =>
    targets.has(block.blockId)
      ? {
          ...block,
          summary: input.spec.summary,
          topic: input.spec.topic ?? block.topic,
          runId: input.runId,
          restoredInline: false,
        }
      : block,
  );
}

export function createCore(ports: Ports = {}): CompressionCore {
  const countTokens = ports.countTokens ?? defaultCountTokens;

  function applyCompression(
    input: ApplyCompressionInput,
  ): ApplyCompressionResult {
    const state: CompressionState = cloneState(input.state);
    const runId = allocateRunId(state);
    let blocksCreated = 0;
    let tokensCompressed = 0;
    const errors: string[] = [];
    const warnings: string[] = [];
    const notes: string[] = [];

    // Default to the soft-protected zone (recent-N + last user message) when the
    // caller doesn't pass an explicit set. This makes applyCompression safe by
    // default; applySingleRange enforces it as a hard backstop.
    const protectedMessageIds =
      input.protectedMessageIds ??
      computeProtectedRefs(
        input.messages,
        input.state,
        input.config,
        countTokens,
      );

    const preExistingCoverage = collectCoverage(state);

    // Classify every requested range ONCE. The result feeds overlap
    // skipSpecs, the minCompressRange pre-check, and the per-range loop —
    // previously each re-resolved and silently swallowed failures, so
    // consumed/unknown ranges produced misleading "too small" errors.
    const classifications = new Map<
      (typeof input.ranges)[number],
      RangeResolution
    >();
    const classificationErrors: string[] = [];
    const consumedRanges: typeof input.ranges = [];
    for (const spec of input.ranges) {
      try {
        const resolved = resolveBoundaries({
          startRef: spec.startRef,
          endRef: spec.endRef,
          messages: input.messages,
          state,
        });
        classifications.set(spec, { status: "ok", resolved });
      } catch (error) {
        if (error instanceof BoundaryNotFoundError) {
          classifications.set(
            spec,
            error.kind === "unknown"
              ? { status: "unknown", error }
              : { status: "consumed", error },
          );
          if (error.kind === "consumed") {
            consumedRanges.push(spec);
          } else {
            classificationErrors.push(rangeError(spec, error.message));
          }
        } else {
          classifications.set(spec, {
            status: "invalid",
            error: error instanceof Error ? error : new Error(String(error)),
          });
          classificationErrors.push(
            rangeError(
              spec,
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
      }
    }

    let resolvableCount = 0;
    let unknownCount = 0;
    for (const resolution of classifications.values()) {
      if (resolution.status === "ok") resolvableCount++;
      else if (resolution.status === "unknown") unknownCount++;
    }

    // Refold-in-place (#398/#400): classify ranges against the restored-inline
    // rule BEFORE the size gate so a pure refold never trips minCompressRange
    // (it re-summarizes an already-folded block, no fresh messages involved).
    // #400: full-log hosts (Pi) keep inline-restored originals in the view, so
    // the same request RESOLVES (status ok, every id already covered) instead
    // of classifying as consumed — a resolving range whose whole span is
    // covered is a refold candidate too, otherwise the gate rejects the batch
    // before the per-range loop can reach the refold path.
    const refoldDecisions = new Map<
      (typeof input.ranges)[number],
      RefoldDecision
    >();
    const isRefoldCandidate = (resolution: RangeResolution): boolean =>
      resolution.status === "consumed" ||
      (resolution.status === "ok" &&
        resolution.resolved.boundaryKind !== "block" &&
        resolution.resolved.messageIds.every((id) =>
          preExistingCoverage.has(id),
        ));
    for (const [spec, resolution] of classifications) {
      if (isRefoldCandidate(resolution)) {
        refoldDecisions.set(spec, evaluateRefold(state, spec));
      }
    }
    const allRefold =
      input.ranges.length > 0 &&
      unknownCount === 0 &&
      [...classifications.entries()].every(
        ([spec, resolution]) =>
          isRefoldCandidate(resolution) &&
          refoldDecisions.get(spec)?.kind === "refold",
      );

    // Overlap detection uses resolved boundary indices, not messageIds: a
    // summary-only range (block refs over a pruned view) has empty
    // messageIds after synthetic-id filtering but still occupies its
    // [startIndex, endIndex] span.
    const rangeSpans: {
      spec: (typeof input.ranges)[number];
      start: number;
      end: number;
    }[] = [];
    for (const [spec, resolution] of classifications) {
      if (resolution.status !== "ok") continue;
      rangeSpans.push({
        spec,
        start: resolution.resolved.startIndex,
        end: resolution.resolved.endIndex,
      });
    }
    const sortedRanges = [...rangeSpans].sort((a, b) => a.start - b.start);
    // Overlapping ranges warn+skip (earliest wins) rather than aborting the
    // whole batch — see ISSUE-42 / dog/billion-context-pi#21.
    const skipSpecs = new Set<(typeof input.ranges)[number]>();
    let acceptedMaxIndex = -1;
    for (const entry of sortedRanges) {
      if (entry.start <= acceptedMaxIndex) {
        skipSpecs.add(entry.spec);
        warnings.push(
          `Skipped range (${entry.spec.startRef}..${entry.spec.endRef}) — overlaps an earlier range in the batch; the earlier range takes precedence. Keep ranges disjoint.`,
        );
        continue;
      }
      if (entry.end > acceptedMaxIndex) acceptedMaxIndex = entry.end;
    }

    if (input.config.compress.minCompressRange > 0 && input.ranges.length > 0) {
      // Token caliber, matching `mergeRangesToThreshold` and every other
      // threshold on the nudge path (acp-kernel#511: this used to sum
      // `msg.text.length`, i.e. characters, so a CJK batch at the same token
      // size was ~4x further from the floor and the whole batch was refused).
      let totalRangeTokens = 0;
      let hasBlockBoundaryRange = false;
      let countedRanges = 0;
      for (const [spec, resolution] of classifications) {
        if (resolution.status !== "ok" || skipSpecs.has(spec)) continue;
        if (resolution.resolved.boundaryKind === "block") {
          hasBlockBoundaryRange = true;
          continue;
        }
        countedRanges++;
        for (const id of resolution.resolved.messageIds) {
          const msg = input.messages.find((m) => m.id === id);
          totalRangeTokens += msg ? countMessageTokens(msg, countTokens) : 0;
        }
      }
      if (
        !allRefold &&
        !hasBlockBoundaryRange &&
        totalRangeTokens < input.config.compress.minCompressRange
      ) {
        const diagnostics = refGateDiagnostics(
          state,
          input.ranges.length,
          unknownCount,
        );
        const firstConsumed = consumedRanges[0];
        const covering = firstConsumed
          ? coveringBlockIds(state, firstConsumed)
          : [];
        const coverDetail =
          covering.length > 0
            ? `its content is already summarized in active block(s) ${covering.join(", ")}${covering.length === 1 ? ` — use recall({ blockId: "${covering[0]}" }) to search inside it or read it back if you need details` : ""}`
            : `its refs no longer point to directly compressible content (stale block ref(s) distilled or consumed by higher-tier blocks)`;
        // All consumed ranges contribute blockers (deduped), not just the first:
        // a later blocked range must still be named when the batch is rejected.
        const refoldReasons = [
          ...new Set(
            consumedRanges.flatMap((spec) => {
              const decision = refoldDecisions.get(spec);
              return decision?.kind === "blocked" ? decision.reasons : [];
            }),
          ),
        ];
        const refoldSuffix = (reasons: string[]) =>
          reasons.length > 0
            ? ` Refold blocked: ${reasons.join("; ")}. The originals behind those blocks stay readable through the recall tool — this surface cannot re-fold an already-shadowed range`
            : "";
        const refoldDetail = refoldSuffix(refoldReasons);
        // #402: under full-log hosts a covered span RESOLVES (status ok)
        // instead of classifying as consumed, so its blockers never reach
        // refoldReasons above — without them the bare "too small" hint below
        // hides the real fix (restore the covering block inline).
        const okBlockedReasons = [
          ...new Set(
            [...classifications.entries()].flatMap(([spec, resolution]) => {
              if (skipSpecs.has(spec) || resolution.status !== "ok") return [];
              const decision = refoldDecisions.get(spec);
              return decision?.kind === "blocked" ? decision.reasons : [];
            }),
          ),
        ];
        const danglingRefs = consumedRanges.flatMap((spec) =>
          danglingMessageRefs(state, input.messages, spec),
        );
        let gateMessage =
          resolvableCount === 0 &&
          consumedRanges.length === 0 &&
          unknownCount > 0
            ? `None of the ${input.ranges.length} requested range(s) resolved — every ref is unknown to this session. Refs are per-session snapshots, assigned once when a message is first rendered; no compress reassigns them, so unknown refs cannot come from an earlier compress in this session. They come from a different generation: a previous session instance (switching model or upstream mid-conversation starts a fresh session whose refs restart at m00001), the generation before a native-compaction rebase (which also resets refs to m00001), or a typo. ${diagnostics} Run acp_status, then call the compress tool again using only the refs it reports.`
            : consumedRanges.length > 0
              ? danglingRefs.length > 0
                ? `Requested range(s) cannot be anchored (e.g. ${firstConsumed!.startRef}..${firstConsumed!.endRef}) — the refs exist in this session's ref map, but the messages they point to are no longer in the visible context and no active block covers them: the message content changed (or the message was filtered out of the view) and now carries a new ref, leaving your old refs dangling. ${diagnostics} Run acp_status, then call the compress tool again using only the refs it reports.`
                : `Requested range(s) already compressed (e.g. ${firstConsumed!.startRef}..${firstConsumed!.endRef}) — ${coverDetail}${refoldDetail}. Nothing new to compress in that window. ${diagnostics} Continue the task, or run acp_status and target one of the CURRENT compressible ranges it reports.${tierActionHint(input.config, state)}`
              : countedRanges > 0
                ? `Total compressible content too small (${totalRangeTokens} tokens across ${countedRanges} range(s), min ${input.config.compress.minCompressRange} tokens). Combine more messages into your range(s) to meet the threshold.${refoldSuffix(okBlockedReasons)}`
                : null;
        if (gateMessage === null) {
          // No range was counted (every spec failed classification, e.g.
          // unparseable refs). The per-range errors name the real cause; a
          // "too small" verdict here would mislead the model into combining
          // more messages instead of fixing its refs (#310).
          return {
            state: input.state,
            result: {
              blocksCreated: 0,
              tokensCompressed: 0,
              errors: [...classificationErrors],
              warnings: [],
            },
          };
        }
        const reversalNotes: string[] = [];
        for (const [spec, resolution] of classifications) {
          if (resolution.status === "ok" && !skipSpecs.has(spec)) {
            const note = resolution.resolved.reversedNote;
            if (note) reversalNotes.push(note);
          }
        }
        if (reversalNotes.length > 0) {
          gateMessage += ` ${reversalNotes.join(" ")}`;
        }

        return {
          state: input.state,
          result: {
            blocksCreated: 0,
            tokensCompressed: 0,
            errors: [gateMessage, ...classificationErrors],
            warnings: [],
          },
        };
      }
    }

    for (const spec of input.ranges) {
      if (skipSpecs.has(spec)) continue;
      const resolution = classifications.get(spec);
      if (resolution === undefined) continue;
      if (resolution.status === "consumed") {
        const decision = refoldDecisions.get(spec);
        if (decision?.kind === "refold") {
          try {
            applyRefolds({
              spec,
              state,
              runId,
              config: input.config,
              blockIds: decision.blocks.map((block) => block.blockId),
              countTokens: input.countTokens,
            });
            blocksCreated += decision.blocks.length;
          } catch (error) {
            errors.push(
              rangeError(
                spec,
                error instanceof Error ? error.message : String(error),
              ),
            );
          }
          continue;
        }
        const reasons = decision?.kind === "blocked" ? decision.reasons : [];
        warnings.push(
          `Skipped range (${spec.startRef}..${spec.endRef}) — already compressed${reasons.length > 0 ? `: ${reasons.join("; ")}` : " (messages consumed by existing block(s))"}; nothing to compress.`,
        );
        continue;
      }
      if (resolution.status === "unknown" || resolution.status === "invalid") {
        errors.push(rangeError(spec, resolution.error.message));
        continue;
      }
      warnings.push(...resolution.resolved.snappedBoundaries);
      const note = resolution.resolved.reversedNote;
      if (note) notes.push(note);
      try {
        const outcome = applySingleRange({
          spec,
          messages: input.messages,
          state,
          runId,
          config: input.config,
          protectedMessageIds,
          countTokens,
          preExistingCoverage,
        });
        blocksCreated += outcome.refolded ? outcome.refolded.length : 1;
        tokensCompressed += outcome.tokens;
        warnings.push(...outcome.warnings);
      } catch (error) {
        errors.push(
          rangeError(
            spec,
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    }

    state.stats.compressionCount += blocksCreated;
    state.stats.tokensCompressed += tokensCompressed;

    if (blocksCreated > 0) {
      // A successful compression is by definition viable progress — restart
      // the terminal-floor streak so the escape signal can only fire again
      // after N fresh stuck events (#300).
      state.terminalStreak = 0;
    }

    return {
      state,
      result: {
        blocksCreated,
        tokensCompressed,
        errors,
        warnings,
        ...(notes.length > 0 ? { notes } : {}),
      },
    };
  }

  function processTurn(input: ProcessTurnInput): ProcessTurnResult {
    const configErrors = validateConfig(input.config);
    if (configErrors.length > 0) {
      console.warn(
        `[acp] Config validation warnings: ${configErrors.join("; ")}. Thresholds may not fire correctly.`,
      );
    }
    const ctx: PipelineContext = {
      config: input.config,
      tokenCount: input.tokenCount,
      countTokens,
    };
    const initial: NodeIO = {
      messages: input.messages,
      state: input.state,
      effects: {},
    };
    // Refs are ALWAYS assigned (the assign-refs node runs unconditionally);
    // no node injects an <acp> tag into message text.
    const nodes = defaultNodes();
    const result = runPipeline(nodes, initial, ctx);
    const state = result.state;
    return {
      messages: result.messages,
      state,
      nudge: result.effects.nudge,
      terminalEscape: result.effects.terminalEscape,
      truncationSkipped: result.effects.truncationSkipped,
    };
  }

  function decompress(blockId: string, state: CompressionState) {
    return blockById(state, blockId);
  }

  function search(query: string, state: CompressionState): CompressionBlock[] {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);
    if (terms.length === 0) return [];
    const scored = activeBlocks(state)
      .map((block) => ({ block, score: scoreRelevance(block, terms) }))
      .filter((entry) => entry.score > 0.1)
      .sort((left, right) => right.score - left.score);
    return scored.map((entry) => entry.block);
  }

  function status(
    state: CompressionState,
    tokenCount: number,
    config: Config,
  ): StatusReport {
    const active = activeBlocks(state);
    const usage =
      config.modelContextLimit > 0 ? tokenCount / config.modelContextLimit : 0;
    return {
      contextUsage: usage,
      tokenCount,
      modelContextLimit: config.modelContextLimit,
      activeBlocks: active.length,
      totalBlocks: state.blocks.length,
      tokensCompressed: state.stats.tokensCompressed,
      breakdown: {
        active: active.length,
        total: state.blocks.length,
      },
    };
  }

  /** The pipeline node list. Each node owns ONE concern (see the section
   *  below); nothing renders <acp> tags. */
  function defaultNodes(): PipelineNode[] {
    return [
      assignRefsNode,
      syncBlocksNode,
      pruneNode,
      hideCompressCallsNode,
      recommendNode,
      nudgeNode,
      emergencyTruncateNode,
    ];
  }

  return {
    processTurn,
    applyCompression,
    defaultNodes,
    decompress,
    search,
    status,
  };
}

// --- Pipeline nodes -------------------------------------------------------
// Each node owns ONE concern. The ref map has a SINGLE writer (assignRefsNode);
// nothing injects an <acp> tag into message text, so there is no second source
// of truth and the old stripHallucinations band-aid is gone. Truncation is the
// LAST token-reducing safety valve.

const assignRefsNode: PipelineNode = {
  name: "assign-refs",
  run(io, ctx) {
    const hasProtection =
      ctx.config.protectedTools.length > 0 ||
      !!ctx.config.isToolProtected ||
      (ctx.config.protectedLatestTools?.length ?? 0) > 0;
    const latest = hasProtection
      ? collectLatestProtected(io.messages, ctx.config)
      : undefined;
    // Media payloads (image/file sidecars) ride outside msg.text; folding one
    // destroys it permanently (#1188), so media messages always get a BLOCKED
    // ref — never advertised, never folded — regardless of tool-protection config.
    const protectedFn = (m: CoreMessage) =>
      hasMediaPayload(m) ||
      (hasProtection
        ? isMessageProtected(m, ctx.config) ||
          (latest ? isMessageLatestProtected(m, latest) : false)
        : false);
    const refResult = assignRefs(io.messages, {
      existing: io.state.messageRefs,
      nextIndex: highestUsedIndex(io.state.messageRefs) + 1,
      isProtected: protectedFn,
    });
    return { ...io, state: { ...io.state, messageRefs: refResult.map } };
  },
};

const syncBlocksNode: PipelineNode = {
  name: "sync-blocks",
  run(io, ctx) {
    const synced = syncBlocks(io.messages, io.state);
    advanceSurvival(synced.state, ctx.config.promotionThreshold);
    return { ...io, state: synced.state };
  },
};

const pruneNode: PipelineNode = {
  name: "prune",
  run(io) {
    return { ...io, messages: prune(io.messages, io.state) };
  },
};

const hideCompressCallsNode: PipelineNode = {
  name: "hide-compress-calls",
  run(io) {
    const hidden = hideConsumedCompressCalls(io.state, io.messages);
    return {
      ...io,
      messages: hidden.messages,
      state: { ...io.state, hiddenOrphanRefs: hidden.hiddenOrphanRefs },
    };
  },
};

const recommendNode: PipelineNode = {
  name: "recommend",
  run(io, ctx) {
    const protectedRefs = computeProtectedRefs(
      io.messages,
      io.state,
      ctx.config,
      ctx.countTokens,
    );
    const contextRanges = buildCompressibleRanges(
      io.messages,
      io.state,
      ctx.config,
      protectedRefs,
      ctx.countTokens,
    );
    const nothingToCompress = contextRanges.compressible.length === 0;
    const recommendation: Recommendation = {
      contextRanges,
      recommendedRanges: mergeRangesToThreshold(
        contextRanges.compressible,
        ctx.config.compress.minCompressRange,
      ),
      nothingToCompress,
    };
    return { ...io, effects: { ...io.effects, recommendation } };
  },
};

const nudgeNode: PipelineNode = {
  name: "nudge-inject",
  run(io, ctx) {
    // Decide against the RAW stamps: the gate measures |current − shown|, and a
    // pre-decision clamp would erase exactly the signal the gate exists to see. A
    // foreign fold that drops 100K is a change the model must be told about; the
    // injection below then re-stamps at the new size, so the next gate reads Δ from
    // there rather than from a watermark the surface can no longer reach.
    const state: CompressionState = io.state
    const nudge = decideNudge({
      tokenCount: ctx.tokenCount,
      config: ctx.config,
      state,
      messages: io.messages,
      recommendation: io.effects.recommendation,
      countTokens: ctx.countTokens,
    });

    // The pacing record is written ONLY when a nudge actually reaches the model.
    // A fold moves the billed number and therefore fires the same gate as growth —
    // that is the whole point of keeping one record. Resetting it on a fold (what the
    // old two-baseline machinery did, in both directions) either re-fires the nudge
    // immediately after a successful fold or hides the fold, depending on which way
    // the clamp went.
    const stamped: NudgeState = nudge.shouldInject
      ? { ...state.nudge, lastNudgeShownTokens: ctx.tokenCount }
      : state.nudge;

    return {
      ...io,
      state: { ...io.state, nudge: stamped },
      effects: { ...io.effects, nudge },
    };
  },
};

const emergencyTruncateNode: PipelineNode = {
  name: "emergency-truncate",
  run(io, ctx) {
    const usage =
      ctx.config.modelContextLimit > 0
        ? ctx.tokenCount / ctx.config.modelContextLimit
        : 0;
    const prevStreak = io.state.terminalStreak ?? 0;
    if (usage < ctx.config.truncate.threshold) {
      return prevStreak > 0
        ? { ...io, state: { ...io.state, terminalStreak: 0 } }
        : io;
    }
    const trunc = truncateLargeToolOutputs(
      io.messages,
      ctx.tokenCount,
      ctx.config,
      ctx.countTokens,
      {
        protectRecentMessages: ctx.config.preserveRecentMessages,
        includeTextMessages: true,
      },
    );

    // Terminal-floor detection (#300): usage at/above the last-resort
    // threshold while NO tier can reclaim the benefit floor AND truncation
    // saved nothing means the irreducible floor exceeds the limit — no
    // kernel-side action can bring this session back under it. Track a
    // streak so one noisy turn doesn't declare terminality; N consecutive
    // stuck events emit the escape signal for the host to surface once.
    const nudge = io.effects.nudge;
    const maxPending = nudge?.breakdown.maxPending ?? 0;
    const noViableCompression = nudge !== undefined && maxPending <= 0;
    const stuck = noViableCompression && trunc.savedTokens <= 0;
    const streak = stuck ? prevStreak + 1 : 0;
    const escapeAfter = ctx.config.truncate.terminalEscapeAfter ?? 3;
    const triggered = stuck && escapeAfter > 0 && streak >= escapeAfter;

    const effects: NodeEffects = {
      ...io.effects,
      truncatedCount: trunc.truncatedCount,
    };
    if (trunc.savedTokens <= 0) {
      effects.truncationSkipped =
        trunc.candidatesFound === 0
          ? `emergency-truncate ran at ${Math.round(usage * 100)}% usage but found no truncatable content (no oversized tool-result or text message outside the last ${ctx.config.preserveRecentMessages} messages)`
          : `emergency-truncate found ${trunc.candidatesFound} candidate(s) at ${Math.round(usage * 100)}% usage but none were large enough to save tokens`;
    }
    if (triggered) {
      effects.terminalEscape = {
        message: `Usage at ${Math.round(usage * 100)}% (${ctx.tokenCount}/${ctx.config.modelContextLimit} tokens) persists with nothing compressible above the benefit floor and no truncatable content: compression cannot reduce this context below the limit. Start a new session or use native compaction.`,
        usage,
        tokenCount: ctx.tokenCount,
        modelContextLimit: ctx.config.modelContextLimit,
        stuckEvents: streak,
      };
    }
    return {
      ...io,
      messages: trunc.messages,
      state: { ...io.state, terminalStreak: streak },
      effects,
    };
  },
};

interface SingleRangeInput {
  spec: {
    startRef: string;
    endRef: string;
    summary: string;
    topic?: string;
    compressCallId?: string;
    summaryMaxChars?: number;
  };
  messages: CoreMessage[];
  state: CompressionState;
  runId: string;
  config: Config;
  protectedMessageIds?: Set<string>;
  countTokens: (text: string) => number;
  preExistingCoverage: Set<string>;
}

interface SingleRangeOutcome {
  tokens: number;
  warnings: string[];
  /** #400: set when the range ended as an in-place refold instead of creating
   * a fresh block — the ids of the blocks updated (caller counts these, not 1). */
  refolded?: string[];
}

function applySingleRange(input: SingleRangeInput): SingleRangeOutcome {
  const warnings: string[] = [];
  const resolved = resolveBoundaries({
    startRef: input.spec.startRef,
    endRef: input.spec.endRef,
    messages: input.messages,
    state: input.state,
  });

  // Host checkpoint carriers (#335): a host that renders its own compression
  // summaries marks each carrier with `summaryOfBlockId`. A plain message-ref
  // range does not go through the block-distillation path, so folding a live
  // carrier would silently drop the previous distillation from the visible
  // context while the result reports nothing superseded. Keep carriers of
  // still-active blocks visible; stale carriers (block already consumed, or
  // unknown id) fold like ordinary messages. Block-ref boundaries deliberately
  // distill across checkpoints and keep folding carriers.
  const plainRange = resolved.boundaryKind !== "block";
  const liveCarrierIds = new Set<string>();
  if (plainRange) {
    for (const message of input.messages) {
      const carrierOf = message.summaryOfBlockId;
      if (carrierOf === undefined) continue;
      if (blockById(input.state, carrierOf)?.active) {
        liveCarrierIds.add(message.id);
      }
    }
  }
  const adjustedIds = applyPairBoundaryAdjustments(resolved, input.messages);
  const skippedCarriers = adjustedIds.filter((id) => liveCarrierIds.has(id));
  if (skippedCarriers.length > 0) {
    warnings.push(
      `Excluded ${skippedCarriers.length} checkpoint message(s) ${skippedCarriers.join(
        ", ",
      )} from the compression range — they carry the visible summary of still-active block(s), which a plain message-ref range does not supersede. The checkpoints stay visible; to fold them, reference the block ids (bN..bM) instead.`,
    );
  }
  const rangeMessageIds = adjustedIds.filter(
    (id) => !isSummaryMessageId(id) && !liveCarrierIds.has(id),
  );

  // Re-scan for nested blocks in the ADJUSTED range (tool-pair extension may
  // have pulled in messages that are anchors of existing blocks).
  if (rangeMessageIds.length > resolved.messageIds.length) {
    const indexByMessageId = new Map<string, number>();
    input.messages.forEach((m, i) => indexByMessageId.set(m.id, i));
    const adjustedStart =
      rangeMessageIds.length > 0
        ? (indexByMessageId.get(rangeMessageIds[0]!) ?? resolved.startIndex)
        : resolved.startIndex;
    const adjustedEnd =
      rangeMessageIds.length > 0
        ? (indexByMessageId.get(rangeMessageIds[rangeMessageIds.length - 1]!) ??
          resolved.endIndex)
        : resolved.endIndex;
    const nestedSeen = new Set(resolved.nestedBlockIds);
    for (const block of activeBlocks(input.state)) {
      if (nestedSeen.has(block.blockId)) continue;
      if (
        blockVisibleInRange(block, indexByMessageId, adjustedStart, adjustedEnd)
      ) {
        nestedSeen.add(block.blockId);
        resolved.nestedBlockIds.push(block.blockId);
      }
    }
  }

  const isBlockBoundary = resolved.boundaryKind === "block";
  const targetTier = resolveTargetTier(
    input.state,
    resolved.nestedBlockIds,
    isBlockBoundary,
  );
  const outputTier = isBlockBoundary
    ? (Math.min(3, targetTier + 1) as CompressionTier)
    : 1;

  const consumedBlockIds = resolved.nestedBlockIds.filter((id) => {
    const block = blockById(input.state, id);
    return block?.active && block.tier === targetTier;
  });

  const effectiveMessageIds = new Set<string>(rangeMessageIds);
  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) {
      for (const id of consumed.effectiveMessageIds)
        effectiveMessageIds.add(id);
    }
  }

  const directMessageIds = [...effectiveMessageIds].filter(
    (id) => !input.preExistingCoverage.has(id),
  );

  // The compress tool's own call/result rows are protected by DESIGN
  // (ALWAYS_PROTECTED_TOOLS), not by a block and not by the protected zone.
  // Counting them here lets validateCompressionRange name that situation
  // instead of blaming checkpoint/block coverage (audit 2026-12-15, round 3).
  const alwaysProtectedCount = directMessageIds.filter((id) => {
    const message = input.messages.find((entry) => entry.id === id);
    return (
      message !== undefined &&
      (ALWAYS_PROTECTED_TOOLS as readonly string[]).includes(message.toolName ?? "")
    );
  }).length;

  let filteredIds = filterProtectedToolMessages(
    directMessageIds,
    input.messages,
    input.config,
  );

  // filterProtectedToolMessages drops protected tool calls (and their paired
  // results) from the compressible set. They must also leave effectiveMessageIds,
  // otherwise the block would record them as covered and hide them from view.
  // (Bug 39: protected tool messages folded into a block.)
  if (filteredIds.length < directMessageIds.length) {
    const kept = new Set(filteredIds);
    for (const id of directMessageIds) {
      if (!kept.has(id)) effectiveMessageIds.delete(id);
    }
  }

  const mediaExcluded = directMessageIds.filter((id) => {
    const msg = input.messages.find((m) => m.id === id);
    return !!msg && hasMediaPayload(msg);
  });
  if (mediaExcluded.length > 0) {
    warnings.push(
      `Excluded ${mediaExcluded.length} message(s) carrying image/attachment payload(s) from compression range — their bytes are unrecoverable once folded (billion-context#1188), so those rows stay visible for the rest of the session.`,
    );
  }

  // SOFT PROTECTION: the recent-N / last-user-message zone is advisory-only at
  // compress time. Instead of failing the whole range when it brushes protected
  // messages, exclude those messages and proceed with the rest (so the model
  // isn't blocked when it picks a range that slightly overlaps the recent
  // window). If excluding them empties the range entirely AND there are no
  // consumed blocks to merge, we still fail — there is genuinely nothing to
  // compress. `protectedMessageIds` holds REF ids (mNNNNN) from
  // computeProtectedRefs; filteredIds holds RAW message ids, so convert via
  // state.messageRefs.byRaw before testing membership.
  const protectedRefs = input.protectedMessageIds;
  const hitProtectedRaw = protectedRefs
    ? filteredIds.filter((id) => {
        const ref = input.state.messageRefs.byRaw[id];
        return ref !== undefined && protectedRefs.has(ref);
      })
    : [];
  if (hitProtectedRaw.length > 0) {
    const protectedSet = new Set(hitProtectedRaw);
    filteredIds = filteredIds.filter((id) => !protectedSet.has(id));
    // Remove protected messages from effective coverage too, so they are NOT
    // hidden by the new block (they must stay fully visible).
    for (const id of hitProtectedRaw) effectiveMessageIds.delete(id);

    const hitRefs = hitProtectedRaw
      .map((id) => input.state.messageRefs.byRaw[id])
      .filter((v): v is string => typeof v === "string");

    if (filteredIds.length === 0 && consumedBlockIds.length === 0) {
      const recentN = input.config.preserveRecentMessages;
      // The tool-pairing adjuster EXPANDS the requested span, so a ref the model
      // never typed can appear in the list — read those as "pulled in", never as
      // "you asked for it" (audit B2, 2026-12-14, callSeq 9812 asked for m02456
      // and was refused over m02457). The sibling "already covered by a block"
      // case CANNOT reach this throw: with `directMessageIds.length === 0` there
      // is nothing to carve, so this block's outer `hitProtectedRaw.length > 0`
      // guard never opens — `validateCompressionRange` owns that message.
      const requestedRefs = new Set(
        resolved.messageIds
          .map((id) => input.state.messageRefs.byRaw[id])
          .filter((v): v is string => typeof v === "string"),
      );
      const expandedRefs = hitRefs.filter((ref) => !requestedRefs.has(ref));
      throw new Error(
        `Range is entirely within the protected zone (the last ${recentN} messages and/or the most recent user message): ${hitRefs.join(
          ", ",
        )}.${expandedRefs.length > 0
          ? ` Note: ${expandedRefs.length} of them (${expandedRefs.join(", ")}) were pulled in by the tool-pairing adjuster, not requested by you.`
          : ""} Adjust startSeq/endSeq to older messages.`,
      );
    }
    warnings.push(
      `Excluded ${hitProtectedRaw.length} protected message(s) ${hitRefs.join(
        ", ",
      )} from compression range (recent/last-user zone) — they stay visible outside the new block; do not target them in another compress call.`,
    );
  }

  // TURN-INTEGRITY GATE (#684): the protected carve above (and the protected
  // tool filter before it) remove individual messages AFTER
  // applyPairBoundaryAdjustments completed the range, which can split a turn.
  // The DIRECTIONAL invariant that strict-echo providers enforce: an assistant
  // tool-call message that survives the fold must keep its reasoning run
  // (DeepSeek thinking mode: "reasoning_content ... must be passed back").
  // The reverse split — reasoning + text kept while the call and result fold —
  // leaves a valid message stream and stays allowed (#564 depends on it), so
  // only turns whose KEPT side carries a tool-call while the FOLDED side
  // carries the reasoning are withdrawn, entirely (all members stay visible).
  // The same carve can also strip a call and its result onto opposite sides of
  // the fold. Either half alone is invalid — a visible call whose result folded
  // is an unanswered tool_call_id, a visible result whose call folded answers
  // nothing — so those pairs are withdrawn together, both halves staying
  // visible. Whole pairs may still fold while the turn's reasoning and text
  // stay visible (#564).
  //
  // Both invariants are re-checked to a fixed point inside
  // computeIntegrityWithdrawals: withdrawing a pair for the result half can
  // strand a turn whose reasoning still folds and whose call now stays visible.
  // The recommendation side calls the same helper, so it never advertises a
  // range this gate always empties.
  {
    const {
      withdrawn: withdrawIds,
      splitTurnCount,
      splitPairCount,
    } = computeIntegrityWithdrawals(input.messages, effectiveMessageIds);
    if (withdrawIds.size > 0) {
      for (const id of withdrawIds) effectiveMessageIds.delete(id);
      const beforeWithdraw = filteredIds.length;
      filteredIds = filteredIds.filter((id) => !withdrawIds.has(id));
      const splitDesc = [
        splitTurnCount > 0 ? `${splitTurnCount} turn(s)` : null,
        splitPairCount > 0
          ? `${splitPairCount} tool call/result pair(s)`
          : null,
      ]
        .filter((part): part is string => part !== null)
        .join(" and ");
      if (filteredIds.length === 0 && consumedBlockIds.length === 0) {
        throw new Error(
          `Range would split ${splitDesc} at the protected-zone boundary: a visible tool-call must keep its reasoning run and its results (strict providers reject a rebuilt request that lost either). Shrink the range to end before the turn starts, or wait until the whole turn ages out of the protected zone.`,
        );
      }
      warnings.push(
        `Withdrawn ${beforeWithdraw - filteredIds.length} message(s) from compression range to keep ${splitDesc} intact (visible tool-call would lose its reasoning run or its results).`,
      );
    }
  }

  // Livelock guard (billion-context-pi#199): a message-ref range whose entire
  // content is already owned by active block(s) — its raw ids are all covered
  // or dropped as protected tool pairs — resolves with zero NEW direct
  // messages. Creating a block here would be an empty same-tier rewrite
  // (directMessageIds: []) that still reports blocksCreated>0: fake success.
  // The caller's view does not change, so a model driven by that report
  // repeats the identical call forever. Promote/merge must go through
  // explicit block-boundary refs (bN..bM) instead.
  if (
    !isBlockBoundary &&
    filteredIds.length === 0 &&
    consumedBlockIds.length > 0
  ) {
    // Refold-in-place under full-log hosts (#398/#400): the range RESOLVED
    // (inline-restored originals are still in the view) yet adds no NEW
    // direct messages — the pruned-host equivalent of this range classifies
    // as "consumed". Consult the same restored-inline rule here so both host
    // worlds share one entry point: a valid refold updates the in-span
    // blocks in place; everything else keeps the legacy rejection verbatim.
    const decision = evaluateRefold(input.state, input.spec);
    if (decision.kind === "refold") {
      applyRefolds({
        spec: input.spec,
        state: input.state,
        runId: input.runId,
        config: input.config,
        blockIds: decision.blocks.map((block) => block.blockId),
        countTokens: input.countTokens,
      });
      return {
        tokens: 0,
        warnings,
        refolded: decision.blocks.map((block) => block.blockId),
      };
    }
    const first = consumedBlockIds[0]!;
    const last = consumedBlockIds[consumedBlockIds.length - 1]!;
    throw new Error(
      `Range ${input.spec.startRef}..${input.spec.endRef} contains no new compressible messages — every message in it is already covered by active block(s) ${consumedBlockIds.join(
        ", ",
      )}. Nothing was compressed. To rewrite or merge those blocks, reference them by block ID (${first}..${last}); otherwise run acp_status and compress a range it reports as compressible.`,
    );
  }

  validateCompressionRange(input, filteredIds, consumedBlockIds.length, alwaysProtectedCount, directMessageIds.length);

  let compressedTokens = 0;
  for (const id of filteredIds) {
    const message = input.messages.find((entry) => entry.id === id);
    compressedTokens += message
      ? countMessageTokens(message, input.countTokens)
      : 0;
  }
  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) {
      compressedTokens += input.countTokens(consumed.summary);
    }
  }

  const blockId = allocateBlockId(input.state);
  const block: CompressionBlock = {
    blockId,
    runId: input.runId,
    tier: outputTier,
    topic: input.spec.topic,
    summary: input.spec.summary,
    directMessageIds: filteredIds,
    effectiveMessageIds: [...effectiveMessageIds],
    directBlockIds: [...consumedBlockIds],
    compressedTokens,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young",
    active: true,
    compressCallId: input.spec.compressCallId,
    startRef: input.spec.startRef,
    endRef: input.spec.endRef,
  };
  input.state.blocks.push(block);

  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) consumed.active = false;
  }

  return { tokens: compressedTokens, warnings };
}

function applyPairBoundaryAdjustments(
  resolved: {
    startIndex: number;
    endIndex: number;
    messageIds: string[];
    boundaryKind: string;
  },
  messages: CoreMessage[],
): string[] {
  if (resolved.boundaryKind === "block") {
    return resolved.messageIds;
  }
  // Compose tool-pair and reasoning-pair boundary adjustments to a fixpoint
  // (≤2 passes). Reasoning may pull in a tool-call whose result tool-pairs
  // then extends for; tool-pairs may pull in a tool-call whose preceding
  // reasoning is then drawn in. Both only ever WIDEN the range.
  let startIndex = resolved.startIndex;
  let endIndex = resolved.endIndex;
  for (let pass = 0; pass < 2; pass++) {
    const reasoningAdjusted = adjustBoundariesForReasoningPairs(
      startIndex,
      endIndex,
      messages,
    );
    const toolAdjusted = adjustBoundariesForToolPairs(
      reasoningAdjusted.startIndex,
      reasoningAdjusted.endIndex,
      messages,
    );
    const changed =
      toolAdjusted.startIndex !== startIndex ||
      toolAdjusted.endIndex !== endIndex;
    startIndex = toolAdjusted.startIndex;
    endIndex = toolAdjusted.endIndex;
    if (!changed) break;
  }
  if (startIndex === resolved.startIndex && endIndex === resolved.endIndex) {
    return resolved.messageIds;
  }
  const ids: string[] = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const msg = messages[i];
    if (msg) ids.push(msg.id);
  }
  return ids;
}

function validateCompressionRange(
  input: SingleRangeInput,
  directMessageIds: string[],
  consumedBlockCount: number,
  alwaysProtectedCount = 0,
  preFilterMessageCount = 0,
): void {
  const cfg = input.config.compress;
  validateSummaryLength(input.spec, cfg, input.countTokens);

  if (directMessageIds.length === 0 && consumedBlockCount === 0) {
    // Name the ACTUAL cause. The compress tool's own call/result pair is
    // protected by design (ALWAYS_PROTECTED_TOOLS): a range holding only those
    // rows is neither block-covered nor inside the protected zone, and the
    // generic message sent the model looking for a block that does not exist
    // (audit 2026-12-15, round 3).
    //
    // "Only" needs the whole range to be those rows (round-4 audit 2026-12-15):
    // `alwaysProtectedCount` is counted BEFORE the protected-tool filter, so any
    // range that also carries media / configured-protected rows would otherwise
    // claim to hold nothing but the tool pair. The list this function receives
    // is the FILTERED one (the pair is removed before this point), so the
    // before-filter length must be passed in separately — comparing the count
    // against the filtered length made the branch permanently unreachable
    // (round-5, found by the test that could not reach it).
    if (alwaysProtectedCount > 0 && alwaysProtectedCount === preFilterMessageCount) {
      throw new Error(
        `Range contains only the compress tool's own call/result (${alwaysProtectedCount} message(s)). The compress tool's own rows are never compressible by design, so this range has nothing to fold. Pick a range of ordinary conversation instead.`,
      );
    }
    throw new Error(
      "Range contains no compressible messages — every seq in it is a checkpoint/block node, already covered by an active block, or excluded by a protection rule (a configured protected tool, a media row, or the protected zone). Consult acp_status for the current foldable ranges: a covered span needs the block-id form (startSeq/endSeq as bN), or pick a newer range that is still visible.",
    );
  }
}

function validateSummaryLength(
  spec: { summary: string; summaryMaxChars?: number },
  cfg: Config["compress"],
  countTokens: (text: string) => number = defaultCountTokens,
): void {
  const summary = spec.summary?.trim() ?? "";

  if (summary.length === 0) {
    throw new Error(
      "Summary is empty — provide a meaningful summary of the compressed range.",
    );
  }

  // The floor is written in CHARS (`minSummaryLength: 50`), and a raw `.length` count
  // reads one CJK character as one latin one — a 33-character Chinese summary carrying
  // ~100 English characters' worth of information failed the 50-char floor, and the
  // refusal the model then reads is about a "too short" summary it has no way to fix
  // without deleting content (live 2026-12-14 audit). Measure with the injected
  // tokenizer and convert back to the char unit the config speaks (4 latin chars ≈
  // 1 token), so both scripts face the same bar.
  // `Math.max` keeps the OLD char bar as a hard floor: with the default heuristic a
  // latin string's token count is `cjk + ceil(rest/4)`, so `tokens*4` can round UP
  // past the string's own length (49 chars → 52 latin-equivalent). Discarding the raw
  // length would let a host-injected BPE (`ports.countTokens`) round the other way and
  // reject a summary the old rule accepted — the fix may only ever LIFT the bar.
  const latinEquivalent = Math.round(countTokens(summary) * 4);
  const measured = Math.max(summary.length, latinEquivalent);
  if (cfg.minSummaryLength > 0 && measured < cfg.minSummaryLength) {
    throw new Error(
      `Summary too short (${summary.length} chars ≈ ${latinEquivalent} chars at 4 latin chars/token, min ${cfg.minSummaryLength}). The summary must capture the compressed range's key information.`,
    );
  }

  const effectiveMax = spec.summaryMaxChars ?? cfg.maxSummaryLength;
  if (effectiveMax > 0 && summary.length > effectiveMax) {
    throw new Error(
      `Summary too long (${summary.length} chars, max ${effectiveMax}). Strip noise — keep critical paths, decisions, errors, and code references. Or pass summaryMaxChars to increase the limit — don't lose critical info just to fit.`,
    );
  }
}

function filterProtectedToolMessages(
  directMessageIds: string[],
  messages: CoreMessage[],
  config: Config,
): string[] {
  // Protected tool calls (and their results, paired by toolCallId) stay in
  // visible context and are simply dropped from the compressible set. They are
  // NOT folded into the summary — the summary reflects what the author wrote,
  // nothing auto-appended.
  const protectedCallIds = new Set<string>();
  const removedIds = new Set<string>();
  const latest = collectLatestProtected(messages, config);
  for (const id of latest.callIds) protectedCallIds.add(id);
  for (const msg of messages) {
    if (isMessageProtected(msg, config) && msg.toolCallId) {
      protectedCallIds.add(msg.toolCallId);
    }
  }

  for (const id of directMessageIds) {
    const msg = messages.find((m) => m.id === id);
    if (!msg) continue;
    if (
      hasMediaPayload(msg) ||
      isMessageProtected(msg, config) ||
      isMessageLatestProtected(msg, latest)
    ) {
      removedIds.add(id);
      if (msg.toolCallId) protectedCallIds.add(msg.toolCallId);
    }
  }

  for (const id of directMessageIds) {
    if (removedIds.has(id)) continue;
    const msg = messages.find((m) => m.id === id);
    if (!msg) continue;
    if (
      msg.contentType === "tool-result" &&
      msg.toolCallId &&
      protectedCallIds.has(msg.toolCallId)
    ) {
      removedIds.add(id);
    }
  }

  return directMessageIds.filter((id) => !removedIds.has(id));
}

function resolveTargetTier(
  state: CompressionState,
  nestedBlockIds: string[],
  isBlockBoundary: boolean,
): CompressionTier {
  if (!isBlockBoundary) return 1;
  if (nestedBlockIds.length === 0) return 1;
  let minTier: CompressionTier = 3;
  for (const id of nestedBlockIds) {
    const block = blockById(state, id);
    if (block && block.tier < minTier) minTier = block.tier;
  }
  return minTier;
}

function collectCoverage(state: CompressionState): Set<string> {
  const coverage = new Set<string>();
  for (const block of activeBlocks(state)) {
    for (const id of block.effectiveMessageIds) coverage.add(id);
  }
  return coverage;
}

interface NudgeInput {
  tokenCount: number;
  config: Config;
  state: CompressionState;
  messages: CoreMessage[];
  recommendation?: Recommendation;
  countTokens: (t: string) => number;
}

/** Compressible amount for each tier. T1 = EFFECTIVE merged-range tokens —
 *  only ranges whose token size >= minCompressRange (avoids inflation from
 *  fragmentation; matches the apply-side gate, which counts tokens through the
 *  same caliber, so a nudge never offers a range the kernel would atomically
 *  reject); T2 = total summary tokens of all active tier-1 blocks; T3 = total
 *  summary tokens of all active tier-2 blocks. */
function pendingByTier(
  state: CompressionState,
  recommendation: Recommendation | undefined,
  countTokens: (t: string) => number,
  minCompressRange: number,
): Record<number, { pending: number; targetBlocks: CompressionBlock[] }> {
  const out: Record<
    number,
    { pending: number; targetBlocks: CompressionBlock[] }
  > = {};
  const merged = recommendation?.recommendedRanges ?? [];
  const effective =
    minCompressRange > 0
      ? merged.filter((r) => r.tokens >= minCompressRange)
      : merged;
  out[1] = {
    pending: effective.reduce((s, r) => s + r.tokens, 0),
    targetBlocks: [],
  };
  // A block written by ANOTHER backend is registered as opaque so its rows leave the
  // compressible geometry (coveredMessageIds) without ever being recommended for
  // distillation: we cannot rename its summary, and its rows are not ours to fold.
  const active = activeBlocks(state).filter((b) => !b.opaque);
  const t1 = active.filter((b) => b.tier === 1);
  const t2 = active.filter((b) => b.tier === 2);
  out[2] = {
    pending: t1.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t1,
  };
  out[3] = {
    pending: t2.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t2,
  };
  return out;
}

/**
 * The one need signal: how far the provider-billed prompt has moved since the last
 * nudge, measured against the record kept in `state.nudge`.
 *
 * The record is the billed length AT THE MOMENT a nudge was shown, so every nudge
 * demands a fresh movement of its own. A fold moves that number DOWN and fires the
 * same gate as growth — before this existed the shrink was clamped away and the
 * session went silent right where it mattered (live 2026-11-29: usage 84% of the
 * host line, the ±Δ gate reading Δ≈0 because the pressure number could not fall).
 *
 * The only edge case is the first turn: the record is 0, so the movement IS the
 * whole billed length and the session is told once, immediately. Nothing else gates
 * an injection — no pending/benefit floor (a barrier-rich surface offers many small
 * gaps, and gating on the largest single gap silenced exactly those sessions), no
 * occupancy band, no per-tier cadence.
 */
function decideNudge(input: NudgeInput): NudgeDecision {
  const { config, state, tokenCount, recommendation, countTokens } = input;
  // ONE caliber for pressure: the provider's raw window, not the sustainable
  // input budget. The host's own compaction line (a policy, not a measurement)
  // used to shrink this denominator, which printed "58% of the window" beside
  // a verdict computed at 74% of a smaller number — two calibers in one text.
  // The provider's window is the only figure the provider bills against, so
  // usage, the displayed percentage and every band threshold read against it.
  const rawLimit =
    config.modelContextRawLimit && config.modelContextRawLimit > 0
      ? config.modelContextRawLimit
      : config.modelContextLimit;
  const usage = rawLimit > 0 ? tokenCount / rawLimit : 0;
  const reserved = Math.max(0, config.outputReservationTokens ?? 0);

  // The change gate keeps the SUSTAINABLE denominator on purpose: it measures how
  // much the surface must MOVE before interrupting the model, which has nothing to
  // do with the provider's ceiling. Re-basing it on the raw window made the
  // efficient preset 28% blunter (18,720 → 24,000 on a 300K window) as a side
  // effect nobody asked for.
  const floor =
    config.modelContextLimit > 0
      ? Math.max(
          config.compress.minCompressRange,
          Math.round(config.modelContextLimit * config.nudge.changeFloorPct),
        )
      : Math.max(1, config.compress.minCompressRange);

  const record = state.nudge.lastNudgeShownTokens;
  const signedChange = record > 0 ? tokenCount - record : tokenCount;
  const changeSince = Math.abs(signedChange);

  // Inside the last sliver of the window the next request may be rejected outright,
  // so the emergency band speaks on EVERY step, movement or not. Two lines claim that
  // sliver and the EARLIER one wins:
  //   - the operator's own configured fraction (`emergencyThresholdPct`), which is a
  //     deliberate "warn me this early" instruction and must never be silently
  //     overruled; and
  //   - the provider's absolute capacity `rawLimit - outputReservationTokens` — the
  //     exact point where the billed prompt plus one full-size completion fills the
  //     window the provider enforces.
  // Taking the minimum keeps both promises. Replacing the fraction with the absolute
  // line instead postponed the efficient preset's emergency from 60.8% of the raw
  // window to 94.7% (a 101K silence) — a config knob that no longer decides anything.
  const emergencyLines: number[] = [];
  if (rawLimit > 0) {
    emergencyLines.push(rawLimit * config.nudge.emergencyThresholdPct);
    // The host's own trigger line is the expensive outcome this band exists to
    // preempt: once the host's compaction fires, an English LLM summary round
    // replaces the model's own cheap fold. A decision line at or past that
    // point only ever fires at the same pre-step the host acts on (measured
    // 2026-12-07: pct×raw landed 464 tokens before the host line — less than
    // the nudge's own injection cost), so cap the emergency line at a fixed
    // margin BELOW the host ceiling. The margin covers the nudge's injection
    // (~1.5K) plus one step of prompt growth — nothing more: a larger one
    // would re-create the emergency-on-a-policy-line blur this caliber change
    // removed (58% reading as "limit reached"). A ceiling at or above the raw
    // window means no host line applies on this session — the pct line stands.
    const hostCeiling = config.hostCompactionCeilingTokens;
    // A floor on the LINE itself is the same disease at another value (a
    // ceiling <= margin+1024 would pin the emergency band at 1024 from the
    // session's first step): the real guard is the DEGENERACY test — a line
    // that fell below the same 10%-of-window threshold applyHostCeiling
    // rejects the host config with (or a reservation that eats the whole
    // window) is broken config, not an earlier warning, and must not compete
    // in the min at all.
    const degenerateLine = Math.max(1024, Math.floor(rawLimit * 0.1));
    if (reserved > 0 && rawLimit - reserved >= degenerateLine) {
      emergencyLines.push(rawLimit - reserved);
    }
    // The degeneracy test reads the CEILING ITSELF, exactly as applyHostCeiling
    // does on the engine side. Testing the margin-subtracted line instead formed
    // a 4096-wide band (ceiling in [0.1·raw, 0.1·raw + margin)) where the engine
    // ACCEPTED the ceiling — tightening `limit` to it — while this side pushed
    // nothing, so the host would fold at `ceiling` with no EMERGENCY at all.
    // The line is clamped to the degeneracy floor inside the band instead: the
    // warning survives, only its lead shrinks (measured engine/kernel split,
    // found in review 2026-12-08).
    if (hostCeiling !== undefined && hostCeiling > 0 && hostCeiling >= degenerateLine) {
      emergencyLines.push(
        Math.max(degenerateLine, hostCeiling - NUDGE_EMERGENCY_HOST_MARGIN_TOKENS),
      );
    }
  }
  const emergencyAt =
    emergencyLines.length > 0 ? Math.min(...emergencyLines) : null;
  const emergency = emergencyAt !== null && tokenCount >= emergencyAt;
  const overLimit = rawLimit > 0 && usage >= config.nudge.maxContextLimitPct;
  const ready = emergency || changeSince >= floor;

  const rec = recommendation;
  const tiers = pendingByTier(
    state,
    rec,
    countTokens,
    config.compress.minCompressRange,
  );
  const t1Eff = tiers[1]!.pending;
  const t2Pen = tiers[2]!.pending;
  const t3Pen = tiers[3]!.pending;
  const maxPending = Math.max(0, t1Eff, t2Pen, t3Pen);
  const t2Count = tiers[2]!.targetBlocks.length;
  const t3Count = tiers[3]!.targetBlocks.length;

  // Which tier to name. Distillation wins when the block set reclaims MORE than
  // folding raw text would (its summaries are ~10:1 condensates, so a bare token
  // comparison starves them) or when the operator raised the count trigger. No
  // benefit floor on top: a barrier-rich surface offers many small gaps, and
  // gating on the largest single gap silenced exactly those sessions.
  //
  // There is no benefit floor any more (removed 2026-12-14). A floor that compares
  // "what a fold could reclaim" against a fixed amount made the decision read a
  // quantity the plugin itself erodes: every fold leaves a barrier, barriers shrink
  // the foldable volume, and on a long session that volume falls far below any
  // production-sized floor — so the surface can sit at the host's compaction line
  // while the nudge stays silent about it (live session 729318dc: 45 blocks folded,
  // 101 barriers, actionable volume 34K against a 49,152 floor, host already
  // compacting at its line). The amount was only ever a proxy for "is it worth
  // speaking", and the model is the one who can answer that. The change gate
  // (`changeSince >= floor`) still keeps the cadence honest; what a fold can reclaim
  // now lives in the nudge TEXT (the range table), so an unprofitable fold is
  // visibly unprofitable instead of silently unrequested.

  let injectedTier: CompressionTier | null = null;
  if (ready) {
    const t3Ready =
      config.tiers.enabled &&
      (t3Count >= config.tiers.tier3Trigger ||
        (t3Pen > 0 && t3Pen >= t2Pen && t3Pen > t1Eff));
    const t2Ready =
      config.tiers.enabled &&
      (t2Count >= config.tiers.tier2Trigger || (t2Pen > 0 && t2Pen > t1Eff));
    // A ready gate with NOTHING to fold is not a nudge. Tier 1 used to be the
    // unconditional fallback, so a surface whose every gap fell under the
    // compressible minimum still injected an empty range table (audit 2026-12-15;
    // probe: four shapes — empty surface, lost record, post-fold — all returned
    // inject:true with ranges:0; the common live shape is a long-session tail
    // where barriers chop the surface into sub-minCompressRange pieces).
    // "Nothing to fold" is a fact about the surface, not a cadence throttle: the
    // change gate and the emergency band keep deciding when to SPEAK, and the
    // next arrival that opens a foldable gap fires normally.
    if (t3Ready && t3Pen >= t2Pen) injectedTier = 3;
    else if (t2Ready) injectedTier = 2;
    // The EMERGENCY band keeps its old unconditional tier-1 fallback: near the
    // ceiling the speaking itself is the point (CL-BF contract — "silence near
    // the ceiling is the failure"), even when the surface currently offers no
    // foldable range. The empty-table gate below only silences the non-emergency
    // bands, whose message is worth nothing without ranges to name.
    else if (t1Eff > 0 || emergency) injectedTier = 1;
  }

  const shouldInject = injectedTier !== null;
  const pct = Math.round(usage * 100);
  let reason: string;
  if (shouldInject) {
    const label = emergency ? "EMERGENCY" : overLimit ? "OVER-LIMIT" : "CHANGE";
    const distill =
      injectedTier === 2
        ? ` (T2: ${t2Count} tier-1 blocks)`
        : injectedTier === 3
          ? ` (T3: ${t3Count} tier-2 blocks)`
          : "";
    // `record === 0` means there is no reference to measure against (first nudge, or
    // the record was lost across a restart): `signedChange` is the whole prompt, so it
    // must NOT be printed as a delta (live audit 2026-12-14: 161 first/after-restart
    // nudges read "+222.4K since last nudge" on a session that merely IS 222K).
    reason = record === 0
      ? `${label}: no nudge shown yet (floor ${floor}), usage ${pct}%${distill}`
      : emergency
        ? `${label}: usage ${pct}%${distill}`
        : `${label}: ${changeSince}t since the last nudge (floor ${floor}), usage ${pct}%${distill}`;
  } else if (ready) {
    // The gate opened but no tier has anything to fold (the tier note above):
    // report that fact instead of the change-gate message, which would read as
    // "the gate did not fire" while `changeSince` may well be past the floor.
    reason = `idle: nothing foldable right now, usage ${pct}%`;
  } else {
    // No reference, no delta: with `record === 0` the kernel's `signedChange` IS the
    // whole prompt (the gate has to fire on the first nudge regardless of movement),
    // so printing it as "N t since the last nudge" told the model a 222K context had
    // just GROWN by 222K. Measured 161 times across live sessions (2026-12-14 audit).
    reason = record === 0
      ? `idle: no nudge shown yet (floor ${floor}), usage ${pct}%, max pending ${maxPending}`
      : `idle: ${changeSince}t since the last nudge < floor ${floor}, usage ${pct}%, max pending ${maxPending}`;
  }

  const ctxBreakdown = computeContextBreakdown(
    input.messages,
    tokenCount,
    // Same rule as the reason lines: no reference, no delta. The rendered breakdown
    // prints `+N since last nudge` only for a non-zero change, so this is what keeps
    // a first nudge (or one whose record was lost across a restart) from claiming a
    // full-context jump.
    record === 0 ? 0 : signedChange,
    countTokens,
  );

  return {
    shouldInject,
    reason,
    compressibleRanges: rec?.recommendedRanges ?? [],
    protectedRanges: rec?.contextRanges.protected ?? [],
    activeBlockSpans: activeBlockSpans(state),
    tierTargetBlocks: injectedTier ? tiers[injectedTier]!.targetBlocks : [],
    contextUsage: usage,
    tier: injectedTier,
    breakdown: {
      usage,
      // Same rule as `contextBreakdown.change`: with no reference, `signedChange`
      // IS the whole prompt, and any reader that treats it as a delta re-derives
      // the 2026-12-14 false-delta bug (audit 2026-12-15).
      change: record === 0 ? 0 : signedChange,
      changeReference: record,
      changeFloor: floor,
      overLimit: overLimit ? 1 : 0,
      emergencyOverride: emergency ? 1 : 0,
      pendingT1: t1Eff,
      pendingT2: t2Pen,
      pendingT3: t3Pen,
      maxPending,
    },
    contextBreakdown: ctxBreakdown,
  };
}

function computeContextBreakdown(
  messages: CoreMessage[],
  total: number,
  change: number,
  countTokens: (t: string) => number,
): ContextBreakdown {
  const count = countTokens ?? ((t: string) => Math.ceil(t.length / 4));
  let system = 0,
    tool = 0,
    summaries = 0,
    code = 0,
    text = 0;
  for (const msg of messages) {
    const tokens = countMessageTokens(msg, count);
    if (msg.text?.startsWith("[Compressed conversation section]")) {
      summaries += tokens;
    } else if (isToolMessage(msg)) {
      tool += tokens;
    } else if (msg.role === "system") {
      system += tokens;
    } else if (msg.text?.includes("```")) {
      code += tokens;
    } else {
      text += tokens;
    }
  }
  return { system, tool, summaries, code, text, total, change };
}

function cloneState(state: CompressionState): CompressionState {
  return {
    blocks: state.blocks.map((block) => ({
      ...block,
      directMessageIds: [...block.directMessageIds],
      effectiveMessageIds: [...block.effectiveMessageIds],
      directBlockIds: [...block.directBlockIds],
    })),
    messageRefs: {
      byRaw: { ...state.messageRefs.byRaw },
      byRef: { ...state.messageRefs.byRef },
    },
    nudge: { ...state.nudge, anchors: { ...state.nudge.anchors } },
    stats: { ...state.stats },
    terminalStreak: state.terminalStreak,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    hiddenOrphanRefs: state.hiddenOrphanRefs
      ? [...state.hiddenOrphanRefs]
      : undefined,
  };
}

function scoreRelevance(block: CompressionBlock, terms: string[]): number {
  const topic = (block.topic ?? "").toLowerCase();
  const summary = block.summary.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const topicHits = countOccurrences(topic, term);
    if (topicHits > 0) score += Math.min(topicHits * 0.15, 0.45);
    const summaryHits = countOccurrences(summary, term);
    if (summaryHits > 0) score += Math.min(summaryHits * 0.04, 0.2);
  }
  return Math.min(score, 1);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  let count = 0;
  let position = 0;
  while ((position = haystack.indexOf(needle, position)) !== -1) {
    count++;
    position += needle.length;
  }
  return count;
}

export { createInitialState };
