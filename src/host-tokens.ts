/**
 * Host-vocabulary token pricing for the durable shadow-price protocol.
 *
 * The host token-meter prices every appended message with a fixed flat-4
 * heuristic (`estimateContent` / `estimateMessage` in `dsh-token-meter`) and
 * the producer contract requires every `compaction/summary`/`compaction/prune`
 * `shadowedTokenCount` claim to be derived from the SAME estimator. Writing
 * claims with the engine's CJK-aware `defaultCountTokens` overdraws the meter
 * on CJK-heavy sessions and permanently bricks them (live session
 * `the bricked session`, issue #54; AGENTS.md rule 12 — `defaultCountTokens` is
 * display currency, NEVER event currency).
 *
 * This module prices claims in the host's vocabulary: it prefers the live
 * meter's own per-node FIXED-HEURISTIC prices (`ctx.tokenMeter.measure(session)`
 * nodes' `heuristicTokens` — the same basis the projection ledger accumulates
 * appends with, so the claim is exact by construction) and falls back to the
 * host's published estimator (`@deepseek-ai/dsh-token-meter/estimate`, the
 * subpath the meter service itself prices with) when the meter is unreachable.
 * The fallback used to be a byte-for-byte copy of `estimateContent` /
 * `estimateMessage`, and it had already drifted twice on the current host line
 * while the suite stayed green — the mirror only runs when the meter does not
 * answer, and most calls reach the meter: the host's `estimateContent` has no
 * `tool-result` arm (such a block prices as its whole JSON structure, not its
 * content recursively) and `estimateMessage` sends a system-role message to
 * `estimateSystemMessage` (total chars, no per-block overhead). A copy that
 * keeps the older arms mis-quotes a fallback claim by hundreds of tokens — the
 * #54 class of bug. The host subpath exists on every version inside the peer
 * band (verified against the registry across 0.1.7-alpha.2 through
 * 0.2.3-alpha.3), so importing it costs nothing and a host-side change to the
 * heuristic now moves our claims with it instead of leaving a copy behind.
 *
 * Two vocabularies share the meter's node since DSH 0.1.2: `tokens` carries
 * the measured route's request pressure (image occurrences re-priced with the
 * route's declared visual tokens) while `heuristicTokens` keeps the fixed
 * flat-4 heuristic the ledger prices appends with. The claim MUST read
 * `heuristicTokens`: a routed `tokens` claim overstates the replaced range
 * against its own ledger accumulation and folds `messageTokens` negative —
 * the same session-bricking schema rejection as #54, through the image-route
 * channel (issue #103). Older hosts (0.1.0/0.1.1 lines) expose a single
 * `tokens` field that IS the fixed heuristic, so the fallback reads it.
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { estimateMessage, estimateStructuralBlock } from '@deepseek-ai/dsh-token-meter/estimate'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { eventAtOf } from './session-events.ts'

/**
 * The host estimator prices a tool-call block by reading `block.arguments.length`
 * — the wire shape its own type declares (`ToolCallBlock.arguments: string`).
 * A tool row whose arguments were logged as an ALREADY-PARSED object (what the
 * PTC/code-mode executor hands through, and the shape `src/messages.ts` accepts
 * on the way in) makes that read `undefined`, and one such block turns the WHOLE
 * message price into `NaN`. `dsh-session` then rejects the derived
 * `compaction/prune` append as non-JSON-serializable, so a fold over a code-mode
 * turn dies inside its own transaction and the pair stays resident — measured on
 * `tests/ptc-pair-hiding.test.ts` PTC-HIDE-5/7.
 *
 * Re-pricing that message with the field in the shape the estimator was written
 * for — the JSON text the provider would have received — keeps the number inside
 * the host's own heuristic over the host's own bytes; nothing here substitutes a
 * second counter (rule 12). Anything that STILL fails to land on a finite number
 * prices as 0 rather than poisoning the shadow-price ledger.
 */
function stringifyToolArguments(value: unknown): string {
  if (value === undefined) return ''
  try {
    const json = JSON.stringify(value)
    return typeof json === 'string' ? json : String(value)
  } catch {
    // Circular payloads still carry a byte cost the estimator can read; the point
    // is a finite claim, not an exact one.
    return String(value)
  }
}

function estimateMessageFinite(message: Message): number {
  const blocks = message.content
  if (!Array.isArray(blocks)) {
    const flat = estimateMessage(message)
    return Number.isFinite(flat) ? flat : 0
  }
  let normalized: ContentBlock[] | null = null
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as { type?: unknown; arguments?: unknown } | undefined
    if (block?.type !== 'tool-call' || typeof block.arguments === 'string') continue
    normalized ??= [...blocks]
    normalized[i] = { ...blocks[i], arguments: stringifyToolArguments(block.arguments) } as ContentBlock
  }
  const priced = normalized === null
    ? estimateMessage(message)
    : estimateMessage({ ...message, content: normalized })
  return Number.isFinite(priced) ? priced : 0
}

/**
 * Host price of ONE session event: project it through the host's
 * `deriveEventMessage` (null for non-surface events and empty-content assistant
 * messages) and price the derived message with the host's own estimator; a null
 * derive prices to 0. The system-role arm comes for free — `estimateMessage`
 * dispatches on the message's role, so a shadowed `system/message` node is
 * priced the way the host prices it (total chars, no per-block overhead).
 */
export function hostPriceEvent(event: SessionEvent): number {
  const message = deriveEventMessage(event)
  return message === null ? 0 : estimateMessageFinite(message)
}

/** Host price of a set of surface seqs (the fallback claim computation). */
export function shadowedHostTokens(session: Session, seqs: readonly number[]): number {
  let total = 0
  for (const seq of seqs) {
    const event = eventAtOf(session, seq)
    if (event !== undefined) total += hostPriceEvent(event)
  }
  return total
}

/**
 * Fixed-heuristic price of the media blocks reachable in `blocks` (any nesting
 * depth, tool results included), priced by the host's own
 * `estimateStructuralBlock` — the arm the host's pricing takes for an image/file
 * reference, "whose request price is route-owned rather than fixed", and which
 * strips an image's `offloaded` mark before serializing so the reference is
 * priced, not the payload.
 *
 * Used as the media price whenever the meter reports no routed surcharge for the
 * seq — which is every host today — so a media-bearing span is never priced as
 * if the picture were free. It is a DISPLAY price only; it must never reach a
 * `shadowedTokenCount` claim (rule 12).
 */
export function hostMediaStructuralPrice(blocks: unknown): number {
  if (!Array.isArray(blocks)) return 0
  let tokens = 0
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { type?: unknown; content?: unknown }
    if (b.type === 'image' || b.type === 'file') {
      tokens += estimateStructuralBlock(block as Parameters<typeof estimateStructuralBlock>[0])
    } else if (Array.isArray(b.content)) {
      tokens += hostMediaStructuralPrice(b.content)
    }
  }
  return tokens
}

/** The slice of the live meter's measurement the engine may price from. */
interface TokenMeterLike {
  measure(session: Session): {
    nodes: ReadonlyArray<{
      seq: number
      /**
       * Request pressure for the exact projected message under the measured
       * route: a media occurrence carries the route's declared visual price
       * when the routed adapter declares one, the fixed heuristic otherwise.
       * The host reads THIS field for trigger, retention and range selection.
       */
      tokens: number
      /**
       * Fixed-heuristic price of the same message, independent of any route
       * (the shadow-price ledger basis). Together with `tokens` it is the only
       * media signal the public node exposes — see `mediaPriceViaMeter`.
       */
      heuristicTokens?: number
    }>
  }
}

/**
 * Provider-anchored MEDIA price per surface seq, read from the host meter.
 *
 * An `image`/`file` block carries no characters, so every text-based estimator
 * prices it at zero while the provider still bills it. The only media signal the
 * meter's public node exposes is the gap between its two prices: `tokens` is the
 * route-priced request pressure — a media occurrence carries the adapter's
 * declared visual price when there is one, which is why the host itself reads
 * this field for range selection — and `heuristicTokens` is the route-independent
 * fixed heuristic. Their difference is exactly the routed surcharge the host
 * already charged the route.
 *
 * That difference is ZERO on every adapter that declares no visual price (all
 * production adapters today, and the pinned test meter), so callers ADD the
 * fixed-heuristic `hostMediaStructuralPrice` on top instead of reading an absent
 * surcharge as a free image. Without this pair a picture-heavy span looked free
 * in the compressible-range table and the model ranked it last (issue #117).
 *
 * Where this price may be used: USAGE accounting only (range-table tokens,
 * display). It must NEVER feed a `shadowedTokenCount` claim — the host's
 * projection folds those with its own fixed heuristic and a routed price
 * overstates the claim, folding the projection negative on image ranges
 * (issue #103, the image-route channel of the #54 brick; rule 12).
 *
 * Returns an empty map when the meter is absent, when a measurement throws
 * (step-less logs), or when the meter exposes no media fields (older line) —
 * which degrades to the previous text-only behaviour.
 */
export function mediaPriceViaMeter(
  session: Session,
  ctx?: { get?(name: string): unknown } | null,
): ReadonlyMap<number, number> {
  const prices = new Map<number, number>()
  try {
    const meter = ctx?.get?.('tokenMeter') as TokenMeterLike | undefined
    if (meter?.measure === undefined) return prices
    for (const node of meter.measure(session).nodes) {
      const heuristic = node.heuristicTokens ?? node.tokens
      const routed = node.tokens - heuristic
      if (routed > 0) prices.set(node.seq, routed)
    }
  } catch {
    // Older meter shapes and step-less logs: no media surcharge available.
  }
  return prices
}

/**
 * Claim price for `seqs` in the host's vocabulary. Prefers the live meter's
 * own per-node FIXED-HEURISTIC prices when `ctx.tokenMeter` is reachable and
 * covers every shadowed seq (exact by construction — the ledger's
 * `foldSurfaceProjection` accumulates appends with the same fixed heuristic,
 * so the claim and the ledger stay in agreement; follows host estimator
 * changes automatically). `node.heuristicTokens` is that basis since DSH 0.1.2;
 * `node.tokens` there is the measured route's REQUEST pressure (image
 * occurrences carry the route's visual price via `priceSurface`) and MUST NOT
 * be claimed — reading it overstates the claim and folds the host projection
 * negative on image-containing ranges (issue #103, the image-route channel of
 * the #54 brick). Older meters expose a single `tokens` field that IS the
 * fixed heuristic, so `heuristicTokens ?? tokens` covers both shapes. ANY
 * failure — meter absent, `measure` throwing (e.g. a step-less log), or a seq
 * missing from the measurement — falls back to the host's own published
 * estimator. Never returns
 * a `defaultCountTokens` price (rule 12).
 */
export function shadowedTokensViaMeter(
  session: Session,
  seqs: readonly number[],
  ctx?: { get?(name: string): unknown } | null,
): number {
  try {
    const meter = ctx?.get?.('tokenMeter') as TokenMeterLike | undefined
    if (meter?.measure !== undefined) {
      const bySeq = new Map(meter.measure(session).nodes.map((node) => [node.seq, node.heuristicTokens ?? node.tokens]))
      let total = 0
      let missing = false
      for (const seq of seqs) {
        const tokens = bySeq.get(seq)
        // A non-finite node price is the same estimator shape defect (a tool-call
        // row logged with parsed arguments), not a seq the meter can answer for:
        // claiming it would append a `NaN` shadow price and brick the log the way
        // the #54 overdraw did. Treat it as missing and let the estimator fallback
        // re-price the span in the host vocabulary.
        if (tokens === undefined || !Number.isFinite(tokens)) {
          missing = true
          break
        }
        total += tokens
      }
      if (!missing && Number.isFinite(total)) return total
    }
  } catch {
    // Fall through to the host estimator — that IS the host vocabulary.
  }
  return shadowedHostTokens(session, seqs)
}
