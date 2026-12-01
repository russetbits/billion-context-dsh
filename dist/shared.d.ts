/**
 * The contracts the split tool modules share: `ToolEnvironment`, the output
 * wrapper, edge-ref helpers and the guarded-row overlap probe.
 *
 * These live here because tools.ts, recall.ts, condense-*.ts and commands.ts all
 * need them, and importing them from any one of those would make a tool module
 * the owner of plumbing the others depend on.
 */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { type CompressionCore } from './kernel/index.ts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type { AcpStateStore } from './state.ts';
import { type KernelConfigInput } from './config.ts';
import { type AcpWindow } from './window.ts';
import type { ResolvedPrompts } from './prompts.ts';
import { type ResolvedCallStyle } from './ptc.ts';
import type { SettingsCommandSurface } from './settings.ts';
import type { PresetName } from './presets.ts';
/** The registered name of the fold tool. Every reader that must recognise a
 *  `compress` row on the durable surface takes it from here: the call row is
 *  matched by NAME (see `hideCompressToolPair`), so a rename that misses one
 *  reader silently stops that reader — exactly the class AGENTS §4b calls the
 *  "rename surface". */
export declare const COMPRESS_TOOL_NAME: 'compress';
export interface ToolEnvironment extends KernelConfigInput {
    readonly kernel: CompressionCore;
    readonly store: AcpStateStore;
    /** Display-only: the named preset that produced the nudge thresholds above, if any (`/acp-prune status` names it). Never read by the kernel path. */
    readonly preset?: PresetName;
    /** Resolve the effective context window for an agent (optional: status falls back to modelContextLimit). */
    readonly windowFor?: (agent: Agent) => Promise<AcpWindow>;
    /** Resolved prompt templates (optional: falls back to DEFAULT_RESOLVED). */
    readonly prompts?: ResolvedPrompts;
    /**
     * `textOverrides` diagnostics (unknown ids / oversized values). Rendered as one
     * self-check line in `acp_status` — a composition-row config otherwise has no
     * visible surface where a typo could show up. Absent = nothing to report.
     */
    readonly textWarnings?: readonly string[];
    /** How the model can REACH these tools in the current step (src/ptc.ts). The
     *  engine swaps in the PTC variant of `prompts` together with this, so the two
     *  never disagree; a stand-in env (tests, plain compositions) defaults to
     *  `native` and keeps the direct-call copy byte-identical. */
    readonly toolCallStyle?: ResolvedCallStyle;
    /**
     * Call ids of compress invocations that created a durable block. The engine
     * listens for the matching `tool/result` and hides the call/result pair from
     * the surface, preventing the compaction summary from sitting between them
     * (strict providers reject that sequence with HTTP 400).
     */
    readonly compressCallIdsToHide?: Set<string>;
    /**
     * Read/write access to the runtime settings layer for `/acp-prune config`.
     * Absent surfaces (never expected — the engine always builds one) would
     * degrade the command to advice text.
     */
    readonly settingsCommand?: SettingsCommandSurface;
}
export interface TextOutput {
    text: string;
}
export declare function textOutput(): {
    schema: {
        type: 'object';
        properties: {
            text: {
                type: 'string';
            };
        };
        additionalProperties: boolean;
    };
    render: (args: unknown, value: TextOutput) => import('@deepseek-ai/dsh-llm').ContentBlock[];
};
export declare function requireAgent(exec: ToolRunContext): Agent;
/**
 * Resolve the effective context window for a tool or command run: probe the
 * agent's real window via `windowFor` when provided, otherwise fall back to
 * the environment's `modelContextLimit`. Shared by the compress and
 * acp_status tool handlers and the `/acp-prune` command so the resolution logic
 * lives in exactly one place (issue #63 — the tools used the 128K fallback
 * for pressure decisions even when auto-detection had found a larger window).
 */
export declare function resolveEffectiveWindow(env: ToolEnvironment, agent: Agent): Promise<AcpWindow>;
/**
 * Pure gate helpers for the compress tool's CURRENT-instruction-row rejection.
 *
 * Decision history (issue #71 review): the first draft only WARNED when a
 * manual compress range swallowed a current injected row (F7), because the
 * compression is safe and self-healing. The owner reversed that during PR1
 * review: compressing a CURRENT row has NO legitimate outcome — the host
 * re-injects the newest AGENTS.md copy unconditionally the moment it leaves
 * the surface (the presence gate in `@deepseek-ai/dsh-agent-instructions`,
 * keyed on presence + identity rather than payload, so the tokens
 * come straight back and the call is pure waste — and a hard reject keeps the
 * manual path consistent with the system-side GC's iron rule (PR2: never
 * clear a group's newest row). STALE copies stay compressible: removing them
 * while the newest stays visible is the actual cleanup and triggers no
 * re-injection. Skill-catalog rows joined the guard set for a DIFFERENT
 * reason (issue #185): they are not self-healing at all — the host resends
 * the catalog only when its digest changes, so a folded catalog stays gone
 * until the catalog actually changes. The range table
 * (buildCompressibleSeqRanges) never offers these rows, so the gate only fires
 * on hand-built ranges.
 *
 * `guardedRowsInSpan` is the overlap probe. It takes the POSITIONAL span the
 * transaction will actually shadow (`shadowedSeqsOf`), never a numeric
 * `start <= seq <= end` interval: the surface is locally non-monotonic after
 * earlier replacements (a checkpoint seq spliced ahead of older residual
 * nodes), so a tier-2 distill of two checkpoints can carry a CURRENT
 * instruction row numerically inside its edges while the sliced span excludes
 * it — the interval probe rejected exactly the call the nudge hands the model
 * (issue #71 review B1). Probing the slice also keeps guard and effect in
 * agreement: `shadowedSeqsOf` is what the transaction prices and
 * `assertProvenance` verifies.
 * `protectedRowRejectionNote` renders the rejection the model sees: it names
 * the offending seqs AND the compressible slices left in the span, so the model
 * can re-cut (or split into two calls) instead of retrying the same call.
 * `guardedSurfaceSeqsOf` supplies the protected set.
 */
export declare function guardedRowsInSpan(guarded: ReadonlySet<number>, shadowed: readonly number[]): number[];
/**
 * Maximal runs of a shadowed surface slice that contain NO protected row.
 *
 * The slice is POSITIONAL (`shadowedSeqsOf`), never a numeric interval: a checkpoint
 * node carries a seq far higher than its neighbours, so `>=`/`<=` arithmetic would
 * cut the wrong side (the same reason `guardedRowsInSpan` scans a set). A protected
 * row at an EDGE simply yields one piece; a span that is nothing but protected rows
 * yields none, which is the caller's signal to keep the rejection.
 */
export declare function splitAroundProtected(shadowed: readonly number[], hits: readonly number[]): number[][];
/**
 * Where one surviving piece sits relative to the cut points, in words a reader of
 * the block can act on: "BEFORE it", "AFTER them", or "between protected rows 2
 * and 3". Positions come from the POSITIONAL slice, never from seq values.
 */
export declare function splitPiecePosition(shadowedSpan: readonly number[], protectedSeqs: readonly number[], piece: readonly number[]): string;
/**
 * The mechanical coverage line a CUT block carries above the model's note.
 *
 * A split stores the model's note in EVERY piece, and that note was written for the
 * WHOLE span (seqs `spanStart..spanEnd`). Without this line a later `recall({ blockId })`
 * reads a note describing content the block does not hold, and — worse — takes it for
 * the block's complete record while the rest sits in a sibling block. The line makes
 * both facts explicit, costs one short row, and is used ONLY on cut blocks: a range
 * with no protected row inside stores the note byte-identically.
 */
export declare function splitCoverageLine(index: number, total: number, spanStart: number, spanEnd: number, protectedCount: number, where: string): string;
/**
 * Advisory note for a plain range that would fold a LIVE block's checkpoint
 * carrier (see `liveCheckpointCarriersInSpan`). Names the block ids the model
 * can use instead — a block-ref boundary is the call that legitimately folds
 * carriers (tier 2/3 distillation).
 */
export declare function liveCarrierRejectionNote(start: number, end: number, carriers: readonly {
    seq: number;
    kernelBlockId: string;
}[]): string;
export declare function protectedRowRejectionNote(start: number, end: number, hits: readonly number[], shadowed: readonly number[], session?: Session): string;
/**
 * Kernel ref for one RESOLVED range edge's surface node (issue #155).
 * Resolved edges are tool-pairing-balanced and anchorable, but NO LONGER
 * guaranteed to carry a bare-`${seq}` ref: a multi-tool-call assistant
 * projects to `${seq}#${callId}` sub-ids, and an empty tool result projects
 * to nothing. Three tiers, in order:
 *
 *  1. the bare-seq id (user turns, single-call assistants, text-bearing results);
 *  2. the node's sub-ids in projection (= content) order — FIRST for a start
 *     edge (the kernel must consume the whole node from its first sub-message),
 *     LAST for an end edge (unreachable in practice: a node with open calls
 *     makes every cut after it unbalanced, so it can never be a resolved end
 *     edge);
 *  3. the nearest message-bearing LIVE node between this edge and the opposite
 *     edge (inclusive), walked along the SURFACE — never raw-id space, where
 *     shadowed nodes keep their refs and would anchor onto already-compressed
 *     messages. Walking inward only also guarantees the returned ref names a
 *     message the transaction actually shadows; a span whose interior carries
 *     no message at all (two adjacent empty results) yields undefined and the
 *     caller raises the existing "no assigned ref" error.
 */
export declare function edgeRefForSeq(session: Session, byRaw: Readonly<Record<string, string>>, seq: number, role: 'start' | 'end', oppositeSeq: number): string | undefined;
/**
 * One RANGE a condense submits — NOT one block (redesigned 2026-11-24).
 *
 * A prefix fold distils every active block the foldable prefix carries AND folds
 * the gaps between them in the SAME call, so the elected unit is the prefix, not
 * the individual block. `start`/`end` are surface seqs of the range's edges;
 * `endBlock` is the kernel block id when the END edge sits on that block's
 * checkpoint carrier (a `bN` end makes the kernel DISTIL the block, tier 2/3),
 * and `carriers` names every active block the range distils.
 */
