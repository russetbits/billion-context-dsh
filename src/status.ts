export const statusParameters = {
  detail: {
    type: 'string' as const,
    enum: ['overview', 'compressed', 'visible', 'messages'] as const,
    description: DEFAULT_TOOL_PARAM_TEXTS['acpStatus.detail'],
  },
  tool: {
    type: 'string' as const,
    description: DEFAULT_TOOL_PARAM_TEXTS['acpStatus.tool'],
  },
  sort: {
    type: 'string' as const,
    enum: ['size', 'time', 'tool', 'age'] as const,
    description: DEFAULT_TOOL_PARAM_TEXTS['acpStatus.sort'],
  },
  limit: {
    type: 'integer' as const,
    description: DEFAULT_TOOL_PARAM_TEXTS['acpStatus.limit'],
  },
}

import { buildStatusReport, defaultCountTokens } from './kernel/index.ts'

import { kernelConfigFor, foldPricingFor } from './config.ts'
import { emergencyCapSpent, resolveTokenCount } from './nudge.ts'

import { attachmentsOfEvent } from './messages.ts'
import { allLogMessages, buildToolCallIndex, eventsToCoreMessages, isCheckpointNode, surfaceEventsOf } from './messages.ts'
import { caliberNameOf, displayInflation, lastFoldBillOf, lastRequestInput, peakRequestInput, providerUsage, totalRequestInput, foldAwaitingBill, billPredatesLatestRewrite } from './usage.ts'
import { buildCompressibleSeqRanges, rebuildBlockLedger, MIN_CONDENSE_SPAN_TOKENS, actionableFoldVolume, surfaceCarrierEntries, surfaceSummary } from './region.ts'
import { sessionEventsOf } from './session-events.ts'
import { DEFAULT_TOOL_PARAM_TEXTS } from './prompts.ts'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { hostCeilingOf } from './window.ts'
import { ToolEnvironment, TextOutput, requireAgent, resolveEffectiveWindow } from './shared.ts'
import { unwrapEnvelope } from './compress-args.ts'

export interface StatusArgs {
  /** One-word drilldown selector — the only form exposed to the model. */
  detail?: 'overview' | 'compressed' | 'visible' | 'messages'
  /** INTERNAL: kernel `buildStatusReport` speaks scope/view; never in the schema. */
  scope?: 'compressed' | 'uncompressed'
  view?: 'ranges' | 'messages'
  tool?: string
  sort?: 'size' | 'time' | 'tool' | 'age'
  limit?: number
}

/**
 * A-5（2026-11-23）：把 `detail` 展开成 kernel 的 scope/view 组合。
 *
 * drift 的根源是「两个参数要配对」：kernel 的 `view`/`tool`/`sort` 只在
 * `scope:"uncompressed"` 下有意义，模型给错组合时 kernel 静默忽略 —— 于是它
 * 以为查了、其实拿到的是同一份 overview。一个词选一种视图，把配对从模型手里
 * 拿走：模型面只有 `detail`，`scope`/`view` 退回纯内部词汇（schema 里不声明，
 * commit 8ad126b）；未给 `detail` 的调用原样透传给 kernel（内部/脚本调用面）。
 */
function applyDetailAlias(args: StatusArgs): StatusArgs {
  const { detail, ...rest } = args
  if (detail === undefined) return args
  switch (detail) {
    case 'compressed': return { ...rest, scope: 'compressed' }
    case 'visible': return { ...rest, scope: 'uncompressed', view: rest.view ?? 'ranges' }
    case 'messages': return { ...rest, scope: 'uncompressed', view: rest.view ?? 'messages' }
    default: return rest // 'overview' — the bare report
  }
}

export async function handleStatus(env: ToolEnvironment, rawArgs: StatusArgs, exec: ToolRunContext): Promise<TextOutput> {
  // The model channel may wrap ANY tool's args under `{ arguments: {…} }`;
  // peel it or drilldown params never reach buildStatusReport (live-verified
  // `{"arguments":{"scope":"compressed"}}` silently rendered the overview).
  const args = applyDetailAlias(unwrapEnvelope<StatusArgs>(rawArgs))
  const agent = requireAgent(exec)
  const session = agent.session
  const state = env.store.stateFor(session)
  const surface = surfaceEventsOf(session)
  // One tool-call index for both projections below (P2-5): tool/result
  // toolName/toolCallId are backfilled from the assistant tool-calls.
  const toolNames = buildToolCallIndex(surface)
  const coreMessages = allLogMessages(session)
  const surfaceMessages = eventsToCoreMessages(surface, toolNames)
  const tokenCount = resolveTokenCount(agent, surfaceMessages)
  const window = await resolveEffectiveWindow(env, agent)
  const config = kernelConfigFor({
    ...env,
    modelContextLimit: window.limit,
    modelContextRawLimit: window.rawLimit ?? window.limit,
    outputReservationTokens: window.outputReserved ?? 0,
    hostCompactionCeilingTokens: hostCeilingOf(window),
  })
  // Run the same pipeline the context transform runs, so what acp_status
  // reports matches what the model actually receives. The returned turn.state
  // carries the freshly assigned refs; it is NOT persisted — acp_status is a
  // read-only view, and env.store.set would advance the nudge baseline a
  // second time in the same turn (design §6.1 P2-2).
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount })
  // Status messages = visible surface EXCLUDING checkpoint summary nodes (P1-3).
  const statusMessages = eventsToCoreMessages(
    surface.filter((event) => isCheckpointNode(event) === false),
    toolNames,
  )
  // Upstream-aligned: the kernel renders the breakdown (percentages of the
  // VISIBLE total — no window semantics; drilldown scope/view/tool/sort/limit
  // pass through verbatim); the engine only appends the nudge decision line,
  // the DSH Surface anchor, and — in drilldown mode — the mN-vs-seq note.
  // `active` is not "still in the request". A block keeps its state entry after a later fold
  // folds its OWN summary node away (an emergency fold does that whenever it does not guard
  // live carriers), and the kernel sums every active block's summary — a real session read
  // `218K summaries` beside a 106K prompt. The engine owns the surface, so it hands the kernel
  // the ids whose carriers are still on it; the kernel never guesses, and an in-memory host
  // simply passes nothing and keeps the old arithmetic.
  const visibleSummaryIds = new Set(
    surfaceCarrierEntries(session)
      .map((carrier) => carrier.entry.kernelBlockId)
      .filter((id): id is string => typeof id === 'string'),
  )
  const report = buildStatusReport(turn.state, statusMessages, defaultCountTokens, {
    ...args,
    visibleSummaryIds,
  })
  const lines = [report]
  // 2026-12-10: the same honesty the nudge table owes. `acp_status` listed the foldable
  // rows and said nothing about the spans below the per-range floor, so a fragmented
  // surface read as "nothing left to do" when `condense` could still fold it. Counted
  // here (the engine owns the surface; the kernel only ever sees its own recommendations)
  // and printed as its own line so no reader mistakes it for a row.
  {
    const refs = turn.state.messageRefs
    const byRaw = refs.byRaw
    let first: number | undefined
    let last: number | undefined
    for (const seq of session.surface.nodes) {
      if (byRaw[String(seq)] === undefined) continue
      first ??= seq
      last = seq
    }
    if (first !== undefined && last !== undefined) {
      const all = buildCompressibleSeqRanges(
        session,
        { ranges: [{ startRef: byRaw[String(first)]!, endRef: byRaw[String(last)]! }], refs: { byRef: refs.byRef } },
        { foldStaleInstructionRows: true },
      )
      const stranded = all.filter((range) => range.tokens < MIN_CONDENSE_SPAN_TOKENS)
      if (stranded.length > 0) {
        const total = stranded.reduce((sum, range) => sum + range.tokens, 0)
        lines.push('', 'Below the per-range floor: ' + stranded.length + ' span(s), ~' + Math.round(total) + 't in total — no span is large enough to be a row of its own, but `condense` folds the oldest prefix and absorbs them into that batch, so they are reachable.')
      }
    }
  }
  // Mirror upstream pi (`if (args.scope) return base`): a drilldown request
  // answers with the kernel report alone — the nudge decision line is an
  // overview concept. The Surface anchor stays in ALL modes: it is the model's
  // compressible-ref locator (design P2-1).
  if (args.scope === undefined) {
    const nudge = turn.nudge
    if (nudge !== undefined) {
      // Verdict and reason both come straight from the kernel. The engine-side "muted"
      // hedging existed only because the benefit floor could veto a gate that had already
      // decided to fire — a status line arguing with the injection it described. That
      // floor is gone (2026-12-14), so the panel and the model's nudge cannot disagree.
      //
      // One engine-side silence is NOT a veto and must be disclosed (audit B5,
      // 2026-12-14, session-38a22620 seq 26189): `buildNudge` returns null while a fold
      // awaits its bill (or the newest bill predates the latest rewrite), and the matrix
      // above does not know that. Printing "ACTIVE" there promised an injection that
      // could not come; name the hold instead of hiding it.
      const hold = !nudge.shouldInject
        ? undefined
        : foldAwaitingBill(session)
          ? 'waiting for the post-fold bill'
          : billPredatesLatestRewrite(session)
            ? 'the newest bill predates the latest rewrite'
            : emergencyCapSpent(session)
              ? 'the per-turn emergency budget is spent'
              : undefined
      const verdict = nudge.shouldInject ? (hold === undefined ? 'ACTIVE' : `ACTIVE (engine will skip: ${hold})`) : 'idle'
      // The idle reason already starts with `idle:` — printing the verdict too read
      // `Nudge: idle — idle: …` (round-2 audit 2026-12-15). ACTIVE still needs both:
      // the verdict carries the hold, the reason carries the numbers.
      lines.push('', nudge.shouldInject ? `Nudge: ${verdict} — ${nudge.reason}` : `Nudge: ${nudge.reason}`)
    }
    // Issue #60 P2: the model's only route to T2/T3 distillation is a LIVE
    // checkpoint seq — but acp_status (kernel buildStatusReport) is blind to
    // summary nodes (they are excluded as messages, rule 9) and shows only bN
    // refs. Append an engine-side mapping bN → checkpoint seq for ACTIVE
    // blocks (only active blocks are distillable). Appending is the
    // kernel-alignment contract: the kernel owns the report text, the engine
    // owns the wiring — this row is wiring, never a rewrite of the report.
    // `active` alone is NOT "still on the surface": it means "no parent block consumed it"
    // (region.ts blockRegistry). A plain fold can swallow a summary node while leaving its
    // block active — emergency folds still do, because compactForOverflow never calls
    // liveCheckpointCarriersInSpan. On a real session that drifted this way this row listed 61
    // blocks, 58 of them pointing at seqs that no longer exist, under a label telling the model
    // to compress them. Those seqs resolve to nothing, so the distill attempt is a guaranteed
    // failure the model cannot diagnose. `surfaceCarrierEntries` is the single predicate for
    // "active AND its carrier node is on the surface"; the nudge's barrier count and the
    // breakdown above read the same one, so the three surfaces cannot disagree.
    const carriersOnSurface = surfaceCarrierEntries(session)
    const checkpointRows = carriersOnSurface
      .filter((carrier) => carrier.entry.kernelBlockId !== null)
      .map((carrier) => `${carrier.entry.kernelBlockId} → seq ${carrier.entry.summarySeq}`)
    if (checkpointRows.length > 0) {
      lines.push('', `Checkpoint seqs (active blocks — compress a checkpoint seq to distill it): ${checkpointRows.join(', ')}`)
    }
    // A second backend on the same session (the host root `compaction-basic` — its
    // `disabled: true` row can be dropped, or a realm-local fallback) writes its own
    // `compaction/summary` events. Those blocks never entered the kernel store, so
    // they carry NO `bN`: naming one as a distill boundary is a guaranteed failure.
    // They are listed as `native (seq …)` so the model sees that a compression it
    // did not write exists, and does not go looking for a ref that was never issued
    // (measured live: two rows both reading `b3`, one native 112.9K and one engine
    // 2.2K, before the namespaces were separated).
    const nativeRows = carriersOnSurface
      .filter((carrier) => carrier.entry.native)
      .map((carrier) => `seq ${carrier.entry.summarySeq} (${carrier.entry.shadowedTokenCount}t shadowed)`)
    if (nativeRows.length > 0) {
      // The kernel report ABOVE numbers every summary message it sees, foreign ones
      // included. Since `src/state.ts` builds a native entry's `kernelBlockId` as
      // `native-${blockId}`, such a block now shows up as `native-…` there rather than
      // as a colliding `bN`; the warning below is kept as a belt-and-braces statement
      // for the space the model may still see. The model must not read two ref spaces as
      // one: either ref reads the originals through `recall`, but as a compress boundary
      // it is refused ("is not an active block"). The row names only
      // tools this host exposes: `decompress` and `search_context` were merged into
      // `recall`, and copy that names a retired tool sends the model on a call that
      // cannot happen — in PTC mode it fails silently (rule 21).
      lines.push('', `Foreign compactions (another backend wrote these — no engine bN ref, not distillable): ${nativeRows.join(', ')}. The kernel report above may number one of them bN in ITS own space: that ref reads the originals through recall but is NOT a compress boundary.`)
    }
    // Two calibers meet in this report: the pressure/nudge line is
    // provider-anchored (the session projection, where images and files carry
    // the live route's price) while the breakdown above is a text-only
    // estimate. They legitimately disagree on media-heavy sessions, and a model
    // reads that disagreement as a broken number unless it is told which is
    // which (issue #117). Emitted only when the surface actually carries media,
    // so a text-only session keeps the kernel report untouched.
    const mediaOnSurface = surface.some((event) => {
      const counts = attachmentsOfEvent(event)
      return counts.images + counts.files > 0
    })
    if (mediaOnSurface) {
      lines.push(
        '',
        'Note: the pressure line is provider-anchored (images/files priced by the live route); the breakdown above is a text-only estimate. They can differ on media-heavy sessions.',
      )
    }
  }
    // Provider-anchored billing: an engine append, never a rewrite of the kernel
    // report (rule 9). The two calibers a compression decision needs: cumulative
    // uncached vs cache-read, and peak vs total request input. A replace invalidates
    // the prefix from its rewrite point, so a compress that rewrites early re-reads
    // the whole remainder on the next request — that is the cost the model cannot
    // see otherwise.
    const usage = providerUsage(agent)
    if (usage !== undefined) {
      lines.push(
        '',
        `Provider usage (cumulative): ${usage.uncachedInputTokens} uncached input | ${usage.cacheReadTokens} cache read | ${usage.cacheWriteTokens} cache write | ${usage.outputTokens} output`,
      )
      lines.push('', `Total request input: ${totalRequestInput(usage)}`)
    }
    // Live vs peak vs room — the paper’s measurement vocabulary (arXiv 2611.05306
    // §2.4 separates total length from PEAK length, and names a "compaction
    // threshold"), made actionable here: a durable replace costs a near-full
    // re-prefill of whatever stays live, so the model cannot decide whether a
    // fold pays without knowing the live size and the remaining room. Read from
    // the log, so it works without a tokenMeter. Rule 9 used to keep window
    // semantics human-side only; measured fold pricing moved them to the model.
    const live = lastRequestInput(session)
    // Same caliber as `live`/`peak`/`window`: every threshold and size printed here is
    // converted to the provider-billed count, so a floor, a row size, and a live figure
    // can be compared without silently mixing two token vocabularies (an earlier pass P3). The
    // gate itself still runs on the local count — only the printed number converts.
    // DISPLAY ratio (a review pass F2): this panel is read next to the nudge's range table,
    // which prices rows with `displayInflation` — the measured ratio without the safety
    // floor. Using the floor here printed `provider-est (x1.05)` beside rows priced at
    // x0.69 in the SAME turn: a 1.52x gap between two numbers the model is meant to
    // compare. The gate (`condense-elect`) keeps `billedRatioOf` — it must stay
    // conservative; only the printed conversion follows the measurement.
    const displayRatio = displayInflation(session)
    const billedRatio = displayRatio ?? 1
    const caliber = caliberNameOf(displayRatio)
    const billed = (tokens: number): number => Math.round(tokens * billedRatio)
    const peak = peakRequestInput(session)
    const statusWindow = env.windowFor !== undefined ? await env.windowFor(agent) : undefined
    const contextLimit = statusWindow?.limit ?? env.modelContextLimit
    const sizeParts: string[] = []
    if (live > 0) sizeParts.push(`live ${live}`)
    if (peak > 0) sizeParts.push(`peak ${peak}`)
    // Every fold leaves a permanent un-foldable summary barrier, so fold count is a
    // resource the model spends: more barriers means smaller eligible stretches
    // later, which is how a long session ends up refusing everything (Q5). Cheap
    // because the ledger is snapshot-cached (rule 14).
    const folds = rebuildBlockLedger(sessionEventsOf(session)).length
    if (folds > 0) {
      // A spent resource: more barriers means smaller eligible stretches later,
      // which is how a long session ends up refusing everything. No unlock number is
      // printed here — the a review passs showed a fold count never measured the
      // debt it claimed (a barrier is a note, not a floor-sized hole), and whether
      // the engine may fold below the floor is read from the live rows instead.
      lines.push('', `Fold barriers: ${folds} (each splits the surface and can never be folded again) — fewer, larger folds preserve room for later folds`)
      if (folds >= 2) {
        // The fragmentation failure mode, stated where the model looks BEFORE calling: a
        // surface of many sub-minimum gaps has no plain fold left, and the only move
        // that still works is an EXPLICIT tier-2 distill — a plain condense refuses to
        // fold across carriers. Kept on its own line so it is never read as a range row.
        lines.push(`  obstacle: when every foldable gap is under the ${billed(MIN_CONDENSE_SPAN_TOKENS)}t a normal fold needs (the nudge table prints each row's size), distill the carriers explicitly instead — compress({ content: [{ startSeq: 'b1', endSeq: 'bN', summary }] }) over the carrier seqs acp_status's Checkpoint seqs row shows; the block-id boundaries are the tier-2 distill path, and the originals behind those carriers stay recall-readable (recall({ blockId }) pages them back).`)
      }
    }
    if (contextLimit > 0 && live > 0) {
      // One denominator per number, each named. `live` and `peak` are BILLED provider
      // counts (the request header), so they get no caliber hedge; the denominator that
      // used to be printed here was the HOST's trigger line (raw×0.8, or raw−headroom),
      // which made the same session read 59% against 262144 in the host UI and near-full
      // here, and the operator had no way to tell which of the two was lying. So: raw
      // window with its occupancy, the host's own trigger line with its occupancy, and
      // the room until the host takes the session over.
      // `rawLimit` is the RAW route capacity and exists even when no reservation was
      // applied — printing it alone would drop the output reservation (rule 9) from the
      // denominator and show "room" the provider cannot actually honour. So the printed
      // window is always our sustainable input budget (`contextLimit`); `rawLimit` only
      // tells the reader how much of it the reservation and the host trigger line took.
      const rawWindow = statusWindow?.rawLimit
      const ceilingApplied = statusWindow?.hostCeilingByRatio !== undefined
      const pct = (tokens: number, over: number): string => over > 0 ? `${Math.round((tokens / over) * 100)}%` : '?'
      // ONE denominator for every percentage here: the raw window. The earlier row mixed
      // denominators and mislabelled them — `host takes the session at 196608 (93% of raw)`
      // divided by 196608 while claiming raw as the divisor, so the operator read an
      // occupancy no measurement produced. Absolute token counts stay absolute; only the
      // percent is window-relative, exactly like the nudge frame line.
      if (rawWindow !== undefined && rawWindow > contextLimit) {
        sizeParts.push(`window ${rawWindow} (${pct(live, rawWindow)} used)`)
        sizeParts.push(ceilingApplied
          ? `host takes the session at ${contextLimit} (${pct(contextLimit, rawWindow)} of the window)`
          : `our budget ends at ${contextLimit} (${pct(contextLimit, rawWindow)} of the window)`)
        const room = Math.max(0, contextLimit - live)
        sizeParts.push(`room ${room} to that line (${pct(room, rawWindow)} of the window)`)
      } else {
        sizeParts.push(`window ${contextLimit} (${pct(live, contextLimit)} used)`, `room ${Math.max(0, contextLimit - live)}`)
      }
    }
    // G1 口径标注（M-3）：上面的 live/peak/window 都是计费与路由的真值；下面两行（折叠
    // 下限与可折量）是本引擎的 tokenCount 估算，换算系数单独标注，两者不可直接相加。
    if (sizeParts.length > 0) lines.push('', `Request input sizes: ${sizeParts.join(' | ')} (live/peak are the billed request header; the fold figures below are this engine's estimate, ${caliber})`)
    // The working-set floor is what makes a fold REFUSE, but it was only visible inside a nudge —
    // and a nudge only fires above the pressure threshold, so on a mid-pressure session the model
    // sees neither the range table nor the floor and calls `condense` blind (a review pass).
    // Printed from the SAME `foldPricingFor` the gate uses, so the number the model reads is the
    // number the gate applies. The top candidate is deliberately NOT printed: computing it runs
    // `buildCompressibleSeqRanges`, whose orphan strip APPENDS durable prune events, and this tool
    // is read-only — a status call must not change the surface it is reporting on.
    const statusPricing = foldPricingFor({ ...env, modelContextLimit: contextLimit })
    const floorTokens = statusPricing.floorTokens
    // M-3 (2026-11-25): payback is REPORTED, not gated — one definitional sentence,
    // no ceilings (they were removed from the election).
    const foldBill = lastFoldBillOf(session)
    lines.push('', `Fold payback: a printed fold cost is an UPPER bound, not a prediction — a fold re-reads everything after the rewrite point only if the provider's cache gives nothing back, and measured folds bill anywhere from ~0 up to the whole post-fold prompt. payback = fold cost / net saving in REQUESTS (reported for each range row; the condense election is gated by the working-set floor alone).${foldBill === undefined ? '' : ` Last fold in this session: quoted ~${billed(foldBill.quote)}t, actually billed ~${foldBill.billed.toLocaleString('en-US')}t${foldBill.cached === 0 ? ' (that request reused NOTHING, so its bill is the WHOLE prompt — the worst case, not the fold price)' : ` (its request reused ~${foldBill.cached.toLocaleString('en-US')}t)`}.`}`)
    if (floorTokens !== undefined && floorTokens > 0) {
      // `floorTokens` is a PROVIDER amount already (window × foldFloorPct), and `live`
      // above is the billed figure — so the two are in one caliber and NEITHER side is
      // converted here. `billed()` on the floor scaled the gate's own number a second
      // time: at a ×2.00 tokenizer gap this line printed 32,768 for a 16,384 floor and
      // put the "close to the floor" hint at 4× the real floor.
      const floorShown = floorTokens
      const close = live > 0 && live < floorShown * 2
      // The direction matters: a fold leaves EXACTLY the room it does NOT remove, so near the
      // floor a WIDER span is the one that strands the working set — the same reasoning
      // `condenseFloorRefusal` carries (a review pass: this line told the model to widen
      // into the refusal the guard then produced).
      // M-A2 (final-reviewer 2026-12-06): this line printed the REAL-rows-only framing the
      // 2026-11-29 ruling retracted, while condenseNoCandidateReason and condenseFloorRefusal
      // in THIS diff already say "the WHOLE visible figure" — two model-visible lines
      // contradicting each other is the exact trap M2/BUG-2 remove. Now states the capacity
      // caliber; floorShown was always the gate's own number (foldPricingFor().floorTokens) and stays.
      lines.push('', `Fold floor (provider tokens — window × foldFloorPct, NOT a local estimate): a fold must leave at least ~${floorShown} tokens visible on the WHOLE surface (injected rows and the note included, per the 2026-11-29 ruling), below which compress and condense both refuse${live > 0 ? ` (live is ${live}${close ? ' — close to the floor: a fold leaves exactly the room it does NOT remove, so the SMALLER span is the one that stays above the floor; better still, stop compressing' : ''})` : ''}`)
    }
    // an earlier pass G8: the kernel `ready` figure printed above sums pending tokens across
    // EVERY compressible fragment, so a barrier-rich surface can read
    // `ready: T1 816957` on a 98K-token surface while not one compliant fold could
    // reclaim any of it — the barriers split it into sub-election runs and the widest
    // candidate strands the working set. Report what ONE condense can actually take,
    // through the same gates (election minimum, working-set floor net of the host's
    // re-injection) and the same price function. Read-only by construction: this walk
    // never touches `buildCompressibleSeqRanges`, whose orphan strip APPENDS prune events.
    const actionable = actionableFoldVolume(session, 5, statusPricing)
    lines.push('', actionable.tokens > 0
      ? `Actionable fold volume (${caliber}): ${billed(actionable.tokens)}t — the largest single fold the current guards and the working-set floor allow (${actionable.runs} of ${actionable.candidates} unguarded run(s) clear the gates). The kernel ready figure above is a cross-barrier pending sum, not a foldable amount.`
      : `Actionable fold volume (${caliber}): 0t — no unguarded run clears both the ${billed(MIN_CONDENSE_SPAN_TOKENS)}t election minimum and the working-set floor, so a fold would be refused; the kernel ready figure above is a cross-barrier pending sum, not a foldable amount.`)
  // The denominator's provenance, shown whenever a host-pressure lookup ran at
  // all: the ceiling can be the HOST's trigger line, and when it is NOT the
  // model is being nudged against a budget wider than the one that will actually
  // take the session. Both cases are worth one line; an explicit
  // `modelContextLimit` leaves `hostPressureDiag` unset and prints nothing.
  if (statusWindow?.hostPressureDiag !== undefined) {
    lines.push('', statusWindow.hostHeadroom === undefined || statusWindow.hostThresholdRatio === undefined
      ? `Host pressure: no ceiling (${statusWindow.hostPressureDiag}) — the denominator is the ${statusWindow.source} window${statusWindow.outputReserved !== undefined ? ` minus ${statusWindow.outputReserved} output reservation` : ''}, which is NOT necessarily where the host auto-compacts.`
      : `Host pressure: ceiling = min(raw ${statusWindow.rawLimit ?? contextLimit}×${statusWindow.hostThresholdRatio}, raw − ${statusWindow.outputReserved ?? 0} output − ${statusWindow.hostHeadroom} host headroom) = ${contextLimit}, source ${statusWindow.hostPressureSource} (${statusWindow.hostCeilingByRatio ? 'thresholdRatio is the binding side' : 'headroom is the binding side'}; ${statusWindow.hostPressureDiag}).`)
  }
  // textOverrides self-check: a composition-row typo has no other visible
  // surface, so acp_status is where it surfaces. One line per diagnostic, and
  // nothing at all when the config is clean (no extra bytes on every request).
  if (env.textWarnings !== undefined && env.textWarnings.length > 0) {
    lines.push('', ...env.textWarnings.map((line) => `Text overrides: ${line}`))
  }
  lines.push('', `Surface: ${surfaceSummary(session)}`)
  // Drilldown rows carry kernel refs (mN, dense log-order ids) — compress
  // accepts them directly (handleCompress reverse-maps mN → live surface seq
  // via the current turn's messageRefs.byRef; issue #31). The Surface anchor
  // remains the model's compressible-seq locator for nudge-style ranges.
  if (args.scope === 'uncompressed') {
    lines.push('', 'Note: drilldown rows are kernel refs (mN) — feed them straight to compress (auto-mapped to the live surface seq); an unknown mN fails with guidance.')
  }
  return { text: lines.join('\n') }
}
