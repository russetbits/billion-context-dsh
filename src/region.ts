/**
 * M5 — durable region transaction and the log-rebuilt block ledger.
 *
 * Modeled on `dsh-compaction-basic/src/region.ts` (which is package-internal
 * and not exported by the seam): validate the surface range and tool-call/result
 * pairing, take the durable `compaction/start` lock, record `compaction/summary`
 * as the shadow price, land the `user/message` surface replacement carrying the
 * summary under `compactCheckpointSource`, and release the lock with
 * `compaction/end`. The original events stay in the append-only log, so
 * recall/search/status can rebuild everything from the log.
 * @module billion-context-dsh/region
 */


import { randomUUID } from 'node:crypto'
import type { Session, SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session'
// toolPairingBalanced* come from the host package: the published seam reads
// only eventAt / surface.replaceGeneration, present on every supported
// session version. The issue #124 local-mirror workaround is gone (see
// docs/dsh-porting-verification.md); tests/tool-pairing-host.test.ts guards it.
import { CompactionId, compactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { defaultCountTokens } from './kernel/index.ts'
import {
  classifySurfaceEvent,
  checkpointCompactionIdOf,
  extractEventText,
  attachmentsOfEvent,
  spillPathsOfEvent,
  mediaBlocksOfEvent,
  extractText,
  isAgentInstructionsRow,
  isEngineAuthoredSummary,
  retireToolNamesInEngineText,
  isCheckpointNode,
  isRealUserTurn,
  isSkillCatalogRow,
  isAcpNudgeRow,
  toolCallIdOfResultEvent,
  projectEvent,
  toolCallsOf,
  withSummaryFramePrefix,
} from './messages.ts'
import { COMPRESS_TOOL_NAME } from './shared.ts'
import { hostMediaStructuralPrice, hostPriceEvent } from './host-tokens.ts'
import { eventAtOf, sessionEventsOf } from './session-events.ts'
import { billedRatioOf } from './usage.ts'
import { decodeAcpBlockLedger, encodeAcpBlockLedger, type AcpBlockLedgerPayload } from './block-ledger.ts'

/**
 * A surface sequence number as the INSTALLED `dsh-session` sees it. Since the
 * 0.1.5 baseline dsh-session brands these as `SessionSeq` (a branded
 * `number`). Deriving the element type from `Session['surface']` avoids
 * naming the brand directly; `as SurfaceSeq` is the single admission point —
 * a plain `number` produced by a caller (model ref, ledger field) is admitted
 * as a surface seq only at the exact write/index site the session brands.
 */
type SurfaceSeq = Session['surface']['nodes'][number]

/** One durable ACP block as rebuilt from the session log. */
export interface AcpBlockLedgerEntry {
  /** The compaction transaction id (stable block identity). */
  readonly blockId: string
  readonly summary: string
  /** The block's short label (kernel `CompressionBlock.topic`), when the compress request carried one. */
  readonly topic?: string
  readonly shadowedSeqs: readonly number[]
  readonly shadowedTokenCount: number
  /** Compression tier: 1 (message range), 2 (distills tier-1 blocks), 3 (distills tier-2 blocks). Legacy blocks default to 1. */
  readonly tier: 1 | 2 | 3
  /** Compaction ids of the blocks this block distilled (parents). Empty for tier-1 blocks. */
  readonly parentBlockIds: readonly string[]
  /** The kernel block id (`bN`) created for this transaction — absent for legacy blocks (synthesised by order). */
  readonly kernelBlockId?: string
  /** The surface seq of this block's checkpoint summary node (derived from the log; null when the node is gone). */
  readonly summarySeq?: number
  /** The kernel block's raw direct/effective message ids at creation (recorded since the tier feature; absent for legacy). */
  readonly directMessageIds?: readonly string[]
  readonly effectiveMessageIds?: readonly string[]
  /** B3: acceptance readings that were already green before compression (absent when the compress call carried none). */
  readonly verifiedReadings?: readonly string[]
  /**
   * True when this `compaction/summary` was written by ANOTHER `CompactionEngine`
   * backend mounted on the same session (the host root `compaction-basic`, whose
   * `disabled: true` row a user can drop, or a realm-local fallback). Such a block
   * carries no ACP ledger payload, no engine summary frame, and it never entered
   * the kernel's block store — so it must NOT receive a synthesised `bN` (see
   * {@link blockRegistry}, which keeps them in their own `native` namespace).
   * Proven by three facts together: no recorded `kernelBlockId`, no engine-written
   * provenance on the summary text, and an LLM call recorded on the event
   * (`llmStreamCall`/`usage` — the shape the basic backend writes; this engine
   * never calls an LLM to summarize, design decision 4).
   */
  readonly native?: boolean
  /** Unix epoch ms of the compaction/summary event. */
  readonly createdAt: number
}

/** The open turn number, or null when the log ends between turns. */
export function findOpenTurn(events: readonly SessionEvent[]): number | null {
  let open: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') open = event.data.turn
    else if (event.type === 'turn/end' && event.data.turn === open) open = null
  }
  return open
}

/**
 * Reject a second concurrent compaction for the same session.
 *
 * Compaction is synchronous and a session is single-writer, so a
 * `compaction/start` with NO matching `compaction/end` in the durable log can
 * only be a stale leftover from a prior run that died mid-write (a hard kill,
 * not a caught throw — every caught throw is paired with a compensating
 * `compaction/end` in runCompactionTransaction). Such a leftover must NOT
 * permanently block every later compress call: this treats it as stale,
 * surfaces it once, and lets a new compaction proceed. The old "already
 * active" throw only fired when a genuine concurrent compaction existed,
 * which the synchronous single-writer premise makes impossible.
 */
export function assertNoActiveCompaction(events: readonly SessionEvent[]): void {
  let active = false
  for (const event of events) {
    if (event.type === 'compaction/start') active = true
    else if (event.type === 'compaction/end') active = false
  }
  if (active) {
    console.warn('billion-context-dsh: clearing stale compaction flag — found a compaction/start with no matching compaction/end')
  }
}

/**
 * Whether the surface node at `seq` may ANCHOR a compress range edge — i.e. a
 * balanced cut here maps onto kernel refs that name the shadowed span.
 *
 * The predecessor of this predicate was `hasPlainRef`, which answered "does
 * this node project to a CoreMessage whose id is the bare seq?" That conflated
 * being a legal cut (a tool-pairing question, decided by the host helpers)
 * with carrying a bare-seq id (an id-dialect detail), and it permanently
 * dead-zoned two real shapes (issue #155):
 *
 * - A MULTI-TOOL-CALL assistant message projects to `${seq}#${callId}`
 *   sub-messages (projectEvent) — no bare id — yet cutting BEFORE it at a
 *   balanced point is exactly safe: every earlier pair is already closed, and
 *   the node's own calls pair with results INSIDE any span that starts here.
 *   Such a node can never be a legal END edge anyway (its open calls make
 *   every cut after it unbalanced), so only the start side matters. The ref
 *   layer maps the edge onto the node's sub-ids (edgeRefForSeq in src/shared.ts).
 * - An EMPTY tool result projects to NO message at all. It carries no
 *   characters, so anchoring a cut on it loses nothing; the host's pairing
 *   balance counts it like any other result (-1), so balance at its cuts is
 *   well-defined. The ref layer falls back to the nearest message-bearing
 *   node inside the span.
 *
 * Everything else keeps the old rule: a user turn anchors only with non-empty
 * text (an empty user message projects to nothing and is almost always the
 * protected last turn); a call-less assistant anchors only with non-empty
 * text; system nodes never anchor.
 */
function anchorsRangeEdge(session: Session, seq: number): boolean {
  const event = eventAtOf(session, seq)
  if (event === undefined) return false
  if (isSystemNode(event)) return false
  switch (event.type) {
    case 'user/message':
      return extractEventText(event).trim().length > 0
    case 'assistant/message': {
      const content = (event.data as { message?: { content?: unknown } }).message?.content
      // Any tool-call count (including multi-call, which anchors via its
      // `${seq}#${callId}` sub-ids) or non-empty text makes the node a valid
      // edge; only a fully empty projection is not.
      return toolCallsOf(content).length > 0 || extractText(content).trim().length > 0
    }
    case 'tool/result':
      return true
    default:
      return false
  }
}

/**
 * A requested range whose EVERY live message was already shadowed by one or
 * more blocks. The compress tool catches this and reports the range as already
 * compressed (with the covering block ids) instead of folding block summary
 * nodes as plain messages or erroring out. Distillation stays an explicit act:
 * target a LIVE checkpoint seq directly to distill (tier 2/3).
 */
export class AlreadyCompressedRangeError extends Error {
  constructor(
    readonly start: number,
    readonly end: number,
    readonly coveringBlockIds: readonly string[],
  ) {
    super(
      `billion-context-dsh: seq ${start}..${end} already compressed — `
      + 'no live content remains in that span',
    )
    this.name = 'AlreadyCompressedRangeError'
  }
}

type StaleRangeRecovery =
  | { kind: 'ok'; start: number; end: number }
  | { kind: 'already-compressed'; coveringBlockIds: string[] }
  | { kind: 'unresolvable'; failedEdge: number }

/**
 * Rebuild a requested range whose edges are no longer on the current surface.
 * The dominant cause is staleness: the seqs came from an older nudge table or
 * a previous compress result, and an earlier compression SHADOWED them (they
 * stay in the append-only log, but are gone from the surface). The recovery:
 *
 *  1. An edge that does not exist in the log at all (invented, or from another
 *     session) is unresolvable — there is no way to guess what it meant.
 *  2. The still-LIVE surface nodes inside the requested span, in VALUE order
 *     (the surface can be locally non-monotonic after replacements, so value
 *     order is the only coherent span). If there are none, the whole span was
 *     already compressed → 'already-compressed' with the covering block ids.
 *  3. Otherwise the range snaps to the first..last live PLAIN node in the
 *     span. Block checkpoint nodes are deliberately excluded: distilling a
 *     block on a STALE reference would silently change block structure the
 *     model never intended to touch — distillation requires targeting a live
 *     checkpoint seq directly. Host system-prompt nodes (`system/message`)
 *     are excluded too — protected fixed overhead, not compressible content.
 */
function recoverStaleRange(session: Session, start: number, end: number): StaleRangeRecovery {
  if (eventAtOf(session, start) === undefined || eventAtOf(session, end) === undefined) {
    const failedEdge = eventAtOf(session, start) === undefined ? start : end
    return { kind: 'unresolvable', failedEdge }
  }
  // Keep the SURFACE's positional order — never sort by seq value. The surface is
  // locally non-monotonic after earlier replacements, so the numerically smallest
  // surviving seq can sit AFTER the numerically largest one. Sorting by value made
  // this function hand back an interval whose edges are reversed in position, and
  // resolveSurfaceRange then threw `reversed range a..b` for two ascending seqs
  // (live 2026-11-25: condense picked 5062..5697 and failed twice, deterministically).
  // The value window is [min, max] of the two edges: on a locally non-monotonic
  // surface a POSITIONALLY ascending requested span can read start > end in
  // VALUES (live 2026-11-26, a live session — `recoverStaleRange(11, 9)`
  // matched nothing because 11 > 9 and reported a fully-shadowed span for a
  // span that had live content). Membership is a value question (which seqs
  // fall between the two requested seqs numerically) and stays value-based;
  // ORDER is positional and is preserved below (never sorted).
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  const plain = session.surface.nodes.filter((seq) => seq >= lo && seq <= hi).filter((seq) => {
    const event = eventAtOf(session, seq)!
    return !isCheckpointNode(event) && !isSystemNode(event)
  })
  if (plain.length === 0) {
    const coveringBlockIds = rebuildBlockLedger(sessionEventsOf(session))
      .filter((entry) => entry.shadowedSeqs.some((seq) => seq >= lo && seq <= hi))
      .map((entry) => entry.blockId)
    return { kind: 'already-compressed', coveringBlockIds }
  }
  return { kind: 'ok', start: plain[0]!, end: plain[plain.length - 1]! }
}

export interface ResolvedSurfaceRange {
  readonly start: number
  readonly end: number
  /**
   * True when the requested edges were not on the current surface and were
   * remapped to the still-live content of the requested span (an earlier
   * compression shadowed them). Callers surface this so the model sees what
   * was actually compressed instead of silently shadowing a different span.
   */
  readonly recovered?: boolean
}

/**
 * Validate one inclusive surface span and adjust its edges to a
 * tool-pairing-balanced range whose boundaries anchor (bare-`${seq}` ref,
 * multi-call sub-id, or empty-result fallback — see anchorsRangeEdge,
 * issue #155). Reversed ranges throw. An edge that sits inside a
 * tool-call/result pair is first nudged inward to the nearest clean cut; if
 * that collapses the range (e.g. the model asked for a SINGLE tool result,
 * which can never be balanced alone), the range EXPANDS outward to the
 * enclosing clean pair instead — a lone tool message is almost always a
 * "consumed output" the model genuinely wants to compress. The returned range
 * is what a caller should actually shadow.
 *
 * Missing edges are NOT an immediate error: the seqs were probably shadowed by
 * an earlier compression (stale nudge table / old compress result). The span
 * is rebuilt from its still-live remainder via recoverStaleRange — a fully
 * shadowed span throws AlreadyCompressedRangeError, a genuinely unknown edge
 * throws the not-in-surface guidance error. The returned range is what a
 * caller should actually shadow.
 */
export function resolveSurfaceRange(
  session: Session,
  start: number,
  end: number,
): ResolvedSurfaceRange {
  const nodes = session.surface.nodes
  // Positional order is the ONLY order a surface span is judged by: after a
  // compaction replace the checkpoint node lands mid-array carrying a HIGHER
  // seq than its neighbours, so a positionally ascending span can legitimately
  // read `start > end` in VALUES (live 2026-11-25/26, a live session: a
  // cut-around piece [368, 326] — positions 89→90, values inverted — threw
  // "reversed range 368..326" here and poisoned every compress whose span was
  // split around a guarded row; every downstream consumer — shadowedSeqsOf,
  // isExactSurfaceSpan, the host's own surfaceOp replace — is positional too).
  // A genuinely reversed call is caught by the POSITIONAL check below, which
  // also covers the both-edges-missing path via the stale recovery.
  let requestedStartIdx = nodes.indexOf(start as SurfaceSeq)
  let requestedEndIdx = nodes.indexOf(end as SurfaceSeq)
  let recovered = false
  if (requestedStartIdx < 0 || requestedEndIdx < 0) {
    const stale = recoverStaleRange(session, start, end)
    if (stale.kind === 'unresolvable') {
      throw new Error(
        `billion-context-dsh: seq ${start}..${end} not in the current surface — `
        + `edge seq ${stale.failedEdge} is not in this session's log. `
        + 'Surface seqs are sparse message nodes (only user/message, assistant/message, '
        + 'tool/result events); consult acp_status for the current surface range',
      )
    }
    if (stale.kind === 'already-compressed') {
      throw new AlreadyCompressedRangeError(start, end, stale.coveringBlockIds)
    }
    start = stale.start
    end = stale.end
    recovered = true
    requestedStartIdx = nodes.indexOf(start as SurfaceSeq)
    requestedEndIdx = nodes.indexOf(end as SurfaceSeq)
    if (requestedStartIdx < 0 || requestedEndIdx < 0) {
      // Unreachable in practice (recovery returns live nodes), but never let
      // a negative index reach the balancing passes.
      throw new Error(
        `billion-context-dsh: seq ${start}..${end} not in the current surface — `
        + 'consult acp_status for the current surface range',
      )
    }
  }
  if (requestedStartIdx > requestedEndIdx) {
    throw new Error(`billion-context-dsh: reversed range ${start}..${end}`)
  }
  // Both edges sit on the surface in positional order — a value-inverted span
  // here is a legal cut on a locally non-monotonic surface, not an error. The
  // former value-order "belt-and-braces" throw was exactly the false rejection
  // above; the shadowed slice and every durable write are positional, so no
  // invariant is violated by returning it.
  // A boundary must be BOTH tool-pairing-balanced AND anchorable: the cut must
  // map onto kernel refs that name the shadowed span (bare-`${seq}` id, a
  // multi-call node's `${seq}#${callId}` sub-ids, or the empty-result fallback
  // — see anchorsRangeEdge / edgeRefForSeq). The system-node exclusion is
  // incidental: anchorsRangeEdge returns false for `system/message`, so keep it
  // explicit rather than relying on the coincidence.
  const cleanBefore = (index: number): boolean => {
    const node = nodes[index]!
    const event = eventAtOf(session, node)
    if (event === undefined || isSystemNode(event)) return false
    if (!toolPairingBalancedBefore(session, node)) return false
    return anchorsRangeEdge(session, node)
  }
  const cleanAfter = (index: number): boolean => {
    const node = nodes[index]!
    const event = eventAtOf(session, node)
    if (event === undefined || isSystemNode(event)) return false
    if (!toolPairingBalancedAfter(session, node)) return false
    return anchorsRangeEdge(session, node)
  }
  let startIdx = requestedStartIdx
  let endIdx = requestedEndIdx
  // First pass: nudge inward to the nearest clean cuts.
  while (startIdx <= endIdx && !cleanBefore(startIdx)) {
    startIdx += 1
  }
  while (endIdx >= startIdx && !cleanAfter(endIdx)) {
    endIdx -= 1
  }
  // Positional order only (see the header note on resolveSurfaceRange): the
  // former `nodes[startIdx] <= nodes[endIdx]` value gate rejected legal
  // positionally-ascending spans on a locally non-monotonic surface.
  if (startIdx <= endIdx) {
    return recovered
      ? { start: nodes[startIdx]!, end: nodes[endIdx]!, recovered: true }
      : { start: nodes[startIdx]!, end: nodes[endIdx]! }
  }
  // A recovered span NEVER expands across block checkpoints: the model's
  // requested edges were stale, so growing the span into block territory could
  // fold content it never intended to touch. If the live remainder cannot be
  // balanced by shrinking alone, give up with guidance instead.
  if (recovered) {
    throw new Error(
      `billion-context-dsh: no tool-pairing-balanced live remainder around seq ${start}..${end} — `
      + 'narrow the range or consult acp_status for the current surface',
    )
  }
  // Second pass: the inward pass collapsed (a lone tool message) — expand
  // outward from the REQUESTED span to the smallest clean enclosing pair.
  startIdx = requestedStartIdx
  endIdx = requestedEndIdx
  while (startIdx > 0 && !cleanBefore(startIdx)) {
    startIdx -= 1
  }
  while (endIdx < nodes.length - 1 && !cleanAfter(endIdx)) {
    endIdx += 1
  }
  // Positional order only (see the header note on resolveSurfaceRange): the
  // value-order guard here rejected legal positionally-ascending spans on a
  // locally non-monotonic surface — the caller skips nothing; a positional
  // span is shadowed positionally by every downstream consumer.
  if (cleanBefore(startIdx) && cleanAfter(endIdx)) {
    return { start: nodes[startIdx]!, end: nodes[endIdx]! }
  }
  throw new Error(
    `billion-context-dsh: no tool-pairing-balanced range around seq ${start}..${end} — `
    + 'narrow the range or consult acp_status for the current surface',
  )
}

/** The surface seqs shadowed by the inclusive positional span. */
export function shadowedSeqsOf(session: Session, start: number, end: number): number[] {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start as SurfaceSeq)
  const endIdx = nodes.indexOf(end as SurfaceSeq)
  // An edge that is not on the surface must yield an EMPTY span: `slice(-1, k)`
  // silently returns the last node, so the old code handed back a list unrelated
  // to the requested range. Callers read `length === 0` as the "no coordinates"
  // branch (audit 2026-12-15), which is only sound if this returns empty.
  if (startIdx === -1 || endIdx === -1) return []
  return nodes.slice(startIdx, endIdx + 1)
}

/**
 * The numeric envelope of a seq list — `reduce`, never `Math.min(...seqs)`:
 * spreading a ~130k-element array throws `RangeError: Maximum call stack size
 * exceeded` (measured on V8), and a block covering a long prefix reaches that
 * size. Undefined for an empty list (there are no coordinates to state).
 */
export function spanEnvelope(seqs: readonly number[]): { lo: number; hi: number } | undefined {
  let lo = Infinity
  let hi = -Infinity
  for (const seq of seqs) {
    if (seq < lo) lo = seq
    if (seq > hi) hi = seq
  }
  return lo === Infinity ? undefined : { lo, hi }
}

/**
 * True iff `declared` equals the CURRENT surface slice between `start` and
 * `end` positionally — both edges on the surface, in order, element-wise equal.
 * This mirrors exactly the invariant the released readers enforce at load time
 * on every `compaction/summary` / `compaction/prune` event (`shadowedSeqs` must
 * name an exact current surface span); writing an event that violates it makes
 * the whole session log unloadable forever (issue #201). Unlike
 * {@link shadowedSeqsOf} (which silently degrades for read-only probes), this
 * is the strict gate for WRITES.
 */
export function isExactSurfaceSpan(
  session: Session,
  start: number,
  end: number,
  declared: readonly number[],
): boolean {
  // Positional order only (see resolveSurfaceRange's header note); a span whose
  // edges left the surface entirely is still refused by the positional
  // comparison against the declared slice.
  if (session.surface.nodes.indexOf(start as SurfaceSeq) > session.surface.nodes.indexOf(end as SurfaceSeq)) return false
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start as SurfaceSeq)
  const endIdx = nodes.indexOf(end as SurfaceSeq)
  if (startIdx < 0 || endIdx < startIdx) return false
  const slice = nodes.slice(startIdx, endIdx + 1)
  return slice.length === declared.length && slice.every((seq, index) => Number(seq) === declared[index])
}

export interface CompactionTransactionInput {
  readonly start: number
  readonly end: number
  readonly shadowedSeqs: readonly number[]
  readonly summary: ContentBlock[]
  readonly shadowedTokenCount: number
  readonly provider: string
  readonly model: string
  /** Short block label (kernel `CompressionBlock.topic`) — persisted so a restarted engine rehydrates it. */
  readonly topic?: string
  /** Compression tier of this block (default 1). */
  readonly tier?: 1 | 2 | 3
  /** The kernel block id (`bN`) created by the kernel for this transaction. */
  readonly kernelBlockId?: string
  /** Compaction ids of the blocks distilled into this one. */
  readonly parentBlockIds?: readonly string[]
  /** The kernel block's direct/effective message ids (raw CoreMessage ids) — recorded for faithful rehydration. */
  readonly directMessageIds?: readonly string[]
  readonly effectiveMessageIds?: readonly string[]
  /** B3：压缩前已绿的验收读数（结构化，压缩后仍可读）。 */
  readonly verifiedReadings?: readonly string[]
  /**
   * The human command that asked for this fold (`/compact`). It rides the checkpoint
   * node's source so a UI can correlate the fold with the command that initiated it —
   * the same field `compaction-basic` sets. Absent on every path the model drives,
   * which is most of them.
   */
  readonly sourceCommandId?: CommandId
}

type CompactionSummaryData = SessionEventMap['compaction/summary']

/**
 * Read a `compaction/summary` event's data. The six ACP tier/lineage fields are
 * no longer top-level members (issue #141): post-fix writers carry them in the
 * admitted optional `rawOutput` member (decode via {@link decodeAcpBlockLedger}),
 * while logs written by pre-fix engines still carry them as top-level members —
 * so the returned type also intersects with {@link AcpBlockLedgerPayload}, letting
 * readers fall back to the legacy shape. Never `any`.
 */
export function readCompactionSummary(event: SessionEvent): CompactionSummaryData & AcpBlockLedgerPayload {
  return event.data as CompactionSummaryData & AcpBlockLedgerPayload
}

/**
 * B3: read the structured verified readings a compress call recorded for this
 * block (acceptance checks that were already green before the range was
 * shadowed — e.g. "t0-fastpath 8/8"). Post-fix writers carry them inside the
 * admitted `rawOutput` member (AcpBlockLedgerPayload); legacy writers put them
 * top-level. Absent in either shape → empty array; never throws.
 */
export function verifiedReadingsOf(event: SessionEvent): string[] {
  const data = readCompactionSummary(event)
  const list = decodeAcpBlockLedger(data.rawOutput).verifiedReadings ?? data.verifiedReadings
  return Array.isArray(list) ? list.map(String) : []
}

/**
 * B1：给摘要块数组的第一个文本块加标源前缀（幂等——已带前缀不重复加）。
 * 只动文本块，工具/图片块原样保留。
 */
export function prefixSummaryBlocks(blocks: readonly ContentBlock[]): ContentBlock[] {
  let done = false
  return blocks.map((block) => {
    if (done || block.type !== 'text') return block
    done = true
    const textBlock = block as { type: 'text'; text: string }
    return { ...textBlock, text: withSummaryFramePrefix(textBlock.text) } as ContentBlock
  })
}

/**
 * Checkpoint source for the durable summary node, normalized for V4 writers.
 *
 * The copy of @deepseek-ai/dsh-compaction this engine resolves to may predate
 * the host persisting the session: the plugin's peer range floors at the
 * 0.1.5 line, whose compactCheckpointSource() still emits the retired V3
 * wrapper shape { kind: 'plugin', plugin: 'compact' }. A DSH ≥0.1.7 v4
 * persistence writer rejects that shape in producer-kind admission ("format
 * v4 message requires a producer-owned source kind") and the WHOLE write batch
 * wedges in memory — every later event piles behind the poison row until
 * restart (issue #181; #165 fixed our own writers but not this host-supplied
 * one). Normalize exactly that legacy shape when the session is persisted at
 * format v4 — header.version decides which writer encodes the row, not which
 * package resolved — and pass everything else through verbatim: older hosts
 * still speak the wrapper, and newer dsh-compaction copies already emit the
 * producer kind.
 *
 * Removal gate: delete once the peer floor moves past the last
 * wrapper-emitting dsh-compaction line (or upstream retires the shape there).
 *
 * Reachability is line-dependent, and so is its coverage: each dsh-compaction
 * line derives its `CompactionCheckpointSource` type from its OWN marker
 * constant, so the wrapper variant is present in the 0.1.5-line types (whose
 * `compactCheckpointSource()` really does emit it) and absent from the 0.2.0-line
 * ones (marker `{ kind: 'compact-checkpoint' }`). On the 0.2.0 baseline the
 * rewrite below is therefore unreachable — and untypeable if written as a plain
 * `source.kind === 'plugin'` comparison (TS2367 against a literal kind) — which is
 * why the two identifying fields are read through a structural view and the
 * normalized object is rebuilt from the fields both lines share.
 */
export function checkpointSourceFor(
  session: Pick<Session, 'header'>,
  compactionId: CompactionId,
  sourceCommandId?: CommandId,
) {
  const source = compactCheckpointSource(compactionId, sourceCommandId)
  // Structural probe: never compare against `source.kind` directly (see above).
  const shape: { readonly kind?: string; readonly plugin?: string } = source
  if (shape.kind !== 'plugin' || shape.plugin !== 'compact') return source
  // header.version is typed as a per-line literal (3 on the devDep line); widen
  // through Number so this comparison compiles against both type lines.
  if (Number(session.header.version) < 4) return source
  // Rebuild from the known fields instead of dropping `kind`/`plugin` out of a
  // spread: the wrapper's own `plugin` member is exactly what a v4 writer
  // rejects, and rebuilding keeps `compactionId`/`sourceCommandId` typed by the
  // resolved copy rather than widened.
  const { compactionId: id, sourceCommandId: commandId } = source
  return Object.freeze({
    kind: 'compact-checkpoint' as const,
    compactionId: id,
    ...(commandId === undefined ? {} : { sourceCommandId: commandId }),
  })
}

/**
 * Run one durable compression transaction. Throws on invalid state; on success
 * the four events are in the log and the surface has one summary node.
 */
export function runCompactionTransaction(
  session: Session,
  input: CompactionTransactionInput,
): { compactionId: string; seqs: number[] } {
  assertNoActiveCompaction(sessionEventsOf(session))
  const turn = findOpenTurn(sessionEventsOf(session))
  const compactionId = CompactionId(randomUUID())
  const seqs: number[] = []

  // Fail fast on an unresolvable range BEFORE writing any durable event. If we
  // let the host's surfaceOp replace throw below, we would first have recorded
  // compaction/start and compaction/summary and then leave a dangling start
  // (poisoning every later compress call) plus an orphan summary in the ledger.
  // Validating the edges up front keeps a bad range a clean, zero-write no-op.
  // Positional order only (see resolveSurfaceRange's header note): the
  // value check `start > end` rejected legal positionally-ascending spans on a
  // locally non-monotonic surface and would have made every durable write there
  // impossible. An edge missing from the SURFACE (but present in the log) is
  // still caught by the isExactSurfaceSpan positional comparison below.
  if (session.surface.nodes.indexOf(input.start as SurfaceSeq) > session.surface.nodes.indexOf(input.end as SurfaceSeq)) {
    throw new Error(`billion-context-dsh: reversed range ${input.start}..${input.end}`)
  }
  if (eventAtOf(session, input.start) === undefined || eventAtOf(session, input.end) === undefined) {
    const failedEdge = eventAtOf(session, input.start) === undefined ? input.start : input.end
    throw new Error(
      `billion-context-dsh: seq ${input.start}..${input.end} not in the current surface — `
      + `edge seq ${failedEdge} is not in this session's log. `
      + 'Surface seqs are sparse message nodes (only user/message, assistant/message, '
      + 'tool/result events); consult acp_status for the current surface range',
    )
  }
  // The log-presence check above passes for edges an EARLIER transaction already
  // shadowed (the append-only log keeps them forever), so it cannot stop a
  // duplicate/stale span. The readers' load-time invariant demands more: the
  // declared shadowedSeqs must equal the CURRENT surface slice positionally.
  // Enforce it here, before any durable event exists, so a stale span fails as
  // a clean zero-write error instead of leaving a dead transaction that bricks
  // the whole session log (issue #201).
  if (!isExactSurfaceSpan(session, input.start, input.end, input.shadowedSeqs)) {
    throw new Error(
      `billion-context-dsh: seq ${input.start}..${input.end} is not an exact current surface span — `
      + 'its edges are no longer on the surface or the declared shadowedSeqs do not match the live slice. '
      + 'Nothing was written; consult acp_status for the current surface range',
    )
  }

  try {
    // DSH 0.3.0: `append` takes a LIST of `[type, data, opts?]` tuples and returns
    // the committed events. One tuple here, so the single event is `[0]`.
    seqs.push(session.append([['compaction/start', { compactionId, turn }]])[0]!.seq)
    // The six tier/lineage fields ride in the admitted optional `rawOutput`
    // member (namespaced JSON via encodeAcpBlockLedger), NOT as top-level
    // members: the frozen released-v0 reader rejects any non-admitted member and
    // would brick the log on host upgrade (issue #141). See src/block-ledger.ts.
    const ledgerPayload: AcpBlockLedgerPayload = {
      tier: input.tier ?? 1,
      ...(input.kernelBlockId === undefined ? {} : { kernelBlockId: input.kernelBlockId }),
      ...(input.topic === undefined ? {} : { topic: input.topic }),
      ...(input.parentBlockIds === undefined || input.parentBlockIds.length === 0
        ? {}
        : { parentBlockIds: [...input.parentBlockIds] }),
      ...(input.directMessageIds === undefined ? {} : { directMessageIds: [...input.directMessageIds] }),
      ...(input.effectiveMessageIds === undefined ? {} : { effectiveMessageIds: [...input.effectiveMessageIds] }),
      ...(input.verifiedReadings === undefined || input.verifiedReadings.length === 0
        ? {}
        : { verifiedReadings: [...input.verifiedReadings] }),
    }
    // B1: frame the model-written summary ONCE at creation and write the SAME framed
    // blocks to both the durable compaction/summary event and the checkpoint node
    // below — log readers (search, acp_status, ledger) must never see different text
    // than what the model sees in context (review item: prefix/raw mismatch). The
    // engine-written emergency overflow marker opts out (`framed: false`): it is
    // not model-written, so the provenance prefix would mislabel it.
    // Engine-written summaries (the overflow marker) stay unframed because
    // `withSummaryFramePrefix` recognizes them by content — one rule shared with
    // the projection net in src/messages.ts, so what the model sees and what the
    // recall's block header reads back are the same bytes.
    const framedSummary = prefixSummaryBlocks(input.summary)
    seqs.push(session.append([['compaction/summary', {
      compactionId,
      summary: framedSummary,
      shadowedRange: { start: input.start, end: input.end },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount: input.shadowedTokenCount,
      provider: input.provider,
      model: input.model,
      rawOutput: encodeAcpBlockLedger(ledgerPayload),
    } as CompactionSummaryData]])[0]!.seq)

    // The checkpoint node carries the SAME framed blocks as the compaction/summary
    // event (see above); projection-time framing in messages.ts stays as an
    // idempotent safety net for legacy blocks written before this feature.
    const message = createUserMessage({
      content: framedSummary,
      // Normalized for v4 writers when the resolved dsh-compaction copy still
      // emits the retired wrapper shape (issue #181); verbatim otherwise.
      source: checkpointSourceFor(session, compactionId, input.sourceCommandId),
    })
    // The replace op MUST use the 0.1.5 field names: dsh-session's validator
    // accepts exactly { op, startSeq, endSeq } (exactly three keys) and rejects
    // the pre-0.1.5 { op, start, end } dialect with "invalid replace surfaceOp"
    // (issue #136). Both validators force exactly-three-keys, so a single
    // dialect is the only option — hence the peer floor at 0.1.5-alpha.1.
    seqs.push(session.append([['user/message', message, {
      surfaceOp: { op: 'replace', startSeq: input.start as SurfaceSeq, endSeq: input.end as SurfaceSeq },
      sourceEventSeqs: [...input.shadowedSeqs] as SurfaceSeq[],
    }]])[0]!.seq)

    seqs.push(session.append([['compaction/end', { compactionId, turn }]])[0]!.seq)
  } catch (error) {
    // Backstop: if any append AFTER compaction/start throws (the host rejects
    // the surfaceOp replace for a reason we did not pre-validate, the summary
    // serialization fails, …), write a compensating compaction/end so the
    // durable log never holds a dangling start that would block every later
    // compress call. A leftover compaction/summary with no applied replace is
    // surfaced as an orphan ledger block, which is preferable to a hard
    // permanent block.
    try {
      session.append([['compaction/end', { compactionId, turn }]])
    } catch (compensateError) {
      // The durable log may now hold a dangling compaction/start; the next
      // assertNoActiveCompaction call heals it. Never mask the original error.
      console.warn('billion-context-dsh: failed to write a compensating compaction/end', compensateError)
    }
    throw error
  }
  return { compactionId, seqs }
}

/**
 * One pass over the log: compactionId → seq of its checkpoint summary node
 * (first checkpoint wins, matching the old per-block linear scan). Replaces
 * the B full-log scans per rebuild that made the ledger O(B·N) (issue #133:
 * (B+1) rebuilds per search × B scans × N events ≈ 5.8B iterations at
 * B=190, N=160K).
 */
function summarySeqIndex(events: readonly SessionEvent[]): Map<string, number> {
  const index = new Map<string, number>()
  for (const event of events) {
    if (event.type !== 'user/message') continue
    // Both host checkpoint shapes (issue #168) — the shared extractor keeps
    // this index and the classifier from drifting apart.
    const compactionId = checkpointCompactionIdOf(event)
    if (compactionId !== null && !index.has(compactionId)) index.set(compactionId, event.seq)
  }
  return index
}

// Memoized on the append-only snapshot array (stable until the next append,
// see sessionEventsOf): identity+length never goes stale; avoids the (B+1)
// full rebuilds per search (#109/#133).
const blockLedgerCache = new WeakMap<readonly SessionEvent[], { len: number; ledger: AcpBlockLedgerEntry[] }>()

/** Rebuild the block ledger from the durable log (no kernel state needed). */
export function rebuildBlockLedger(events: readonly SessionEvent[]): AcpBlockLedgerEntry[] {
  const cached = blockLedgerCache.get(events)
  if (cached !== undefined && cached.len === events.length) return cached.ledger
  const summarySeqs = summarySeqIndex(events)
  const ledger: AcpBlockLedgerEntry[] = []
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue
    const data = readCompactionSummary(event)
    // Blocks written before the token-accounting fix carry shadowedTokenCount
    // 0; backfill from the shadowed originals still in the log so acp_status
    // reports real reclaimed tokens.
    let shadowedTokenCount = data.shadowedTokenCount
    if (shadowedTokenCount === 0) {
      shadowedTokenCount = 0
      for (const seq of data.shadowedSeqs) {
        const original = events[seq]
        if (original !== undefined) shadowedTokenCount += defaultCountTokens(extractEventText(original))
      }
    }
    // Block-ledger fields: prefer the rawOutput-embedded payload (post-fix
    // writers + normalizer-recovered files); fall back to the legacy top-level
    // members written by pre-fix engines onto v3 logs (which are not bricked) so
    // in-flight sessions keep their tier/lineage across the upgrade.
    // decodeAcpBlockLedger never throws and returns {} when no valid payload is present.
    const embedded = decodeAcpBlockLedger(data.rawOutput)
    const tier: 1 | 2 | 3 = embedded.tier ?? (data.tier === 2 || data.tier === 3 ? data.tier : 1)
    const parentBlockIds: string[] = embedded.parentBlockIds
      ? [...embedded.parentBlockIds]
      : (Array.isArray(data.parentBlockIds) ? [...data.parentBlockIds] : [])
    const directMessageIds: string[] | undefined = embedded.directMessageIds
      ? [...embedded.directMessageIds]
      : (Array.isArray(data.directMessageIds) ? [...data.directMessageIds] : undefined)
    const effectiveMessageIds: string[] | undefined = embedded.effectiveMessageIds
      ? [...embedded.effectiveMessageIds]
      : (Array.isArray(data.effectiveMessageIds) ? [...data.effectiveMessageIds] : undefined)
    const topic: string | undefined = embedded.topic ?? (typeof data.topic === 'string' ? data.topic : undefined)
    const kernelBlockId: string | undefined = embedded.kernelBlockId
      ?? (typeof data.kernelBlockId === 'string' ? data.kernelBlockId : undefined)
    const verifiedReadings: string[] | undefined = embedded.verifiedReadings
      ? [...embedded.verifiedReadings]
      : (Array.isArray(data.verifiedReadings) ? [...data.verifiedReadings] : undefined)
    const summaryText = retireToolNamesInEngineText(extractText(data.summary))
    // A foreign backend's block must not join the `bN` namespace (see the
    // `native` doc above). Three proofs, all required: no ACP kernel id, no
    // engine-authored provenance, and an LLM call stamped on the event — the
    // basic backend summarizes through the model, this engine never does.
    const native = kernelBlockId === undefined
      && !isEngineAuthoredSummary(summaryText)
      && ((data as { llmStreamCall?: unknown }).llmStreamCall !== undefined
        || (data as { usage?: unknown }).usage !== undefined)
    const summarySeq = summarySeqs.get(data.compactionId) ?? null
    ledger.push({
      blockId: data.compactionId,
      summary: summaryText,
      ...(topic === undefined ? {} : { topic }),
      shadowedSeqs: [...data.shadowedSeqs],
      shadowedTokenCount,
      tier,
      parentBlockIds,
      ...(kernelBlockId === undefined ? {} : { kernelBlockId }),
      ...(summarySeq === null ? {} : { summarySeq }),
      ...(directMessageIds === undefined ? {} : { directMessageIds }),
      ...(effectiveMessageIds === undefined ? {} : { effectiveMessageIds }),
      ...(verifiedReadings === undefined ? {} : { verifiedReadings }),
      ...(native ? { native: true } : {}),
      createdAt: event.time,
    })
  }
  blockLedgerCache.set(events, { len: events.length, ledger })
  return ledger
}

/** One self-computed compressible span of the current surface. */
export interface SeqCompressibleRange {
  readonly start: number
  readonly end: number
  readonly count: number
  readonly tokens: number
  /**
   * The span's TEXT length in characters — exact, not an estimate. Every token
   * figure here comes from `defaultCountTokens`, whose CJK bias is large enough
   * (measured 2026-12-10: provider billed 0.69× our count on a Chinese session)
   * that the model needs one number it can trust. Priced only for text: media
   * blocks carry structural prices, not characters.
   */
  readonly chars: number
  /** Share of messages that are tool messages (tool-call or tool-result), 0-100 — kernel `toolPct` parity. */
  readonly toolPct: number
  /**
   * Tool-call names in this run, most-called first, capped at `TOOL_NAME_LIMIT` (A-3).
   * A cheap fingerprint of what the stretch actually did — the ONLY content signal
   * a model gets when `condense` elects the span for it (A-1), so the summary it
   * writes is not blind.
   */
  readonly tools: ReadonlyArray<{ readonly name: string; readonly count: number }>
  /** Image blocks reachable inside the span (directly or through a tool result). */
  readonly images: number
  /** File blocks reachable inside the span. */
  readonly files: number
  /**
   * Tokens that stay visible when this row is folded (`live surface − span + what the
   * host re-injects`). With a fold floor configured, a row leaving LESS than that floor
   * is `belowFloor`: folding it strands the model in the shallow-working-set regime
   * where the paper's open-weight models collapsed (Appendix D).
   */
  readonly liveAfterFoldTokens: number
  /** True when `floorTokens` is configured and this row would land under it. */
  readonly belowFloor: boolean
  /**
   * Tool results inside the span whose overflow the host spilled to a FILE.
   * The bytes are already out of the context and still readable from disk, so
   * this span is recoverable after folding — the strongest fold-safety signal
   * the surface has (see spillPathsOfEvent, src/messages.ts).
   */
  readonly spills: number
  /**
   * Tokens the NEXT request must re-prefill ONCE after this replace lands.
   *
   * Everything AFTER the rewrite point and NOTHING else — the fixed request head
   * (system prompt, tool registry) sits BEFORE every rewrite point, so it is
   * outside this price and adding the paired overhead double-counted it (rule 3 B1).
   * Measured 2026-11-15 on the live host with a
   * real condense: prompt 125,665, reused 31,378 — the slot reuses the prompt
   * prefix only up to where the replace landed, and 31,378 is NOT a multiple of
   * the 2^14 KV block. (The earlier rule, written from 2026-11-14 data where
   * reused happened to read 16384/32768 three times, claimed a constant reuse
   * floor and priced 33,722 for a fold that actually re-prefilled 94,287 — a
   * 2.8x under-quote.)
   *
   * So the rewrite point IS a lever: a fold EARLIER in the surface re-prefills
   * more. Folding a span still removes those bytes from EVERY later request,
   * which is the saving side. The note the model writes is extra and resident on
   * every later request. See AGENTS.md rule 3.
   */
  readonly foldCostTokens: number
  /**
   * Bytes the host puts BACK on the surface when this fold removes an injected row
   * (the instruction baseline or the skill catalog). Charged on BOTH sides of the
   * trade: it lands inside the one-time re-prefill AND it is not a saving — measured
   * live 2026-11-28, where a batch quoted `re-prefill ~49,341t / folded ~71,244t` and
   * the first post-fold request re-prefilled **116,731**. Every row of the table is
   * priced through the same `reinjectWithin` the explicit-span guard uses (rule 3).
   */
  readonly reinjectTokens: number
  /** `tokens − reinjectTokens` — what every LATER request stops paying. */
  readonly netSavingTokens: number
  /** `foldCostTokens / netSavingTokens`; `Infinity` when the net saving is zero. */
  readonly paybackRequests: number
}

/**
 * Per-seq provider-anchored price for non-text blocks (see `mediaPriceViaMeter`
 * in host-tokens.ts). A callback, not a map, so a media-free session never pays
 * for a meter measurement: the range walk only asks about seqs it already knows
 * carry an image/file block.
 */
export type MediaPriceOf = (seq: number) => number

/**
 * How many distinct tool names a range row carries (A-3). A stretch that called
 * twelve tools is described by its top five — the tail is noise, and every name
 * rides EVERY later request.
 */
export const TOOL_NAME_LIMIT = 5

/**
 * One KV block on THIS engine, measured 2026-11-14 as a recurring `reused` value.
 * It is used ONLY as the working-set floor ceiling below. Measured 2026-11-15
 * (reused 31,378 after a fold) post-fold reuse is the rewrite point's offset and
 * is NOT block-aligned, so nothing subtracts this from a fold price any more.
 */
export const KV_BLOCK_TOKENS = 16384

/**
 * How much of the window must stay LIVE after a fold.
 *
 * arXiv 2611.05306 Appendix D, the open-weight band: at a 16K/12K regime the
 * same tasks fell Qwen 3 Coder Next 53.0 → 3.6, Gemma 4 31B 65.2 → 58.0,
 * Step 3.7 Flash 70.0 → 56.6, and EVERY model lost — the diagnosis is not the
 * summary quality but "not enough room to make progress between compactions".
 * This machine is exactly that class (open weights, verbose trajectories, one
 * KV slot), so a fold that leaves a shallow working set is the failure mode the
 * paper measured. The floor costs nothing per fold — it only forbids folding the
 * widest rows — and buys the headroom the paper says open-weight models need.
 * Fraction of the effective window; 0 disables.
 */
export const DEFAULT_FOLD_FLOOR_PCT = 0.15

/**
 * Smallest stretch a condense may fold: the smallest span that can carry a handoff note
 * this host's models actually write inside the note-weight cap — `900 / 0.35`, rounded up
 * (2572; 2026-11-27: `TYPICAL_HANDOFF_NOTE_TOKENS` re-raised to 900 under the
 * information-first doctrine — see src/condense-note.ts for the 2026-11-27 note).
 * Moved here so the NUDGE can test the same number without importing the tool
 * layer (tools.ts imports nudge.ts, so the reverse import would be a cycle). The two
 * factors must stay equal to `TYPICAL_HANDOFF_NOTE_TOKENS` / `MAX_NOTE_WEIGHT_RATIO` in
 * src/condense-note.ts — a test pins that equality so the pair cannot drift.
 *
 * F13 (cross-review 2026-11-25, accepted residual window): a span between
 * 2572 and 11429 tokens can clear this election floor and then still be refused
 * by the write-time gates — the weight gate (note > 35% of the span) bites up
 * to `MAX_HANDOFF_NOTE_TOKENS / MAX_NOTE_WEIGHT_RATIO` = 4000/0.35 ≈ 11429t,
 * above which the absolute note ceiling (4000t) keeps the ratio inside the cap
 * instead. Accepting this window: the election floor must stay derivable from a
 * NOTE-SIZE assumption (the weight gate's own arithmetic needs it), and a floor
 * high enough to close the window entirely would also lock out spans a note CAN
 * carry. The refusal names the compliant escape (an explicit `content` range),
 * so the window costs one wasted condense turn, not a dead end.
 */
export const MIN_CONDENSE_SPAN_TOKENS = Math.ceil(900 / 0.35)

/**
 * The floor is a GUARD, not an aspiration: it only bites when there was room
 * to keep. A surface already smaller than the floor cannot satisfy it through any
 * fold, so guarding there rejects every compress on a short session instead of
 * protecting a working set (a `?? 0` slip turning every range into belowFloor is
 * the footgun this predicate exists to close).
 *
 * What it compares is the WHOLE visible surface — injected instruction copies, the
 * skill catalog, block summaries and the new note included. A fold only removes bytes
 * the model can no longer see, and everything that stays visible still occupies the
 * next request, so a surface left standing with 100K of summaries and 3K of
 * conversation is not "above the floor" in any useful sense. Comparing only the rows
 * `classifySurfaceEvent` calls `real` made exactly that state look safe: a session
 * whose real conversation had already been folded away kept passing the floor, the
 * engine's own range rows (priced against the whole surface) recommended spans the
 * executor then refused, and the only shape left open was the cross-barrier
 * distillation — the most expensive rewrite point available (2026-11-29 ruling).
 */
export function belowSurfaceFloor(totalTokens: number, liveAfterTokens: number, floor?: number): boolean {
  return floor !== undefined && floor > 0 && totalTokens > floor && liveAfterTokens < floor
}

/**
 * The floor test in ONE caliber — the bug this closes (live, session fc05162d,
 * 2026-12-11).
 *
 * `floorTokens` is a PROVIDER-caliber amount: it is derived from
 * `modelContextLimit`, which is the provider's own window, times `foldFloorPct`.
 * Every surface figure here (`surfaceSuffixTokens`, `liveAfterTokens`) is OUR
 * local `defaultCountTokens` estimate. Comparing them directly means the guard
 * silently scales with the tokenizer gap: on a Chinese session the provider
 * billed ×2.00 what the estimator counted, so a 16,384 provider floor became a
 * 32,768 provider demand — exactly twice the arithmetic the paper's 16K ceiling
 * was chosen to mean — and a condense that would have left 29,502 provider
 * tokens standing was refused for sitting under a floor it actually cleared.
 * The refusal copy then printed the floor THROUGH the same ratio, so the two
 * numbers looked like one caliber and the arithmetic read as correct.
 *
 * Convert the floor into the local caliber once, here, and keep every caller in
 * the local unit it already prices in (`foldSpanPricing`'s contract: "internally
 * everything stays local; only the printed figure converts"). `billedRatioOf`
 * is the GATE ratio (floored at `MIN_TOKENIZER_INFLATION`), not the display one:
 * a safety guard must never assume the provider bills less than we estimate.
 */
export function belowSurfaceFloorFor(
  session: Session,
  totalLocal: number,
  liveAfterLocal: number,
  floor?: number,
): boolean {
  if (floor === undefined || floor <= 0) return false
  const ratio = billedRatioOf(session)
  const floorLocal = ratio > 0 ? Math.round(floor / ratio) : floor
  return belowSurfaceFloor(totalLocal, liveAfterLocal, floorLocal)
}

/**
 * Price an EXPLICIT span with the same implementation the range table uses
 * (`surfaceSuffixTokens` through the identical `nodePriceOf`), so the guard on a
 * model-named range cannot disagree with the `below floor` mark on an offered row
 * (rule 3: one price implementation). Returns belowFloor:false when no floor is
 * configured — never a false reject on a `?? 0` slip.
 */
export function foldSpanPricing(
  session: Session,
  startSeq: number,
  endSeq: number,
  pricing?: FoldPricing,
  /**
   * Tokens the fold ADDS back (the handoff note, engine-written marker summary).
   * Charged into the CAPACITY figure only — a note is not working memory, so it
   * never helps the floor comparison (a review pass).
   */
  noteTokens = 0,
): {
  readonly spanTokens: number
  readonly liveAfterTokens: number
  readonly belowFloor: boolean
  /**
   * What ONE fold re-prefills: everything AFTER the span's end, PLUS whatever the
   * host puts back on the surface because the fold removed an injected row
   * ({@link reinjectAllowanceOf}).
   */
  readonly foldCostTokens: number
  readonly reinjectTokens: number
  /**
   * What every LATER request actually stops paying: the folded volume minus what the
   * host puts back. `folded` alone over-quotes the saving by exactly the re-injected
   * copy, which is the denominator bug that makes a fold look repaid in one request
   * when it never repays (an earlier pass P2).
   */
  readonly netSavingTokens: number
  /** `foldCostTokens / netSavingTokens`; `Infinity` when the fold saves nothing net. */
  readonly paybackRequests: number
  /**
   * How much of the post-fold remainder is REAL conversation — a DIAGNOSTIC, it gates
   * nothing. The floor is judged on the CAPACITY figure (`liveAfterTokens`, injected rows
   * included), per the ruling "the fold floor reads the WHOLE visible surface"; this field
   * only surfaces a mostly-injected fold's stranded real context in the record (a 60K skill
   * catalog can satisfy `liveAfterTokens` while the real conversation is gone).
   */
  readonly workingSetTokens: number
  /** The NON-injected surface total — DIAGNOSTIC; `belowFloor` is taken against the CAPACITY `total`. */
  readonly workingSetTotal: number
} {
  const nodes = session.surface.nodes
  const suffix = surfaceSuffixTokens(session)
  const wsSuffix = workingSetSuffixTokens(session)
  const total = suffix[0] ?? 0
  const workingSetTotal = wsSuffix[0] ?? 0
  const from = (nodes as readonly number[]).indexOf(startSeq)
  const to = (nodes as readonly number[]).indexOf(endSeq)
  if (from < 0 || to < from) {
    return {
      spanTokens: 0,
      liveAfterTokens: total,
      belowFloor: false,
      foldCostTokens: 0,
      reinjectTokens: 0,
      netSavingTokens: 0,
      paybackRequests: Number.POSITIVE_INFINITY,
      workingSetTokens: workingSetTotal,
      workingSetTotal,
    }
  }
  const spanTokens = Math.max(0, total - (suffix[to + 1] ?? 0) + (suffix[from]! - total))
  const reinjectTokens = reinjectWithin(session, from, to)
  // CAPACITY caliber: everything that still occupies a later request, injected rows
  // and the new note included. This is the figure the overflow fit projects against.
  const liveAfterTokens = Math.max(0, total - spanTokens + reinjectTokens + noteTokens)
  // WORKING-SET caliber: what is left that is real conversation. A fold of mostly
  // injected bytes leaves this near zero even when liveAfterTokens looks generous
  // (a review pass), and that is exactly the shallow-working-set failure.
  const foldedReal = Math.max(0, (wsSuffix[from] ?? 0) - (wsSuffix[to + 1] ?? 0))
  const workingSetTokens = Math.max(0, workingSetTotal - foldedReal)
  const floor = pricing?.floorTokens
  const foldCostTokens = (suffix[to + 1] ?? 0) + reinjectTokens
  const netSavingTokens = Math.max(0, spanTokens - reinjectTokens)
  return {
    spanTokens,
    liveAfterTokens,
    // The floor is judged on the CAPACITY figure — the same quantity the range rows
    // and the fold plan are priced with. `workingSetTokens` stays on the record as a
    // diagnostic of how much of that is real conversation; it gates nothing.
    belowFloor: belowSurfaceFloorFor(session, total, liveAfterTokens, floor),
    foldCostTokens,
    reinjectTokens,
    netSavingTokens,
    paybackRequests: netSavingTokens > 0 ? foldCostTokens / netSavingTokens : Number.POSITIVE_INFINITY,
    workingSetTokens,
    workingSetTotal,
  }
}

/**
 * A PRE-fold pricing snapshot for a multi-span batch (an earlier pass R1).
 *
 * `foldSpanPricing` is correct for one range because the surface does not move
 * while it is priced. A batch is not: the write loop lands a durable `replace`
 * per range, so every later range is priced against a surface the EARLIER fold
 * already shrank. Summing those per-range costs double-charges the stretch
 * between the spans and charges a rewrite point the batch never pays.
 *
 * Measured 2026-11-28 on this host: one call whose range was split around a
 * protected line landed two blocks priced `~57,857t` + `~4,095t` and reported
 * `Fold cost: ~137,166t` on a later two-span batch, while a single request
 * after a two-block fold billed `prompt 158,750 / reused 106,571` ⇒ **52,179**
 * tokens actually re-prefilled. One rewrite point pays one re-prefill; a batch
 * has ONE earliest rewrite point and everything after it is re-read once.
 *
 * Snapshot the surface BEFORE the first write, collect the landed spans, then
 * price once through {@link foldBatchCost}.
 */
export interface FoldBatchSnapshot {
  readonly nodes: readonly number[]
  readonly suffix: readonly number[]
  readonly total: number
}

export function foldBatchSnapshot(session: Session, mediaPriceOf?: MediaPriceOf): FoldBatchSnapshot {
  // COPY the node array: a durable `replace` can splice it in place (same array
  // object, same length, swapped interior nodes — the exact case rule 14's
  // replaceGeneration key exists for), and a snapshot that aliases the live
  // array would silently report the POST-fold surface mid-batch.
  const nodes = [...session.surface.nodes]
  const suffix = [...surfaceSuffixTokens(session, mediaPriceOf)]
  return { nodes, suffix, total: suffix[0] ?? 0 }
}

/**
 * The one-time re-prefill of a WHOLE batch, priced from its EARLIEST rewrite point.
 *
 * Everything after the earliest span's start is re-read once — which already
 * includes the stretch between spans and the later ranges — so the bytes those
 * later ranges folded must come back out of it (`folded`), and the rows the host
 * re-injects afterwards are not a saving and must go back in (`reinjectTokens`).
 * A single span degenerates to the per-range formula exactly:
 * `suffix[earliest] − spanTokens === suffix[end + 1]`.
 *
 * `noteTokens` is deliberately NOT part of the re-prefill (it is reported
 * separately as resident cost, matching the `condense` result line).
 */
export function foldBatchCost(
  snapshot: FoldBatchSnapshot,
  spans: readonly { readonly startSeq: number; readonly spanTokens: number }[],
  reinjectTokens: number,
): {
  readonly foldCostTokens: number
  readonly reinjectTokens: number
  readonly foldedTokens: number
  readonly netSavingTokens: number
  readonly paybackRequests: number
} {
  const indices = spans
    .map((span) => snapshot.nodes.indexOf(span.startSeq))
    .filter((index) => index >= 0)
  const foldedTokens = spans.reduce((sum, span) => sum + Math.max(0, span.spanTokens), 0)
  if (indices.length === 0) {
    return {
      foldCostTokens: snapshot.total + reinjectTokens,
      reinjectTokens,
      foldedTokens,
      netSavingTokens: Math.max(0, foldedTokens - reinjectTokens),
      paybackRequests: Number.POSITIVE_INFINITY,
    }
  }
  const earliest = Math.min(...indices)
  const base = Math.max(0, (snapshot.suffix[earliest] ?? 0) - foldedTokens)
  const foldCostTokens = base + reinjectTokens
  const netSavingTokens = Math.max(0, foldedTokens - reinjectTokens)
  return {
    foldCostTokens,
    reinjectTokens,
    foldedTokens,
    netSavingTokens,
    paybackRequests: netSavingTokens > 0 ? foldCostTokens / netSavingTokens : Number.POSITIVE_INFINITY,
  }
}

/**
 * The re-injectable rows of the CURRENT surface, keyed by the host's OWN dedup identity and
 * cached on the node array exactly like `suffixCache` (rule 14). The range table and the
 * condense election price hundreds of candidate geometries over ONE surface, so the map is
 * built once per surface revision and every geometry reads it (rule 3 keeps every form
 * pricing through the same `nodePriceOf`).
 */
interface InjectedPrices {
  /**
   * Per identity, the LAST injected row on the surface — the copy the host treats as
   * CURRENT. A fold that removes only a SUPERSEDED copy triggers no re-injection at all
   * (a review pass, gemini Q1 + ds Q1: the trigger is "a `baseline:true` row matching
   * the workspace identity exists" / "a visible catalog row exists", so deleting a stale
   * copy leaves the newest one standing and nothing is re-sent), so the allowance must be
   * charged by identity against THIS row, never against every injected row in the span.
   *
   * Identity is the host's own key: `source.baselineIdentity` (the projectRoot/marker/
   * byte-budget triple the instructions plugin writes) per baseline scope, and one
   * `skill-catalog` bucket — the host re-sends at most one catalog per session, however
   * many copies a fold removes.
   */
  readonly current: Map<string, { index: number; seq: number; price: number }>
}
const injectedCache = new WeakMap<
  ReadonlyArray<number>,
  {
    len: number
    lastSeq: number
    generation: number
    /** Same reason `suffixCache` keys on its price callback: the nudge resolver and the
     *  emergency resolver price the SAME unchanged surface with different media meters. */
    mediaPriceOf?: MediaPriceOf
    injected: InjectedPrices
  }
>()

function injectedPricesOf(session: Session, mediaPriceOf?: MediaPriceOf): InjectedPrices {
  const nodes = session.surface.nodes
  const cached = injectedCache.get(nodes)
  const lastSeq = nodes.length > 0 ? (nodes[nodes.length - 1] as number) : 0
  if (cached !== undefined
    && cached.len === nodes.length
    && cached.lastSeq === lastSeq
    && cached.generation === session.surface.replaceGeneration
    && cached.mediaPriceOf === mediaPriceOf) return cached.injected
  const current = new Map<string, { index: number; seq: number; price: number }>()
  nodes.forEach((seqRaw, index) => {
    const seq = seqRaw as number
    const event = eventAtOf(session, seq)
    if (event === undefined) return
    const source = (event.data as { source?: { baseline?: unknown; baselineIdentity?: unknown } } | undefined)?.source
    if (isSkillCatalogRow(event)) {
      // Node order is seq order, so the last write per identity is the newest row.
      current.set('skill-catalog', { index, seq, price: nodePriceOf(event, seq, mediaPriceOf) })
      return
    }
    if (isAgentInstructionsRow(event) && source?.baseline === true) {
      const key = 'baseline:' + String(source.baselineIdentity ?? '')
      current.set(key, { index, seq, price: nodePriceOf(event, seq, mediaPriceOf) })
    }
  })
  const injected: InjectedPrices = { current }
  injectedCache.set(nodes, {
    len: nodes.length,
    lastSeq,
    generation: session.surface.replaceGeneration,
    mediaPriceOf,
    injected,
  })
  return injected
}

/**
 * Tokens the host will put BACK on the surface after a fold that removes an
 * injected row — the part of the re-prefill the pre-fold surface cannot show.
 *
 * Measured live (session d54e3af1, 2026-11-28): a condense batch quoted
 * `re-prefill ~49,341t / folded ~71,244t`, while the first post-fold request
 * billed prompt 135,952 with `cached` 19,221 ⇒ **116,731** tokens re-prefilled.
 * The folded 71,244 was 65,577 instruction/skill-catalog rows (five rows, each
 * ~16.2K tokens locally), and the host re-injected the baseline plus the catalog
 * straight afterwards (seq 3079 + 3081). Those bytes are not a saving and they
 * land AFTER the rewrite point, so every later request pays them: counting them
 * as folded over-quoted the saving AND under-quoted the cost, which is why the
 * two errors pointed in opposite directions.
 *
 * The host's own triggers, read from its source — they are NOT our guard's "newest row per
 * scope" rule, and they decide WHICH copy a fold has to pay for:
 * - `@deepseek-ai/dsh-agent-instructions`: `visibleBaselineSource(agent, authorityMessages)`
 *   plus the branch that consumes it — no visible
 *   row with `baseline: true` matching the workspace identity ⇒ load and inject the WHOLE
 *   baseline again. The trigger is "no visible row EXISTS", so deleting a copy that the
 *   newest copy has already SUPERSEDED re-injects NOTHING — charging every injected row in
 *   the span penalized both sides of the trade for bytes the host never re-sends
 *   (a review pass, gemini Q1 + ds Q1).
 * - `@deepseek-ai/dsh-tool-skill`: `catalogHistory(agent)` and its
 *   `history.visibleDigest !== digest`
 *   ⇒ re-render the catalog. Removing the LAST visible catalog row re-renders it; removing
 *   an older duplicate leaves the digest matched and re-sends nothing.
 *
 * One copy per identity is charged (the newest row, never a sum over copies): the host
 * re-injects one baseline per scope and one catalog per session, however many copies the
 * fold removed. Priced through the SAME `nodePriceOf` as the suffix walk, so the two
 * columns of a row cannot drift (rule 3).
 *
 * Re-inject allowance for a span given as SURFACE INDEXES, charged per IDENTITY: the
 * identity's CURRENT row (the newest one on the surface) must sit inside the span, because
 * only removing THAT copy makes the host put one back (a review pass — folding a
 * SUPERSEDED copy re-injects nothing, and charging it penalized both sides of the trade).
 */
export function reinjectWithin(
  session: Session,
  fromIndex: number,
  toIndex: number,
  mediaPriceOf?: MediaPriceOf,
): number {
  if (toIndex < fromIndex) return 0
  const injected = injectedPricesOf(session, mediaPriceOf)
  return reinjectOfCurrent(injected, (entry) => entry.index >= fromIndex && entry.index <= toIndex)
}

/**
 * The same allowance for a MULTI-SPAN batch, charged per identity ONCE.
 *
 * The host injects one copy per identity per fold, so a batch whose spans each contain a
 * copy must not pay twice (a review pass, gemini Q1.2), and an injected row sitting in a
 * gap the batch did NOT fold is irrelevant — the current copy lives in that gap, so nothing
 * is re-injected. Charging `current` by identity gets both right for free; scanning
 * `[firstStart, lastEnd]` would have charged the gap rows.
 */
export function reinjectForSpans(
  session: Session,
  spans: ReadonlyArray<{ fromIndex: number; toIndex: number }>,
  mediaPriceOf?: MediaPriceOf,
): number {
  const injected = injectedPricesOf(session, mediaPriceOf)
  return reinjectOfCurrent(injected, (entry) => spans.some(
    (span) => entry.index >= span.fromIndex && entry.index <= span.toIndex,
  ))
}

function reinjectOfCurrent(
  injected: InjectedPrices,
  covers: (entry: { index: number; seq: number; price: number }) => boolean,
): number {
  let total = 0
  for (const entry of injected.current.values()) {
    if (covers(entry)) total += entry.price
  }
  return total
}

/**
 * The same allowance in the HOST's vocabulary (`hostPriceEvent`, rule 12) — the caliber
 * a `compaction/summary` claim is written in. A fold that removes an injected row must
 * NOT claim those bytes as reclaimed: the host puts a copy straight back, so the ledger
 * would report a saving the surface keeps paying (an earlier pass P4).
 */
export function reinjectAllowanceOfHost(session: Session, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0
  const folded = new Set(seqs)
  let total = 0
  for (const entry of injectedPricesOf(session).current.values()) {
    // Only the CURRENT copy of an identity re-injects; a superseded copy inside `seqs`
    // leaves its newest row standing, so the host re-sends nothing for it.
    if (!folded.has(entry.seq)) continue
    const event = eventAtOf(session, entry.seq)
    if (event !== undefined) total += hostPriceEvent(event)
  }
  return total
}

export function reinjectAllowanceOf(session: Session, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0
  const folded = new Set(seqs)
  let total = 0
  for (const entry of injectedPricesOf(session).current.values()) {
    if (folded.has(entry.seq)) total += entry.price
  }
  return total
}

/** Fold pricing inputs, threaded as ONE object so the render chain carries one slot. */
export interface FoldPricing {
  /**
   * Fixed tokens the request carries OUTSIDE the counted surface — system prompt,
   * tool registry, injected instruction copies. Measured 2026-11-15 on the live
   * host: a fold's real re-prefill is every prompt token AFTER the rewrite point,
   * and the fixed head sits BEFORE the rewrite point — inside the reused prefix —
   * so it is NOT added to the fold price (a review pass B1). It stays in the
   * EMERGENCY fit check, which asks about the post-fold live size instead.
   */
  // requestOverheadTokens is deliberately NOT part of fold pricing: the fixed head
  // is reused by every request, so charging it per fold double-counts it (B1).
  /**
   * Minimum tokens that must remain live after the fold (window × foldFloorPct).
   * A row under it is flagged, and `condense` refuses it unless forced.
   */
  readonly floorTokens?: number
  /**
   * Ceiling on ONE fold's re-prefill, in tokens (see `foldCostTokens`). A fold
   * costs `suffix[endIndex + 1]` ONCE and then removes those bytes from every later
   * request. Retained for PRICING/PROVENANCE reporting only — M-3 (2026-11-25)
   * removed it as a GATE: the condense election is guarded by the working-set
   * floor alone (Appendix D, arXiv 2611.05306), the only gate with experimental
   * support. Unset means nothing is configured.
   */
  readonly maxFoldCostTokens?: number
}

/**
 * One node's price: the kernel's CJK-aware text count plus the media surcharge
 * when the node really carries an attachment (issue #117). ONE implementation,
 * shared by the segment walk and the rewrite-cost suffix below, so the two
 * columns of a range row can never drift apart.
 */
function nodePriceOf(
  event: NonNullable<ReturnType<typeof eventAtOf>>,
  seq: number,
  mediaPriceOf?: MediaPriceOf,
): number {
  const attachments = attachmentsOfEvent(event)
  const mediaPrice = attachments.images + attachments.files > 0
    ? (mediaPriceOf?.(seq) ?? 0) + hostMediaStructuralPrice(mediaBlocksOfEvent(event))
    : 0
  return defaultCountTokens(extractEventText(event)) + mediaPrice
}

/**
 * Characters the PROVIDER sees for one surface event — the projection's own text,
 * so a `tool-call` row's serialized `arguments` are included (they are resent on
 * every request). Media blocks contribute their deterministic placeholder only;
 * their visual cost is a token-side surcharge and is never characters.
 */
function projectedCharsOf(event: NonNullable<ReturnType<typeof eventAtOf>>): number {
  let total = 0
  for (const message of projectEvent(event)) total += message.text?.length ?? 0
  return total
}

// Suffix prices of the current surface in surface order: suffix[i] is the price
// of nodes[i..] INCLUDING nodes[i], and suffix[nodes.length] is 0. The rewrite
// cost of a span whose resolved END sits at surface index i is suffix[i + 1].
//
// Cached on the surface node array (identity + length + last seq + the REPLACE
// GENERATION + the price callback itself), mirroring the snapshot-identity caching of
// rebuildBlockLedger (rule 14): an append yields a new or longer array and a
// replace rewrites it, so every mutation path invalidates, and the O(surface)
// walk is not repeated once per row of the same nudge.
//
// The generation is the load-bearing part of the key (a review pass): a
// `surfaceOp: replace` can keep the SAME array reference, the SAME length and the
// SAME last seq while rewriting an interior node — a 1-for-1 fold of one middle
// row, or `hideSurfaceSeqs` turning one interior row into one PRUNE_NOTE tombstone
// (rule 13 writes a VISIBLE user message, so the count survives). Length plus
// lastSeq reads a clean hit there and serves stale suffix numbers, which is the
// price report and the floor guard read. `surface.replaceGeneration`
// advances on every replace, so it catches every in-place rewrite whatever the
// host does to the array; the length/lastSeq checks stay because they are cheaper
// than a stale generation read is worth arguing about. The callback stays in the
// key (a review pass S1): the nudge resolver and the emergency resolver can
// price the SAME unchanged surface, and a bare `priced` boolean served one
// callback’s media numbers to the other’s rows.
//
// Both suffix walks below share this entry shape and the freshness predicate in
// `cachedSuffixWalk` — `generation` is the load-bearing key field there, and the
// media callback sits in the entry as the value it was priced with, not as a flag.
type SuffixCacheEntry = {
  len: number
  lastSeq: number
  generation: number
  mediaPriceOf?: MediaPriceOf
  suffix: number[]
}

const suffixCache = new WeakMap<ReadonlyArray<number>, SuffixCacheEntry>()

/**
 * The one cache contract both suffix walks share (rule 14).
 *
 * `surfaceSuffixTokens` (every row) and `workingSetSuffixTokens` (only rows
 * `classifySurfaceEvent` calls `real`) differ in what they price per node, not in
 * how they decide a cached walk is still valid. Copying the predicate let the two
 * drift — a cheaper check added to one key would leave the other serving stale
 * numbers into the payback gate or the working-set floor, which no unit test sees
 * because both paths read the same fixture.
 */
function cachedSuffixWalk(
  cache: WeakMap<ReadonlyArray<number>, SuffixCacheEntry>,
  nodes: ReadonlyArray<number>,
  lastSeq: number,
  generation: number,
  mediaPriceOf: MediaPriceOf | undefined,
  priceAt: (seq: number) => number,
): number[] {
  const cached = cache.get(nodes)
  if (
    cached !== undefined &&
    cached.len === nodes.length &&
    cached.lastSeq === lastSeq &&
    cached.generation === generation &&
    cached.mediaPriceOf === mediaPriceOf
  ) {
    return cached.suffix
  }
  const suffix = new Array<number>(nodes.length + 1).fill(0)
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    suffix[index] = suffix[index + 1]! + priceAt(nodes[index]!)
  }
  cache.set(nodes, { len: nodes.length, lastSeq, generation, mediaPriceOf, suffix })
  return suffix
}

// Exported for tests/suffix-cache.test.ts (same precedent as buildSearchDocs, rule 14):
// the cache-key identity is the thing under test and it is not reachable through any
// public call with two different resolvers on one unchanged surface.
export function surfaceSuffixTokens(session: Session, mediaPriceOf?: MediaPriceOf): number[] {
  const nodes = session.surface.nodes
  return cachedSuffixWalk(
    suffixCache,
    nodes,
    nodes.length > 0 ? nodes[nodes.length - 1]! : -1,
    session.surface.replaceGeneration,
    mediaPriceOf,
    (seq) => {
      const event = eventAtOf(session, seq)
      return event === undefined ? 0 : nodePriceOf(event, seq, mediaPriceOf)
    },
  )
}

const workingSetCache = new WeakMap<ReadonlyArray<number>, SuffixCacheEntry>()

/**
 * Suffix sums of the NON-injected surface — how much REAL conversation a span holds,
 * for diagnostics. This is NOT what the floor compares against.
 *
 * A misreading this JSDoc used to state backwards: that the working-set floor excludes
 * injected rows from BOTH sides and so protects only `real` rows. It does not. The floor
 * is judged on the WHOLE visible surface — `foldSpanPricing` prices `belowFloor` against
 * `surfaceSuffixTokens` (total, injected rows included), per the standing ruling "the fold
 * floor reads the WHOLE visible surface (real-rows-only was a bug)": an injected row still
 * occupies a later request, so it still counts toward what is left standing. The real-only
 * figure here feeds `workingSetTokens`, a DIAGNOSTIC that gates nothing — it makes a
 * mostly-injected fold's stranded real context visible in the record (a 60K skill catalog
 * can satisfy `liveAfterTokens` while the real conversation is gone).
 *
 * Same cache contract as `surfaceSuffixTokens` (rule 14 + a review pass): the key
 * carries `replaceGeneration` so an in-place rewrite cannot serve stale numbers.
 */
export function workingSetSuffixTokens(session: Session, mediaPriceOf?: MediaPriceOf): number[] {
  const nodes = session.surface.nodes
  return cachedSuffixWalk(
    workingSetCache,
    nodes,
    nodes.length > 0 ? nodes[nodes.length - 1]! : -1,
    session.surface.replaceGeneration,
    mediaPriceOf,
    (seq) => {
      const event = eventAtOf(session, seq)
      return event === undefined || classifySurfaceEvent(event) !== 'real'
        ? 0
        : nodePriceOf(event, seq, mediaPriceOf)
    },
  )
}

/**
 * The REAL (non-injected) tokens inside one surface span `[startSeq..endSeq]` —
 * the amount a fold of that span takes OUT of the working set. The batch path
 * needs it per span (a multi-span batch removes several disjoint stretches and
 * leaves the rest standing), which `foldSpanPricing` cannot answer because it
 * prices one contiguous span.
 */
export function workingSetTokensInSpan(
  session: Session,
  startSeq: number,
  endSeq: number,
  mediaPriceOf?: MediaPriceOf,
): number {
  const nodes = session.surface.nodes as readonly number[]
  const from = nodes.indexOf(startSeq)
  const to = nodes.indexOf(endSeq)
  if (from < 0 || to < from) return 0
  const suffix = workingSetSuffixTokens(session, mediaPriceOf)
  return Math.max(0, (suffix[from] ?? 0) - (suffix[to + 1] ?? 0))
}

/** Whether a surface message event is a tool message (tool-call or tool-result) — kernel `isToolMessage` parity. */
function isToolEvent(event: SessionEvent): boolean {  if (event.type === 'tool/result') return true
  if (event.type !== 'assistant/message') return false
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  return Array.isArray(content) && content.some((block) => (block as { type?: unknown })?.type === 'tool-call')
}

/**
 * A-3（2026-11-23）：这一段里模型调过哪些工具。
 *
 * `condense` 由引擎选段（A-1），模型看不见候选的内容，只能盲写摘要；区间表
 * 只有体积、tool/text 比例和 fold 价，回答不了「这段是读代码还是跑命令」。工具
 * 名是区间内容最便宜的指纹（每个名字几个字节，比任何摘要都便宜），足以让模型
 * 判断该不该折、以及摘要里要留住什么。
 */
function toolCallNamesOf(event: SessionEvent): string[] {
  if (event.type !== 'assistant/message') return []
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    const typed = block as { type?: unknown; name?: unknown }
    if (typed?.type === 'tool-call' && typeof typed.name === 'string' && typed.name.length > 0) {
      names.push(typed.name)
    }
  }
  return names
}

// `isCheckpointNode` now lives in src/messages.ts (imported above) so the range
// scanner, the protected-tail scan and `classifySurfaceEvent` cannot drift
// apart. A local `isPruneTombstone` was dropped for the same reason: the prune
// tombstone is written with `source: { kind: 'plugin:billion-context-dsh' }`
// (see `hideSurfaceSeqs`), which `classifySurfaceEvent` files under `metadata`,
// so `isRealUserTurn` already refuses it tail protection.

/**
 * Whether a surface node is a host-owned system prompt (`system/message`, new
 * in dsh-session 0.1.5). The host protects it — replacing node 0 throws
 * ("node 0 holds the system prompt …"), and its content is fixed overhead, not
 * conversation — so it must never be offered as compressible nor count as
 * still-live content when a stale range snaps back.
 */
function isSystemNode(event: SessionEvent): boolean {
  return event.type === 'system/message'
}

/**
 * The `name` the call row declares for one call id, or `null` when the row does
 * not carry a name at all. Needed because a call id is not an identity: under
 * PTC / code mode the same id can belong to a `run_code` row (see
 * `hideCompressToolPair`), and deleting that row takes the model's program with it.
 */
function toolCallNameOfEvent(event: SessionEvent, callId: string): string | null {
  if (event.type !== 'assistant/message') return null
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { type?: unknown; id?: unknown; name?: unknown }
    if (b.type === 'tool-call' && b.id === callId) return typeof b.name === 'string' && b.name.length > 0 ? b.name : null
  }
  return null
}

/** Tool-call ids carried by one assistant surface message. */
function toolCallIdsOfEvent(event: SessionEvent): string[] {
  if (event.type !== 'assistant/message') return []
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { type?: unknown; id?: unknown }
    if (b.type === 'tool-call' && typeof b.id === 'string') ids.push(b.id)
  }
  return ids
}

/** The name the PTC executor gives its single bus (`run_code` in both the TS and
 *  the Python SDK variants); ACP's tools are reachable only from inside it. */
const RUN_CODE_TOOL_NAME = 'run_code'

/**
 * The program text a `run_code` call row carries, or `null` when the row has no
 * parseable `code`. The host writes call arguments as either an object or a JSON
 * string (`stringifyArgs` in src/messages.ts accepts both), so both shapes are read.
 */
function runCodeProgramOf(event: SessionEvent, callId: string): string | null {
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { type?: unknown; id?: unknown; arguments?: unknown }
    if (b.type !== 'tool-call' || b.id !== callId) continue
    let parsed: unknown = b.arguments
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed)
      } catch {
        return null
      }
    }
    if (parsed === null || typeof parsed !== 'object') return null
    const code = (parsed as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

/**
 * Whether a code-mode program is nothing but the `compress` call this pair belongs
 * to. A row naming `run_code` is the model's own source code, so replacing it is
 * safe exactly when it does nothing else: measured across 75 live session logs, 114
 * of the 154 `run_code` blocks that invoke `tools.compress` (74%) name no other
 * tool, and after the fold has landed their program and echoed arguments are pure
 * round-trip overhead. Everything ambiguous reads as mixed and stays visible — a
 * decoy in a comment or a string literal only costs us a hide we did not make,
 * which is the direction that cannot destroy a session.
 */
export function isCompressExclusiveRunCode(program: string | null): boolean {
  if (program === null || program.trim().length === 0) return false
  const names = new Set<string>()
  for (const match of program.matchAll(/(?:tools|acp)\.([A-Za-z_]\w*)\s*\(/g)) names.add(match[1]!)
  return names.size === 1 && names.has(COMPRESS_TOOL_NAME)
}

/**
 * Durable model-free prune: append `compaction/prune` as the shadow price,
 * then replace the given surface seqs with a user message. dsh-session 0.1.5+
 * allows only user/message (and system/message) replacements to cite source
 * events — assistant/message FORBIDS `sourceEventSeqs` because it embeds its
 * own provider stream — so there is no invisible replacement node anymore:
 * every hidden span becomes a user message. Callers with meaningful text pass
 * it (compress call/result hiding keeps the tool outcome visible to the
 * model); callers without get the fixed prune note. The originals remain in
 * the append-only log. Exported for the issue #201 regression tests — not part
 * of the public API (index.ts re-exports only).
 */
export const PRUNE_NOTE = '(removed by context management)'

export function hideSurfaceSeqs(
  session: Session,
  seqs: readonly number[],
  text?: string,
  priceEvent: (event: SessionEvent) => number = hostPriceEvent,
): void {
  if (seqs.length === 0) return
  const start = seqs[0]!
  const end = seqs[seqs.length - 1]!
  // Readers enforce the same exact-span invariant on compaction/prune as on
  // compaction/summary, so a dangling prune bricks the log exactly like a dead
  // transaction. Validate BEFORE the first append (issue #201).
  if (!isExactSurfaceSpan(session, start, end, seqs)) {
    throw new Error(
      `billion-context-dsh: cannot prune seqs ${seqs.join(', ')} — they do not name an exact current surface span. `
      + 'Nothing was written; consult acp_status for the current surface range',
    )
  }
  let shadowedTokenCount = 0
  for (const seq of seqs) {
    const event = eventAtOf(session, seq)
    // The prune claim MUST speak the host's token vocabulary (rule 12): the
    // default `hostPriceEvent` is the exact mirror of the host estimator.
    // NEVER defaultCountTokens — that overdraws the meter on CJK (#54).
    if (event !== undefined) shadowedTokenCount += priceEvent(event)
  }
  session.append([['compaction/prune', {
    shadowedRange: { start: start as SurfaceSeq, end: end as SurfaceSeq },
    shadowedSeqs: [...seqs] as SurfaceSeq[],
    shadowedTokenCount,
  }]])
  const body = text !== undefined && text.trim().length > 0 ? text : PRUNE_NOTE
  session.append([['user/message', createUserMessage({
    content: [{ type: 'text', text: body }],
    // V4 producer kind (issue #163): DSH ≥0.1.7's V4 admission rejects the
    // legacy wrapper `{ kind: 'plugin', plugin: … }`; `plugin:<name>` is what
    // the host's own V3→V4 migration emits and is accepted by 0.1.5 too.
    source: { kind: 'plugin:billion-context-dsh' },
  }), {
    surfaceOp: { op: 'replace', startSeq: start as SurfaceSeq, endSeq: end as SurfaceSeq },
    sourceEventSeqs: [...seqs] as SurfaceSeq[],
  }]])
}

/**
 * Hide one successful `compress` tool's call/result pair after its tool/result
 * has been logged. The durable compaction summary is inserted BEFORE the
 * current tool result (the compress tool runs mid-turn), so leaving the pair on
 * the surface would produce `assistant(tool_calls) → user(summary) →
 * tool(result)` — rejected by strict providers. Replacing both nodes with a
 * plain user message (the result text) removes the pair from the derived
 * surface without touching the compaction block.
 */
export function hideCompressToolPair(session: Session, callId: string, resultSeq?: number): boolean {
  let callSeq: number | null = null
  const events = sessionEventsOf(session)
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    if (toolCallIdsOfEvent(event).includes(callId)) {
      callSeq = event.seq
      break
    }
  }
  if (callSeq === null) return false
  // Only hide a node that carries EXACTLY the compress call. Hiding a
  // multi-call node replaces the whole assistant message, which would orphan
  // the sibling calls' results (their call ids vanish with the node).
  const callNodeIds = toolCallIdsOfEvent(events[callSeq]!)
  if (callNodeIds.length !== 1 || callNodeIds[0] !== callId) return false
  // The id alone is not enough: PTC / code mode (rule 21) reaches ACP through
  // `await tools.compress({…})` inside a single `run_code` call, and the host's
  // executor hands the tool the invocation it was given — which can be the
  // OUTER run_code call id. Hiding on a bare id match would then delete the row
  // carrying the model's whole program, including whatever unrelated code sits in
  // it. Require the call row to name `compress`; a row that names another tool
  // is someone else's work. A row with no `name` field (older seam lines omit it,
  // and `src/messages.ts` projects `call.name ?? ''`) still hides — native hosts
  // are not asked to prove their identity.
  const callNodeName = toolCallNameOfEvent(events[callSeq]!, callId)
  if (callNodeName !== null && callNodeName !== COMPRESS_TOOL_NAME) {
    // Two states, not a third. A row naming `run_code` IS the compress pair when its
    // program holds nothing else: the program, its arguments and the echoed result are
    // the fold's own round-trip bytes, and once the fold has landed the session has no
    // further use for them. A program that also reaches another tool, or one we cannot
    // even read, stays exactly where it is.
    if (callNodeName !== RUN_CODE_TOOL_NAME) return false
    if (!isCompressExclusiveRunCode(runCodeProgramOf(events[callSeq]!, callId))) return false
  }
  let resolvedResultSeq = resultSeq ?? null
  if (resolvedResultSeq === null) {
    for (const event of events) {
      if (event.type === 'tool/result' && toolCallIdOfResultEvent(event) === callId) {
        resolvedResultSeq = event.seq
        break
      }
    }
  }
  if (resolvedResultSeq === null) return false
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(callSeq as SurfaceSeq)
  const endIdx = nodes.indexOf(resolvedResultSeq as SurfaceSeq)
  // Only hide an actually adjacent pair; never shadow unrelated messages that
  // happen to sit between a stale call and result.
  if (startIdx < 0 || endIdx < 0 || endIdx - startIdx !== 1) return false
  const resultEvent = events[resolvedResultSeq]
  const resultText = resultEvent === undefined ? '' : extractEventText(resultEvent)
  hideSurfaceSeqs(session, [callSeq, resolvedResultSeq], resultText)
  return true
}

/**
 * Surface-level orphan cleanup: hide tool/result nodes with no matching call,
 * assistant tool-call nodes whose calls all lack results, and "broken pairs"
 * whose result is NOT adjacent to the call node on the surface (a
 * non-tool/result node — typically the compaction summary a buggy older
 * version inserted between a compress call and its result — sits between
 * them). A single orphan result corrupts the whole tool-pairing balance cache
 * (every range resolve throws), orphan calls fragment large ranges into tiny
 * uncompressed fragments, and a broken pair cannot serialize for strict
 * providers — the mechanisms behind issue #18's "only ~28 tokens visible".
 * Uses the same durable prune protocol as `hideSurfaceSeqs`, so the removed
 * nodes stay recoverable from the append-only log.
 */
export function stripOrphanedSurfaceToolMessages(
  session: Session,
  inFlightCallIds: ReadonlySet<string> = new Set(),
): number {
  const nodes = session.surface.nodes
  const callIdsBySeq = new Map<number, string[]>()
  // callId -> surface position of the assistant node carrying it, for calls
  // whose result has not been decided yet.
  const open = new Map<string, { seq: number; index: number }>()
  const orphanResultSeqs: number[] = []
  // Nudge rows caught between a call and its result (see the adjacency loop).
  const nudgeInsidePairs: number[] = []
  // result seq -> call node seq, for pairs whose result landed but is not
  // adjacent to the call node on the surface.
  const brokenResults = new Map<number, number>()
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index]!
    const event = eventAtOf(session, seq)
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      const ids = toolCallIdsOfEvent(event)
      if (ids.length === 0) continue
      callIdsBySeq.set(seq, ids)
      for (const id of ids) {
        if (!open.has(id)) open.set(id, { seq, index })
      }
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOfResultEvent(event)
      if (id === null) continue
      const call = open.get(id)
      if (call === undefined) {
        orphanResultSeqs.push(seq)
        continue
      }
      // A pair is healthy only when every node between the call and this
      // result is a tool/result of the SAME call node (multi-call messages).
      // Any other node in between makes the pair unserializable for strict
      // providers: prune both ends.
      const callNodeIds = callIdsBySeq.get(call.seq)
      let adjacent = false
      if (callNodeIds !== undefined) {
        adjacent = true
        for (let mid = call.index + 1; mid < index; mid += 1) {
          const midEvent = eventAtOf(session, nodes[mid]!)
          if (midEvent === undefined) {
            adjacent = false
            break
          }
          // A nudge row sitting between a call and its result is OUR garbage. The
          // old behaviour deleted the pair (a real tool result the model may still
          // need) to fix serialization; a review pass named that as the single
          // ship-blocking risk of the nudge sweep. Drop the nudge, keep the pair.
          if (isAcpNudgeRow(midEvent)) {
            nudgeInsidePairs.push(nodes[mid]!)
            // No manual increment: the for-loop already advances. Advancing here SKIPPED
            // the node after the nudge, so a foreign tool result between the pair was never
            // checked and the pair was accepted as adjacent - exactly the unserialisable shape
            // this stripper exists to remove (a review pass, Gemini finding 1).
            continue
          }
          if (midEvent.type !== 'tool/result') {
            adjacent = false
            break
          }
          const midId = toolCallIdOfResultEvent(midEvent)
          if (midId === null || !callNodeIds.includes(midId)) {
            adjacent = false
            break
          }
        }
      }
      open.delete(id)
      if (!adjacent) brokenResults.set(seq, call.seq)
    }
  }
  // call node seq -> ids of that node whose result is broken (non-adjacent).
  const brokenIdsByCallSeq = new Map<number, string[]>()
  for (const [resultSeq, callSeq] of brokenResults) {
    const id = toolCallIdOfResultEvent(eventAtOf(session, resultSeq)!)
    if (id !== null) {
      const list = brokenIdsByCallSeq.get(callSeq) ?? []
      list.push(id)
      brokenIdsByCallSeq.set(callSeq, list)
    }
  }
  const hiddenSet = new Set<number>(orphanResultSeqs)
  for (const seq of nudgeInsidePairs) hiddenSet.add(seq)
  for (const resultSeq of brokenResults.keys()) hiddenSet.add(resultSeq)
  for (const [callSeq, ids] of callIdsBySeq) {
    const brokenIds = brokenIdsByCallSeq.get(callSeq)
    // Only hide an assistant node when NONE of its calls are usable: every id
    // must lack a result (open) or have a broken result. A mixed node (some
    // healthy results) must stay so its valid results are not orphaned by
    // hiding the call — and a node carrying an in-flight call can never be
    // pruned, or the pending result lands orphaned.
    const allUnpaired = !ids.some((candidate) => inFlightCallIds.has(candidate))
      && ids.every((candidate) => open.has(candidate) || brokenIds?.includes(candidate) === true)
    if (allUnpaired) hiddenSet.add(callSeq)
  }
  const hidden = [...hiddenSet].sort((a, b) => a - b)
  let count = 0
  for (const seq of hidden) {
    if (eventAtOf(session, seq) === undefined) continue
    hideSurfaceSeqs(session, [seq])
    count += 1
  }
  return count
}

/**
 * All tool-call ids currently visible on the surface with no matching
 * tool/result yet — the in-flight calls of the current step. Sibling tools
 * called in the same assistant message as `compress` are in-flight too, so
 * `handleCompress` must protect the whole set (not just its own call id) or
 * the sibling call would be pruned as an orphan and its result would land
 * orphaned (HTTP 400 until the next cleanup).
 */
export function openToolCallIds(session: Session): Set<string> {
  const open = new Set<string>()
  for (const seq of session.surface.nodes) {
    const event = eventAtOf(session, seq)
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      for (const id of toolCallIdsOfEvent(event)) open.add(id)
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOfResultEvent(event)
      if (id !== null) open.delete(id)
    }
  }
  return open
}

/**
 * Schedule `hideCompressToolPair` on the microtask queue. `session.append`
 * is NOT reentrant: running it synchronously inside a `session/event`
 * listener (while the outer append is still publishing) throws "session
 * append cannot reenter while another append is being published" on live,
 * store-attached sessions, and the dispatcher silently swallows the error —
 * so a synchronous hide is a silent no-op in production. A microtask drains
 * after the current append fully publishes and before the agent loop resumes,
 * so the pair is hidden before the next request is built.
 */
export function deferCompressPairHide(
  session: Session,
  callId: string,
  resultSeq: number,
  onError?: (error: unknown) => void,
): void {
  queueMicrotask(() => {
    try {
      hideCompressToolPair(session, callId, resultSeq)
    } catch (error) {
      onError?.(error)
    }
  })
}

/**
 * Newest AGENTS.md instruction row per scope (source file). The host
 * re-injects a file's instructions when its CURRENT copy is absent from the
 * surface (the presence gate in `@deepseek-ai/dsh-agent-instructions` —
 * presence+identity, not payload diff), so
 * compressing the newest row of a scope makes that file come straight back,
 * while compressing a STALE copy of the same file is silent. Live-audited
 * shape (a live session): EVERY injection row — baseline and worktree —
 * carries `source.changes[].scope` = `"<dir>\u0000<file>"` (root
 * `.\u0000AGENTS.md`, worktree `worktrees/<name>\u0000AGENTS.md`), which is
 * stable across config tweaks unlike `baselineIdentity`. Tail-scan the log,
 * group by scope, keep the last seq of each group. O(events), mirrors
 * indexWatermarkOf. Rows without `changes[]` (legacy shapes) are SKIPPED
 * entirely: identity is what the host's presence gate needs in order to
 * re-inject a file, so a scope-less row can never come back and must not be
 * guarded (the earlier shape gave each its own group, which made every legacy
 * row a permanent hard-reject — issue #71 review S3).
 */
export function newestInstructionSeqsOf(session: Session): Set<number> {
  const newest = new Map<string, number>()
  // Snapshot read (0.1.5 seam): the host stripped `session.events`, so read
  // the dense log array instead — `sessionEventsOf` prefers `snapshotEvents()`
  // and only falls back to `.events` on the older generation (seq == index).
  const events = sessionEventsOf(session)
  for (let seq = 0; seq < events.length; seq += 1) {
    const event = events[seq]
    if (event === undefined || !isAgentInstructionsRow(event)) continue
    const source = (event.data as { source?: { changes?: Array<{ scope?: unknown }> } }).source
    const changes = Array.isArray(source?.changes) ? source.changes : []
    const scopes = changes
      .map((change) => (typeof change?.scope === 'string' ? change.scope : ''))
      .filter((scope) => scope.length > 0)
    if (scopes.length === 0) {
      // No identity: the host's presence gate (deepseek-harness
      // packages/context/agent-instructions) needs a scope to know WHICH file
      // went missing, so this row can never be re-injected. Guarding it would
      // hard-reject hand-built ranges over it for nothing (S3).
      continue
    }
    for (const scope of scopes) newest.set(scope, seq)
  }
  return new Set(newest.values())
}

/**
 * Newest skill-catalog row (issue #185). ONE group: every catalog row is the
 * full current list, so each new one supersedes all earlier ones (unlike
 * agent-instructions, which group per file scope). The guard matters because
 * the host does NOT re-inject a folded catalog — dsh-tool-skill's resend gate
 * is the catalog DIGEST, and shadowing the visible row changes nothing about
 * it, so the model loses skill discovery until the catalog actually changes.
 * Tail-scan the log like newestInstructionSeqsOf; null when the session never
 * carried a catalog.
 */
export function newestSkillCatalogSeqOf(session: Session): number | null {
  const events = sessionEventsOf(session)
  for (let seq = events.length - 1; seq >= 0; seq -= 1) {
    const event = events[seq]
    if (event !== undefined && isSkillCatalogRow(event)) return seq
  }
  return null
}

/**
 * Instruction rows the host CANNOT bring back: every injected copy except the
 * newest of its scope, plus every superseded skill-catalog row. Folding one while
 * its newest copy stays visible is real reclamation, not loop fuel -
 * guardedSurfaceSeqsOf pins exactly the newest copies for that reason. A row with
 * no changes[] counts as stale too: with no scope the host presence gate cannot
 * identify a file for it, so it can never be re-sent.
 *
 * EVIDENCE for the claim (rule 16, live-measured, not assumed): folding the
 * NEWEST copy re-triggered an injection within 7 events in 20 of 43 compressions
 * in a long session (the oldest injected copy, folded near the head, came back tens of
 * thousands of events later); folding a
 * superseded copy while the newest stayed visible produced no re-send. If a future
 * host ever re-emits an older copy, this becomes a silent deletion of a live
 * instruction with no error to notice — the fallback then is to offer no
 * foldable instruction rows at all (return an empty set), not to keep folding.
 *
 * Only an explicit caller opts in (foldStaleInstructionRows — the condense
 * election, the nudge range table and the emergency overflow pool all do). A
 * caller that keeps the default folds nothing: the stale row then stays a WALL
 * that splits a span, never an offered candidate.
 */
export function staleInstructionRowsOf(session: Session): Set<number> {
  const newest = newestInstructionSeqsOf(session)
  const newestCatalog = newestSkillCatalogSeqOf(session)
  const stale = new Set<number>()
  for (const seq of session.surface.nodes) {
    const event = eventAtOf(session, seq)
    if (event === undefined || classifySurfaceEvent(event) !== 'instruction') continue
    if (newest.has(seq)) continue
    if (newestCatalog !== null && seq === newestCatalog) continue
    stale.add(seq)
  }
  return stale
}

/** Text left in place of a pruned nudge row (same shape as `PRUNE_NOTE`). */
export const STALE_NUDGE_NOTE = '(superseded pressure nudge — the newest nudge carries the live seqs)'

/**
 * A nudge shorter than this is not worth a prune: the tombstone plus its
 * `compaction/prune` claim costs about what the row did. Measured on the fixture
 * (a ~150-byte synthetic nudge) the sweep SAVED −39 bytes per row, while a real
 * nudge median is ~1.7 KB against a ~90-byte tombstone — a genuine saving per
 * row. The threshold keeps the sweep from paying write amplification on rows too
 * small to matter.
 *
 * Re-measured 2026-11-29 over the machine's own durable logs (446 nudge rows
 * across 32 sessions): median 1,690 chars, p10 1,521, p90 2,325, max 3,043, min
 * 348 — exactly one row below this floor, so it trims the degenerate tail and
 * nothing real.
 */
const MIN_NUDGE_PRUNE_CHARS = 400

/**
 * Prune-ready nudge rows: the ones the model has ALREADY answered.
 *
 * A nudge is only redundant once a request carrying it got an answer — an
 * `assistant/message` node later on the surface proves that. Everything with no
 * answer after it is still unread: a normal nudge plus the emergency nudge the
 * same step appends are BOTH live, and deleting the unread one drops the
 * escalation signal mid-fold (a review pass, all three models, Q4). So the rule
 * is "answered before the last assistant turn", not "all but the newest".
 *
 * The recent rows stay out of the sweep for the same reason the last-user-turn
 * protection exists, not because the host refuses: on the 0.2.3 host a replace
 * on any current surface node is accepted (the only structural refusal is node
 * 0, the system prompt). Rows in the live turn are what the model has just read
 * and what its next tool call pairs with, so pruning them mid-turn is the exact
 * corruption `protectedSurfaceSeqs` exists to prevent — it just has no benefit
 * either, since they are about to be superseded by the next step's sweep.
 */
export function staleNudgeRowsOf(session: Session, preserve: number = 5): number[] {
  const nodes = session.surface.nodes
  let lastAnswer = -1
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = eventAtOf(session, nodes[index]!)
    if (event?.type === 'assistant/message') {
      lastAnswer = index
      break
    }
  }
  if (lastAnswer < 0) return []
  const protectedSeqs = protectedSurfaceSeqs(session, preserve)
  const stale: number[] = []
  for (let index = 0; index < lastAnswer; index += 1) {
    const seq = nodes[index]!
    const event = eventAtOf(session, seq)
    if (event === undefined || !isAcpNudgeRow(event)) continue
    if (protectedSeqs.has(seq)) continue
    if (extractEventText(event).length < MIN_NUDGE_PRUNE_CHARS) continue
    stale.push(seq)
  }
  return stale
}
export function pruneStaleNudgeRows(session: Session, preserve: number = 5): number {
  let count = 0
  for (const seq of staleNudgeRowsOf(session, preserve)) {
    try {
      hideSurfaceSeqs(session, [seq], STALE_NUDGE_NOTE)
      count += 1
    } catch {
      // `hideSurfaceSeqs` throws exactly when the seq no longer names an exact
      // current surface row (rule 20) — i.e. another writer already shadowed it —
      // so the row is gone and skipping is the recovery, not a lost prune (rule 7).
      continue
    }
  }
  return count
}
/** Shared empty set so a plain range build allocates nothing per call. */
const NO_FOLDABLE_INSTRUCTIONS: ReadonlySet<number> = new Set<number>()

/**
 * Surface seqs NO caller may compress: the CURRENT (newest) injected
 * agent-instructions row of every scope (restricted to rows still visible on
 * the surface — one definition of "current" — `newestInstructionSeqsOf`) PLUS
 * the newest visible REAL user turn (`isRealUserTurn` reverse scan over
 * `session.surface.nodes`, issue #196): a wide or miscalculated model span
 * must never shadow the active question, while OLDER user turns stay
 * compressible once superseded by a newer one. `buildCompressibleSeqRanges`
 * never OFFERS them, and both compress entry points (`handleCompress` in
 * src/tools.ts, `/acp-prune compress` in src/commands.ts) probe the RESOLVED
 * span against this set and HARD-REJECT a covering range before the kernel
 * applies it, so nothing durable lands and no phantom block can exist. This
 * supersedes the earlier F7 draft (warn only): folding a current copy reclaims
 * nothing — the host re-injects it — and folding the active user turn loses the
 * conversation intent, so neither has a legitimate outcome to warn about.
 * Deliberately NARROW (issue #71 review F4): for instruction rows, only CURRENT
 * ones — the audited loop driver; for skill catalogs (issue #185) it is the ONE
 * visible copy, because unlike AGENTS.md the host does NOT re-send a folded
 * catalog (resend is keyed on the digest, which a fold cannot change), so
 * folding it loses skill discovery until the catalog actually changes.
 * Engine-authored metadata rows (nudge echo, compress-pair stub) stay foldable
 * like main, and STALE copies (older AGENTS.md scopes, superseded catalog rows)
 * stay compressible — removing them while the newest copy stays visible is the
 * real cleanup.
 */
export function guardedSurfaceSeqsOf(session: Session): Set<number> {
  const guarded = new Set<number>()
  const newestInstructions = newestInstructionSeqsOf(session)
  const newestCatalog = newestSkillCatalogSeqOf(session)
  for (const seq of session.surface.nodes) {
    const event = eventAtOf(session, seq)
    if (event === undefined) continue
    if (isAgentInstructionsRow(event) && newestInstructions.has(seq)) guarded.add(seq)
    else if (newestCatalog !== null && seq === newestCatalog) guarded.add(seq)
  }
  for (let index = session.surface.nodes.length - 1; index >= 0; index -= 1) {
    const seq = session.surface.nodes[index]!
    const event = eventAtOf(session, seq)
    if (event !== undefined && isRealUserTurn(event)) {
      guarded.add(seq)
      break
    }
  }
  return guarded
}

/**
 * The kernel's own view of what can be compressed, as the engine hands it to
 * the range table: the geometry (`nudge.compressibleRanges`) plus the ref map
 * that turns a kernel ref back into a surface seq (`state.messageRefs`).
 *
 * Structural shapes only, so the engine passes the kernel's own objects
 * straight through and tests can hand-build a view.
 */
export interface KernelRangeView {
  /** Kernel `recommendedRanges`/`compressibleRanges` entries (oldest first). */
  readonly ranges: readonly { readonly startRef: string; readonly endRef: string }[]
  /** Kernel ref map: `mNNNNN` → our message id (which IS the surface seq). */
  readonly refs: { readonly byRef: Readonly<Record<string, string>> }
}

/** `mNNNNN` → surface seq, or null when this session has no such ref. */
function seqOfKernelRef(refs: KernelRangeView['refs'], ref: string): number | null {
  const id = refs.byRef[ref]
  if (id === undefined) return null
  // Our CoreMessage ids ARE surface seqs (src/messages.ts), so the kernel's ref
  // map is the bridge between the two id dialects. Multi-tool-call messages
  // project to `${seq}#${callId}` sub-ids (issue #155) — strip the suffix so a
  // kernel range bounded by such a sub-id still resolves to its surface node
  // instead of silently vanishing from the nudge table.
  const seq = Number(String(id).split('#')[0])
  return Number.isInteger(seq) ? seq : null
}

/**
 * Surface seqs the range table must never offer, in two roles: they are skipped
 * when scanning a span AND they split it, because a span that reaches across
 * one would shadow it. Three sources:
 *
 * - the recent tail (`preserveRecent`, default 5) — cheap protection for the
 *   messages the current step is still working with;
 * - the last REAL user turn (never an injected row — see `isRealUserTurn`);
 * - the newest instruction row of every scope: the host re-injects the current
 *   copy of an instruction file the moment it disappears from the surface, so
 *   folding it reclaims nothing (rule 16);
 * - the newest skill-catalog row: the host never re-sends a folded catalog
 *   (resend keyed on the digest), so the visible copy must stay on the
 *   surface (issue #185).
 */
export function protectedSurfaceSeqs(session: Session, preserve: number): Set<number> {
  const nodes = session.surface.nodes
  const protectedSeqs = new Set<number>()
  // `nodes.slice(-preserve)` would protect EVERYTHING when preserve is 0
  // (`slice(-0) === slice(0)`) — guard so 0 means "no recent protection".
  if (preserve > 0) {
    for (const seq of nodes.slice(-preserve)) protectedSeqs.add(seq)
  }
  // Only a REAL user turn may win "last user message" protection. A plain
  // `role === 'user'` scan protects the injected AGENTS.md row instead whenever
  // the host appended it in the same enter batch as the user input — the actual
  // last user message was then left compressible while synthetic output sat
  // safe (issue #71 PR1). The classifier subsumes the narrower guards the old
  // scan carried: checkpoints are their own class, and engine-authored rows
  // (prune tombstones, compress-pair stubs) are `metadata`.
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = eventAtOf(session, nodes[index]!)
    if (event !== undefined && isRealUserTurn(event)) {
      protectedSeqs.add(nodes[index]!)
      break
    }
  }
  for (const seq of newestInstructionSeqsOf(session)) protectedSeqs.add(seq)
  // Belt-and-braces alongside the classifier barrier: a catalog row must stay
  // out of every offered range even if its shape recognition regresses.
  const newestCatalog = newestSkillCatalogSeqOf(session)
  if (newestCatalog !== null) protectedSeqs.add(newestCatalog)
  return protectedSeqs
}

/**
 * The volume ONE compliant condense could actually reclaim on the CURRENT
 * surface, plus how many unguarded runs clear the election gates.
 *
 * The kernel `ready` figure sums pending tokens across EVERY compressible
 * fragment, so a barrier-rich session prints a number no single fold can ever
 * touch (an earlier pass G8: `ready: T1 816957` on a 98K-token live surface — folding
 * everything the sum counted would strand the working set below the floor, and
 * the barriers split the rest into runs under the election minimum). This walks
 * the same geometry the gates apply — every barrier row (`protectedSurfaceSeqs`:
 * recent tail, last real user turn, the newest instruction copy of every scope,
 * the newest skill catalog) plus every checkpoint carrier — and keeps the
 * LARGEST run a fold could actually land: at or above the election minimum,
 * net-positive after the host's re-injection, and still above the working-set
 * floor once that re-injection is added back.
 *
 * READ-ONLY by construction: it prices spans through `surfaceSuffixTokens` and
 * `reinjectWithin` only, never through `buildCompressibleSeqRanges` — whose
 * orphan strip APPENDS durable prune events, and a status report must not change
 * the surface it reports on.
 */
export function actionableFoldVolume(
  session: Session,
  preserve: number,
  pricing?: FoldPricing,
): { readonly tokens: number; readonly runs: number; readonly candidates: number } {
  const nodes = session.surface.nodes as readonly number[]
  const suffix = surfaceSuffixTokens(session)
  const barriers = new Set<number>(protectedSurfaceSeqs(session, preserve))
  for (const seq of guardedSurfaceSeqsOf(session)) barriers.add(seq)
  const blocked = (seq: number): boolean => {
    if (barriers.has(seq)) return true
    const event = eventAtOf(session, seq)
    return event !== undefined && isCheckpointNode(event)
  }
  let best = 0
  let runs = 0
  let candidates = 0
  let index = 0
  while (index < nodes.length) {
    if (blocked(nodes[index]!)) {
      index += 1
      continue
    }
    let end = index
    while (end + 1 < nodes.length && !blocked(nodes[end + 1]!)) end += 1
    candidates += 1
    const spanTokens = Math.max(0, (suffix[index] ?? 0) - (suffix[end + 1] ?? 0))
    const reinject = reinjectWithin(session, index, end)
    const net = spanTokens - reinject
    const kept = Math.max(0, (suffix[0] ?? 0) - spanTokens + reinject)
    const below = belowSurfaceFloorFor(session, suffix[0] ?? 0, kept, pricing?.floorTokens)
    if (spanTokens >= MIN_CONDENSE_SPAN_TOKENS && net > 0 && !below) {
      runs += 1
      if (net > best) best = net
    }
    index = end + 1
  }
  return { tokens: best, runs, candidates }
}

/** One compressible run inside a kernel range. `start`/`end` are surface seqs. */
interface CompressibleSegment {
  start: number
  end: number
  count: number
  tokens: number
  chars: number
  toolCount: number
  images: number
  files: number
  /** Tool results whose overflow the host spilled to disk (re-readable). */
  spills: number
  /** Tool-call names inside this run, in first-seen order (A-3). */
  toolNames: Map<string, number>
}

/**
 * Split the surface nodes at `fromIndex..toIndex` (a kernel range, in surface
 * order) into contiguous compressible runs.
 *
 * A node that cannot be compressed ENDS the run rather than being skipped: the
 * host guards (instruction rows, the protected tail) are barriers, and a span
 * that reached across one would shadow it — the compress → re-inject loop of
 * issue #71 depends on that. Panel edges are reported as min/max because the
 * surface is locally unordered after a replacement (a checkpoint node lands
 * with a much higher seq than its neighbours).
 */
function compressibleSegmentsOf(
  session: Session,
  fromIndex: number,
  toIndex: number,
  protectedSeqs: ReadonlySet<number>,
  mediaPriceOf?: MediaPriceOf,
  foldableInstructionSeqs: ReadonlySet<number> = NO_FOLDABLE_INSTRUCTIONS,
): CompressibleSegment[] {
  const nodes = session.surface.nodes
  const segments: CompressibleSegment[] = []
  let current: CompressibleSegment | null = null
  const flush = (): void => {
    if (current !== null) segments.push(current)
    current = null
  }
  for (let index = fromIndex; index <= toIndex; index += 1) {
    const seq = nodes[index]
    if (seq === undefined) continue
    const event = eventAtOf(session, seq)
    if (
      event === undefined
      || protectedSeqs.has(seq)
      || isCheckpointNode(event)
      || isSystemNode(event)
      // Host policy rows (AGENTS.md injections in both shapes, skill catalogs,
      // unknown plugin rows — `classifySurfaceEvent` 'instruction') are
      // barriers. Compressing the CURRENT copy of an instruction file makes the
      // host re-inject it on its next step — the tokens come straight back, and
      // a model that keeps compressing them loops forever (live-measured: 20 of
      // 43 compressions in a long session re-triggered an injection within 7
      // events; observed again live, where a compress that absorbed the oldest instruction
      // row saw the host re-inject it tens of thousands of events later). Stale copies
      // are opt-in foldable: `foldableInstructionSeqs` (derived from
      // `staleInstructionRowsOf`) admits them — folding a SUPERSEDED copy while the
      // newest stays visible cannot come back, and the condense election, the nudge
      // range table and the emergency pool all opt in. The CURRENT copy stays a
      // wall on every path (it sits in `protectedSeqs` AND outside the stale set).
      // Engine-authored metadata
      // rows (nudge echo, compress-pair stub) fall through and stay foldable.
      || (classifySurfaceEvent(event) === 'instruction' && !foldableInstructionSeqs.has(seq))
    ) {
      flush()
      continue
    }
    // Text is priced with the kernel's CJK-aware counter; image/file blocks add
    // a media price on top, because no text estimator can see them and a span
    // that looked free was ranked last by the model (issue #117). The routed
    // surcharge (meter) and the fixed structural estimate (host heuristic) are
    // ADDED: the meter reports no surcharge at all on every adapter that
    // declares no visual price, and an absent surcharge must never make a
    // picture look free. The callback is only consulted for a seq that really
    // carries an attachment.
    const attachments = attachmentsOfEvent(event)
    const spills = spillPathsOfEvent(event).length
    const tokens = nodePriceOf(event, seq, mediaPriceOf)
    // The PROJECTED text — what the provider is actually asked to read — not the
    // priced text. `extractEventText` deliberately skips a `tool-call` block's
    // `arguments` (they are pricing-irrelevant: the kernel prices the call row from
    // its text), but they ARE sent on every request (`stringifyArgs` in
    // `projectEvent`). Measured on four real sessions (2026-12-10): tool-call
    // arguments are 20%-48% of a tool-heavy span's projected characters, and tool
    // spans are the ones the model most wants to fold. A char count that omits
    // them understates exactly the rows it should be trusted on — and the
    // range-table note calls this column MEASURED.
    const chars = projectedCharsOf(event)
    const isTool = isToolEvent(event)
    if (current === null) {
      current = {
        start: seq,
        end: seq,
        count: 1,
        tokens,
        chars,
        toolCount: isTool ? 1 : 0,
        images: attachments.images,
        files: attachments.files,
        spills,
        toolNames: new Map(toolCallNamesOf(event).map((name) => [name, 1] as const)),
      }
    } else {
      current.start = Math.min(current.start, seq)
      current.end = Math.max(current.end, seq)
      current.count += 1
      current.tokens += tokens
      current.chars += chars
      current.toolCount += isTool ? 1 : 0
      current.spills += spills
      current.images += attachments.images
      current.files += attachments.files
      for (const name of toolCallNamesOf(event)) {
        current.toolNames.set(name, (current.toolNames.get(name) ?? 0) + 1)
      }
    }
  }
  flush()
  return segments
}

/**
 * Compressible spans in the DSH seq dialect, for the nudge range table.
 *
 * The GEOMETRY — which messages group into one compressible span — comes from
 * the kernel's own ranges (design decision 7: the kernel owns the algorithm).
 * The kernel splits a group when the next message is a user turn and the group
 * already holds 3+ messages, and after any protected or already-compressed
 * message, so a row reads as "roughly one stretch of work" rather than an
 * arbitrary slice. This function only does the two jobs the kernel cannot:
 *
 * 1. Translate refs into surface seqs — DSH has no `<acp>` ref tags; seq is our
 *    ref (design decision 2).
 * 2. Apply the host guards on top of the kernel's grouping: injected
 *    instruction rows split a span and the newest copy of every scope is never
 *    offered, checkpoints and the surface's system node are not compressible,
 *    and the recent tail plus the last REAL user turn stay protected (rule 16).
 *
 * History — why this used to compute the spans itself. A kernel range's edges
 * were derived by counting refs, and a surface replacement breaks that
 * arithmetic: the checkpoint node of a replace lands mid-array carrying a much
 * higher ref, so ref order and array order diverge and the spans came back
 * reversed (`end < start`) or lost large tool results entirely. The table was
 * therefore self-computed from the surface, labeled `STOPGAP:` and tracked as
 * issue #38 (rule 11). The kernel segments by ARRAY adjacency instead (src/kernel/ is our own source)
 * (the fork's #207 — that array-adjacency segmentation is now our own code in src/kernel/) and the drift is gone — measured on a session whose
 * compressed span sits in the MIDDLE of the surface: every ref resolves to the
 * right seq, no span crosses the shadowed hole, and the compressed span is
 * excluded. Rules 3 and 11 are updated with it.
 */
export function buildCompressibleSeqRanges(
  session: Session,
  kernelView: KernelRangeView,
  opts: { preserveRecent?: number; mediaPriceOf?: MediaPriceOf; foldStaleInstructionRows?: boolean; foldPricing?: FoldPricing } = {},
): SeqCompressibleRange[] {
  // Orphan tool messages corrupt the pairing balance cache and fragment every
  // large span. Prune them before mapping so the table reflects the surface
  // that will actually be compressed (issue #18).
  // In-flight calls of the current step must survive this strip: a `condense` runs
  // INSIDE the step that called it, so its own assistant node (calls open, results
  // not landed yet) is on the surface. Pruning it here deletes the ref the caller
  // just read, and the range mapping then lands on a node that no longer exists —
  // condense reported "nothing contiguous enough to fold" on every real session.
  stripOrphanedSurfaceToolMessages(session, openToolCallIds(session))
  const nodes = session.surface.nodes
  const indexOfSeq = new Map<number, number>()
  for (let index = 0; index < nodes.length; index += 1) indexOfSeq.set(nodes[index]!, index)
  const protectedSeqs = protectedSurfaceSeqs(session, opts.preserveRecent ?? 5)
  const foldableInstructionSeqs = opts.foldStaleInstructionRows === true
    ? staleInstructionRowsOf(session)
    : NO_FOLDABLE_INSTRUCTIONS
  const priceMemo = new Map<number, number>()
  // Rewrite-point prices, computed ONCE per table build (cache above): what a
  // replace anchored at each row forces the next request to re-prefill.
  // The meter callback is memoized per build: the suffix walk and the segment
  // walk touch the same media seqs, and the routed measurement must stay one
  // call per seq (tests/media-visibility.test.ts pins it).
  const meter = opts.mediaPriceOf
  const mediaPriceOf: MediaPriceOf | undefined =
    meter === undefined ? undefined : (seq: number) => {
      const seen = priceMemo.get(seq)
      if (seen !== undefined) return seen
      const value = meter(seq)
      priceMemo.set(seq, value)
      return value
    }
  const suffix = surfaceSuffixTokens(session, mediaPriceOf)
  const out: SeqCompressibleRange[] = []
  for (const range of kernelView.ranges) {
    const startSeq = seqOfKernelRef(kernelView.refs, range.startRef)
    const endSeq = seqOfKernelRef(kernelView.refs, range.endRef)
    // A ref the kernel knows but this surface does not contributes nothing —
    // skip the range rather than guess a span for it.
    const from = startSeq === null ? undefined : indexOfSeq.get(startSeq)
    const to = endSeq === null ? undefined : indexOfSeq.get(endSeq)
    if (from === undefined || to === undefined) continue
    const segments = compressibleSegmentsOf(
      session,
      Math.min(from, to),
      Math.max(from, to),
      protectedSeqs,
      mediaPriceOf,
      foldableInstructionSeqs,
    )
    for (const segment of segments) {
      try {
        const { start, end } = resolveSurfaceRange(session, segment.start, segment.end)
        const endIndex = indexOfSeq.get(end) ?? segment.end
        const reinjectTokens = reinjectWithin(session, indexOfSeq.get(start) ?? from, endIndex, mediaPriceOf)
        const liveAfterFoldTokens = Math.max(0, (suffix[0] ?? 0) - segment.tokens + reinjectTokens)
        const rePrefillTokens = (suffix[endIndex + 1] ?? 0) + reinjectTokens
        const netSavingTokens = Math.max(0, segment.tokens - reinjectTokens)
        out.push({
          start,
          end,
          count: segment.count,
          tokens: segment.tokens,
          chars: segment.chars,
          toolPct: segment.count > 0 ? Math.round((segment.toolCount / segment.count) * 100) : 0,
          tools: [...segment.toolNames.entries()]
            .map(([name, count]) => ({ name, count }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
            .slice(0, TOOL_NAME_LIMIT),
          images: segment.images,
          files: segment.files,
          spills: segment.spills,
          liveAfterFoldTokens,
          // Same one-caliber predicate every other gate uses: the floor is a PROVIDER
          // amount, `suffix`/`liveAfterFoldTokens` are local estimates (see
          // belowSurfaceFloorFor).
          belowFloor: belowSurfaceFloorFor(
            session,
            suffix[0] ?? 0,
            liveAfterFoldTokens,
            opts.foldPricing?.floorTokens,
          ),
          // Measured 2026-11-15 on the live host: a durable replace reuses the prompt
          // prefix up to the rewrite point and re-prefills EVERYTHING AFTER IT
          // (prompt 125,665 with reused 31,378, and 31,378 is NOT a multiple of the
          // 2^14 KV block). The fixed request head — system prompt, tool registry,
          // injected rows — sits BEFORE any rewrite point, so it lives inside that
          // reused prefix and must NOT be added here. Measured the same day: two
          // folds at two DIFFERENT rewrite points billed 51,122 uncached tokens in
          // total afterwards, while the range table quoted ~92K for a row on the same
          // surface — the overhead term was the gap (a review pass B1). The overhead
          // stays in the EMERGENCY fit check (src/index.ts), where the question is the
          // post-fold live size, not the marginal re-prefill. The re-injected copy of a
          // folded instruction/catalog row sits AFTER the rewrite point, so it IS part
          // of this price (an earlier pass P1: the table used to quote the suffix alone).
          foldCostTokens: rePrefillTokens,
          reinjectTokens,
          netSavingTokens,
          paybackRequests: netSavingTokens > 0 ? rePrefillTokens / netSavingTokens : Number.POSITIVE_INFINITY,
        })
      } catch {
        // Cannot be balanced into a compressible span — skip.
      }
    }
  }
  // Oldest-first: the order is stable across turns (the oldest ranges do not
  // move as new messages land), so the model can consume ranges front-to-back
  // without re-ranking each nudge — matching the kernel's `oldest first` list
  // and the host's own front-to-back compression rhythm.
  out.sort((a, b) => a.start - b.start)
  // The kernel can hand several ref edges (multi-call sub-ids) for ONE seq range, so the
  // same span arrives more than once — measured 52 duplicate rows costing 4,559 bytes in a
  // single session. Dedupe HERE, at the single source every caller reads, not in one
  // renderer: `compactForOverflow` sums `remainingReclaim` over this list, and a span
  // counted twice inflated the "still reachable" projection so the unreachable-remainder
  // early stop never fired and the loop burned permanent barriers for nothing (an earlier pass
  // review Q2). `range !== best` cannot catch it — the duplicates are distinct objects.
  const seenSpans = new Set<string>()
  const unique: SeqCompressibleRange[] = []
  for (const range of out) {
    const key = `${range.start}..${range.end}`
    if (seenSpans.has(key)) continue
    seenSpans.add(key)
    unique.push(range)
  }
  return unique
}

/**
 * Tokens visible on the surface right now, priced by the SAME implementation as
 * the range rows (so a refusal and an offer cannot disagree). Used to calibrate
 * the local estimate against the provider-billed input (src/index.ts fit check).
 */
export function surfaceTokens(session: Session): number {
  return surfaceSuffixTokens(session)[0] ?? 0
}

/**
 * A compact human-readable description of the current surface for the model:
 * node count plus the first/last message seqs. Surface seqs are sparse (the
 * event log interleaves non-message events and expanded delta batches), so a
 * model that never saw the nudge range table — e.g. low-pressure sessions
 * where no nudge fires — cannot guess its own seq space. acp_status and the
 * nudge's range table both surface this so compress edges can be located
 * without blind probing.
 */
export function surfaceSummary(session: Session): string {
  const nodes = session.surface.nodes
  if (nodes.length === 0) return 'empty'
  // Surface nodes are NOT guaranteed to be ordered: a compaction replace lands
  // the checkpoint node first, so [15, 6, 7, …]. Report the span as min..max
  // rather than first..last, which would read "seqs 15..12" after a compress.
  let first = nodes[0]!
  let last = nodes[0]!
  for (const seq of nodes) {
    if (seq < first) first = seq
    if (seq > last) last = seq
  }
  return `${nodes.length} nodes, seqs ${first}..${last}`
}

/** One block as seen by the tier machinery: durable id ↔ kernel ref (`bN`). */
export interface AcpBlockRegistryEntry {
  /** The durable compaction id. */
  readonly blockId: string
  /**
   * The model-visible ref (`bN`), or `null` for a block written by another
   * backend — a foreign block has no kernel ref and must not borrow one.
   * A legacy block (written before this engine owned the ledger) gets its `bN`
   * synthesised from log order rather than from a stored kernel ref.
   */
  readonly kernelBlockId: string | null
  /** True for a block written by another backend (no `bN`, not distillable). */
  readonly native: boolean
  /** Tokens this block shadowed (`shadowedTokenCount`), reported for foreign blocks. */
  readonly shadowedTokenCount: number
  readonly tier: 1 | 2 | 3
  /** The surface seq of this block's checkpoint summary node (null when gone). */
  readonly summarySeq: number | null
  /** True until a LATER block distills this one. Only active blocks are distillable. */
  readonly active: boolean
  readonly parentBlockIds: readonly string[]
}

/**
 * Rebuild the compactionId ↔ kernel-block-ref registry from the durable log.
 * Blocks carrying a recorded `kernelBlockId` keep it; a block WITHOUT one that
 * this engine authored (legacy, pre-tier) is synthesised `b1`, `b2`, … in log
 * order. A block authored by ANOTHER backend (`native`, see {@link
 * AcpBlockLedgerEntry}) gets `kernelBlockId: null` and consumes no number from
 * the sequence: it never entered the kernel's block store, so a `bN` on it would
 * be a ref the kernel cannot resolve, and — measured live on a session where the
 * host root `compaction-basic` also compressed — it would COLLIDE with a real
 * engine id (two rows reading `b3`, so `recall({ blockId: 'b3' })` and
 * `compress({ startSeq: 'b3' })` could silently point at the wrong block).
 * `null` keeps the two namespaces disjoint by construction; `status.ts` lists
 * foreign compressions as `native (seq …)` instead of offering a ref.
 * A block is active until a later block lists it as a parent.
 */
export function blockRegistry(session: Session): AcpBlockRegistryEntry[] {
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  const raw: AcpBlockRegistryEntry[] = []
  let next = 1
  for (const entry of ledger) {
    let kernelBlockId: string | null
    if (entry.native === true) {
      kernelBlockId = null
    } else if (entry.kernelBlockId !== undefined && /^b\d+$/.test(entry.kernelBlockId)) {
      kernelBlockId = entry.kernelBlockId
      const num = Number(kernelBlockId.slice(1))
      if (Number.isInteger(num)) next = Math.max(next, num + 1)
    } else {
      kernelBlockId = `b${next}`
      next += 1
    }
    raw.push({
      blockId: entry.blockId,
      kernelBlockId,
      native: entry.native === true,
      shadowedTokenCount: entry.shadowedTokenCount,
      tier: entry.tier,
      summarySeq: entry.summarySeq ?? null,
      active: true,
      parentBlockIds: [...entry.parentBlockIds],
    })
  }
  const consumed = new Set<string>()
  for (const entry of raw) {
    for (const parent of entry.parentBlockIds) consumed.add(parent)
  }
  return raw.map((entry) => ({
    ...entry,
    active: !consumed.has(entry.blockId),
  }))
}

/**
 * The blocks whose checkpoint carrier is still ON the current surface, in surface order.
 *
 * `blockRegistry` is log-derived: a block keeps its entry after a later fold folds away its
 * OWN carrier node (the node leaves the surface, the durable record does not). Nothing that
 * counts barriers, offers a distill span, or bills summary tokens may read the raw registry —
 * one live session printed 186 barriers where the surface had 3 checkpoint nodes, and its
 * nudge billed `218K summaries` where the request actually carried ~108K. One predicate, one
 * source, every caller, so the three surfaces cannot drift into three different truths.
 */
export function surfaceCarrierEntries(session: Session): { entry: AcpBlockRegistryEntry, index: number }[] {
  const nodes = session.surface.nodes
  const nodeIndexOf = new Map<number, number>()
  for (let index = 0; index < nodes.length; index += 1) nodeIndexOf.set(nodes[index] as number, index)
  return blockRegistry(session)
    .filter((entry) => entry.active && entry.summarySeq !== null && nodeIndexOf.has(entry.summarySeq))
    .map((entry) => ({ entry, index: nodeIndexOf.get(entry.summarySeq as number) as number }))
    .sort((a, b) => a.index - b.index)
}

/**
 * Checkpoint carriers of STILL-ACTIVE blocks inside a set of surface seqs.
 *
 * A plain message-ref range does not supersede a live block: the kernel keeps
 * such a carrier visible and reports the exclusion in its warning list
 * (upstream #335 — our projection marks carriers with
 * `CoreMessage.summaryOfBlockId`). But our durable transaction replaces the
 * whole span in ONE `surfaceOp`, so the carrier would leave the visible surface
 * anyway — the block's summary would vanish while the kernel still counts the
 * block as active, and the nudge's tier line would name a checkpoint seq that no
 * longer exists. The compress path therefore rejects such a span (see
 * `liveCarrierRejectionNote` in src/tools.ts).
 *
 * The offered range table never produces one — `compressibleSegmentsOf` flushes
 * on every checkpoint, exactly like the instruction-row barriers — so only a
 * hand-crafted call can reach this probe.
 */
export function liveCheckpointCarriersInSpan(
  session: Session,
  seqs: readonly number[],
): { seq: number; kernelBlockId: string }[] {
  const activeIds = new Map<string, string>()
  for (const entry of blockRegistry(session)) {
    if (entry.active && entry.kernelBlockId !== null) activeIds.set(entry.blockId, entry.kernelBlockId)
  }
  if (activeIds.size === 0) return []
  const hits: { seq: number; kernelBlockId: string }[] = []
  for (const seq of seqs) {
    const event = eventAtOf(session, seq)
    if (event === undefined || !isCheckpointNode(event)) continue
    const compactionId = checkpointCompactionIdOf(event)
    if (compactionId === null) continue
    const kernelBlockId = activeIds.get(compactionId)
    if (kernelBlockId !== undefined) hits.push({ seq, kernelBlockId })
  }
  return hits.sort((a, b) => a.seq - b.seq)
}

/**
 * The kernel block ref (`bN`) for a surface seq, when that seq is the
 * checkpoint summary node of a block — the edge the model must use to
 * distill (T2/T3). Active blocks distill; a stale (already-distilled) node
 * still maps to its `bN` so the kernel reports "already compressed" instead
 * of silently folding the summary as a plain message. Returns null for
 * anything else (plain messages, non-checkpoint nodes).
 */
export function blockRefForSummarySeq(session: Session, seq: number): string | null {
  const event = eventAtOf(session, seq)
  if (event === undefined) return null
  // Both host checkpoint shapes (issue #168) via the shared extractor.
  const compactionId = checkpointCompactionIdOf(event)
  if (compactionId === null) return null
  const entry = blockRegistry(session).find((r) => r.blockId === compactionId)
  if (entry === undefined) return null
  // A foreign block reads as a plain checkpoint node here: no ref, so the model
  // cannot name it as a distill boundary and the kernel never sees it.
  return entry.kernelBlockId
}

/** The durable compaction ids distilled by the given kernel block refs (`bN`). */
export function compactionIdsOfKernelBlocks(session: Session, kernelBlockIds: readonly string[]): string[] {
  if (kernelBlockIds.length === 0) return []
  const byKernel = new Map(
    blockRegistry(session)
      .filter((r) => r.kernelBlockId !== null)
      .map((r) => [r.kernelBlockId as string, r.blockId]),
  )
  return kernelBlockIds
    .map((id) => byKernel.get(id))
    .filter((id): id is string => id !== undefined)
}

/**
 * Resolve a `bN` ref to ONE block when the kernel handed the same id to two
 * blocks.
 *
 * This happens for real: a 61-block session measured 7 duplicated ids (b35, b36,
 * b38, b47, b53 ...), each pair carrying adjacent summary seqs. The kernel
 * assigns `bN` and our ledger only records what it was given, so the collision is
 * upstream. `find()` silently returned whichever came first, which means
 * `compress({ content: [{ startSeq: "b53" }] })` could distill a block the model
 * did not mean — a wrong-but-plausible outcome, the worst kind.
 *
 * The rule is deterministic and matches what the model can see: prefer a summary
 * that is still ON the surface (that is the one it was shown), and among those
 * the newest. Only when none is visible fall back to the ledger order's newest.
 */
function pickKernelEntry(
  session: Session,
  kernelBlockId: string,
): AcpBlockRegistryEntry | undefined {
  const all = blockRegistry(session).filter((entry) => entry.kernelBlockId === kernelBlockId)
  if (all.length <= 1) return all[0]
  const surfaceSeqs = new Set<number>(session.surface.nodes as readonly number[])
  const visible = all.filter((entry) => entry.summarySeq !== null && surfaceSeqs.has(entry.summarySeq))
  const pool = visible.length > 0 ? visible : all
  return pool.reduce((best, entry) =>
    ((entry.summarySeq ?? -1) > (best.summarySeq ?? -1) ? entry : best))
}

/**
 * Resolve a kernel block ref (`bN`) — as shown by the model tool `acp_status`
 * (kernel `buildStatusReport` renders `block.blockId`) — to the durable
 * compaction id the recall tool accepts. Returns null when `bN` is
 * not an exact registry key (unknown ref). Only matches the canonical `bN`
 * form (`/^b\d+$/`); anything else is not a kernel ref and returns null so the
 * caller falls back to its compaction-id prefix match.
 */
export function blockIdOfKernelRef(session: Session, kernelRef: string): string | null {
  if (!/^b\d+$/.test(kernelRef)) return null
  return pickKernelEntry(session, kernelRef)?.blockId ?? null
}

/** The checkpoint summary seq of an ACTIVE kernel block (`bN`), or null. */
export function summarySeqOfKernelBlock(session: Session, kernelBlockId: string): number | null {
  const entry = pickKernelEntry(session, kernelBlockId)
  return entry?.active ? entry.summarySeq : null
}

/** The durable block whose checkpoint node sits at `seq` (or null). */
function checkpointBlockIdOf(events: readonly SessionEvent[], seq: number): string | null {
  const event = events[seq]
  if (event === undefined) return null
  // Both host checkpoint shapes (issue #168) via the shared extractor.
  return checkpointCompactionIdOf(event)
}

/**
 * The shadowed seqs of a block, recursing into distilled parent blocks: a
 * tier-2 block shadows its parent's checkpoint node, so recovering its
 * originals requires expanding that node into the parent block's own shadowed
 * seqs. Cycle-safe (a block can never be its own ancestor).
 */
export function expandShadowedSeqs(session: Session, blockId: string): number[] {
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  const byId = new Map(ledger.map((entry) => [entry.blockId, entry]))
  const root = byId.get(blockId)
  if (root === undefined) return []
  const out: number[] = []
  const seen = new Set<string>()
  const visit = (entry: AcpBlockLedgerEntry): void => {
    if (seen.has(entry.blockId)) return
    seen.add(entry.blockId)
    for (const seq of entry.shadowedSeqs) {
      const childId = checkpointBlockIdOf(sessionEventsOf(session), seq)
      const child = childId === null ? undefined : byId.get(childId)
      if (child !== undefined) visit(child)
      else out.push(seq)
    }
  }
  visit(root)
  return out
}

/**
 * Default page size for a recall block read (#112): a block shadowing hundreds of
 * messages used to be returned whole in ONE tool result — big enough to
 * flood the context window or get silently trimmed by the host's
 * tool-result pruner before the model ever saw the tail. One page per call
 * keeps every recovery usable; `offset` walks the rest.
 *
 * A page is bounded by BOTH this message count and a rendered-character
 * budget ({@link DEFAULT_DECOMPRESS_PAGE_CHARS}). Count alone was not enough:
 * the host's `dsh-compaction-tool-result-pruner` (docs/dsh-porting-analysis.md)
 * trims by CHARACTERS (thresholdChars 8192), so a wide page of long messages
 * still crossed that line and had its middle dropped. The char bound keeps an
 * ordinary page under the pruner threshold so it comes back intact; the
 * message count doubles as a hard ceiling so a pathological `limit` can't
 * re-open the whole-block flooding half of #112.
 */
export const DEFAULT_DECOMPRESS_PAGE = 100

/**
 * Rendered-character budget per recall page (#112). Kept below the host's
 * tool-result pruner threshold (8192, docs/dsh-porting-analysis.md) with
 * headroom for the block header, the `[seq N]` prefixes, and the continue hint,
 * so a normal page survives intact instead of middle-trimmed. Deliberately NOT
 * tied to the kernel's `config.truncate.threshold`: that knob truncates a single
 * oversized tool output during compression, whereas the host pruner trims our
 * whole recall result — different mechanisms, different thresholds.
 */
export const DEFAULT_DECOMPRESS_PAGE_CHARS = 7000

export interface DecompressPage {
  /** Requested offset floored to >= 0; reported as-is when it lands past the end. */
  offset: number
  /** Limit actually applied (clamped to [1, DEFAULT_DECOMPRESS_PAGE]). */
  limit: number
  /** Total shadowed messages in the block (tier-expanded). */
  total: number
  /** This page's shadowed seqs, in expansion order. */
  seqs: number[]
  /** True when no further page follows this one. */
  exhausted: boolean
}

/**
 * Slice a block's expanded shadowed-seq list into one page. A page holds at most
 * `limit` messages AND at most `charBudget` rendered characters, where
 * `renderLen(seq)` reports each message's on-the-wire length (0 when it carries
 * no text). Seqs whose original carries no text still occupy a slot, so `offset`
 * stays a stable continuation index across calls while the log is frozen.
 * Out-of-range / negative / non-finite values clamp instead of failing (optional
 * convenience params, not semantic boundaries); non-numeric input falls back to
 * the default rather than leaking NaN into the result. The first message of the
 * page is always included even if it alone exceeds the budget, so a walk always
 * makes progress past a single giant message.
 */
export function sliceDecompressPage(
  expanded: number[],
  offset: number,
  limit: number,
  charBudget: number,
  renderLen: (seq: number) => number,
): DecompressPage {
  const offN = typeof offset === 'number' ? offset : Number(offset)
  const safeOffset = Number.isFinite(offN) && offN > 0 ? Math.floor(offN) : 0
  const limN = typeof limit === 'number' ? limit : Number(limit)
  const safeLimit = Number.isFinite(limN) && limN >= 1 ? Math.min(Math.floor(limN), DEFAULT_DECOMPRESS_PAGE) : DEFAULT_DECOMPRESS_PAGE
  const start = Math.min(safeOffset, expanded.length)
  const endCap = Math.min(start + safeLimit, expanded.length)
  let end = start
  let acc = 0
  for (let i = start; i < endCap; i += 1) {
    const seq = expanded[i]!
    const len = renderLen(seq)
    // Stop only once we've already taken at least one message and the next
    // would push the page over the budget — guarantees forward progress.
    if (i > start && acc + len > charBudget) break
    acc += len
    end = i + 1
  }
  // Report the requested offset (floored to >= 0), not the length-clamped slice
  // start: when the caller asks past the end, naming the offset they actually
  // passed ("offset 500 is past the end") is clearer than the clamped position.
  return { offset: safeOffset, limit: safeLimit, total: expanded.length, seqs: expanded.slice(start, end), exhausted: end >= expanded.length }
}
