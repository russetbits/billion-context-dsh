import { runScenario } from './harness.mjs'
import { decodeSessionLog } from '../lib/zstd-frames.mjs'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { assertReleasedEventPayload, assertReleasedV1Header } from '@deepseek-ai/dsh-session-format-v0-to-v1'
// DSH 0.3.0 split the session package: `foldSurface` now lives in the Session
// store package (which also owns the `Session` class), while the pure event and
// seq-range helpers stayed in `@deepseek-ai/dsh-session`.
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { decodeSeqRanges } from '@deepseek-ai/dsh-session'
const scenarioNames = ['basic-compress', 'condense-handoff', 'nudge-rhythm', 'growth-floor-small-window', 'compress-then-decompress', 'acp-status', 'overflow-recovery', 'jsonl-compress']
const countsOf = (events) => {
  const starts = events.filter((event) => event.type === 'compaction/start').length
  const ends = events.filter((event) => event.type === 'compaction/end').length
  return { starts, ends }
}
const nudgeIndices = (requests) => {
  const list = []
  requests.forEach((request, i) => {
  if (JSON.stringify(request.body).includes('Efficiency nudge (not an overflow warning)') || JSON.stringify(request.body).includes('Context limit reached')) list.push(i + 1)
  })
  return list
}
// A nudge row STAYS on the surface for many following requests, so a marker hit in the
// wire proves the row is visible, not that this step injected it. Pacing is the delta:
// one entry per request that gained an active nudge row over the one before it.
const NUDGE_MARKER = 'Efficiency nudge (not an overflow warning)'
const NUDGE_SUPERSEDED_NOTE = '(superseded pressure nudge'
const messageText = (message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''))
const carriesActiveNudge = (message) => {
  const text = messageText(message)
  return text.includes(NUDGE_MARKER) && !text.includes(NUDGE_SUPERSEDED_NOTE)
}
// Identity, not a count: the stale-nudge sweep collapses the older row in the SAME step
// a new one lands, so the number of active nudge rows can stay flat across a firing and a
// count-based delta (current value or running max) would miss it. A firing is a nudge text
// this request has not shown before; a row that merely stays visible repeats itself
// byte-for-byte, so prefix-cache stability keeps it out of the tally.
//
// Returns the index AND the freshly appeared texts (round-4 audit 2026-12-15): a check
// about the NEW row must read the new row, not every active row, or an old row that still
// carries a table makes a new empty-table firing pass.
const nudgeFirings = (requests) => {
  const out = []
  let previous = new Set()
  requests.forEach((request, i) => {
    const active = activeNudgeTextsOf(request)
    const fresh = active.filter((text) => !previous.has(text))
    if (fresh.length > 0) out.push({ index: i + 1, texts: fresh })
    previous = new Set(active)
  })
  return out
}
const nudgeInjections = (requests) => nudgeFirings(requests).map((firing) => firing.index)
const activeNudgeTextsOf = (request) =>
  outboundMessagesOf(request).filter(carriesActiveNudge).map(messageText)
const wirePairing = (requests) => {
  const last = requests.filter((request) => request.kind === 'tool').slice(-1)[0]
  const roles = last.body.messages.map((message) => message.role)
  return roles.every((role, i) => role === 'tool' ? i > 0 && roles[i - 1] === 'assistant' : true)
}
const lastEndSeq = (events) => {
  const best = { seq: 0 }
  events.forEach((event) => {
  if (event.type === 'compaction/end' && event.seq > best.seq) best.seq = event.seq
})
return best.seq
}
const continuationOf = (events, endSeq) => {
  return events.some((event) => event.type === 'assistant/message' && event.seq > endSeq)
}
const shadowedSeqsOf = (events, seq) => {
  return events.some((event) => event.type === 'compaction/summary' && (event.data.shadowedSeqs ?? []).includes(seq))
}
const shadowedTokenCountOf = (events) => {
  const sum = events.filter((event) => event.type === 'compaction/summary').reduce((total, event) => total + (event.data.shadowedTokenCount ?? 0), 0)
  return sum
}
const surfaceOpOf = (events) => {
  return events.some((event) => event.type === 'user/message' && event.surfaceOp && event.surfaceOp.op === 'replace')
}
const containsOf = (events, name) => {
  return events.some((event) => event.type === 'tool/result' && JSON.stringify(event.data.message ?? {}).includes(name))
}
const deepText = (node) => {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(deepText).join('')
  if (node && typeof node === 'object') {
    if (typeof node.text === 'string') return node.text
    if (node.content) return deepText(node.content)
  }
  return ''
}
// The request immediately after the first tool call (the compress) is the first
// request built from the post-compression surface: the summary must be present
// and the shadowed original must be gone.
const projectionAfterFirstTool = (requests) => {
  const idx = requests.findIndex((request) => request.kind === 'tool')
  if (idx < 0 || idx + 1 >= requests.length) return ''
  return JSON.stringify(requests[idx + 1].body ?? {})
}
// Return the deep TEXT (real newlines), not the JSON string: the b1 block-row
// assertion is line-anchored, which only works against the rendered report.
const statusReportOf = (events) => {
  for (const event of events) {
    if (event.type === 'tool/result') {
      const text = deepText(event.data.message)
      if (text.includes('COMPRESSED BLOCKS')) return text
    }
  }
  return ''
}
const nudgeTableOf = (requests) => {
  for (const request of requests) {
    for (const message of (request.body.messages ?? [])) {
      const text = typeof message.content === 'string' ? message.content : deepText(message.content)
      if (text.includes('Ranges (')) return text
    }
  }
  return ''
}
const nudgeTableChecks = (result) => {
  const table = nudgeTableOf(result.requests)
  if (!table) return [['nudge range table present', false, 'no nudge with a range table found']]
  const rows = table.split('\n').filter((line) => /seq \d+\.\.\d+/.test(line) && /tool\d+%/.test(line))
  const costs = rows.map((line) => {
    const match = line.match(/fold ~(\d+)/)
    return match ? parseInt(match[1], 10) : -1
  })
  // 2026-11-24 cross-review G1: rows are ordered by rewrite-point cost ascending
  // (the cheapest re-prefill first), no longer oldest-first.
  const ascending = costs.length >= 1 && costs.every((value, i) => i === 0 || value >= costs[i - 1])
  return [
    ['nudge range table header (latest rewrite point first)', table.includes('Ranges (') && table.includes('latest rewrite point first'), ''],
    ['nudge range rows carry the tool/text share', rows.length >= 1, `rows=${rows.length}`],
    ['nudge range rows cheapest-first (ascending foldCostTokens)', ascending, `foldCosts=${costs.join(',')}`]
  ]
}
const checksBasic = (result) => {
  const list = []
  list.push(['compaction start/end paired', countsOf(result.events).starts >= 1 && countsOf(result.events).ends === countsOf(result.events).starts, `starts=${countsOf(result.events).starts} ends=${countsOf(result.events).ends}`])
  list.push(['summary shadows first user turn', shadowedSeqsOf(result.events, result.seqs.U1), `U1=${result.seqs.U1}`])
  list.push(['shadowedTokenCount non-negative', shadowedTokenCountOf(result.events) >= 0, `sum=${shadowedTokenCountOf(result.events)}`])
  list.push(['durable replace node landed', surfaceOpOf(result.events), ''])
  list.push(['strict tool pairing in final request', wirePairing(result.requests), ''])
  list.push(['nudge injected at least once', nudgeInjections(result.requests).length >= 1, `injections on requests ${nudgeInjections(result.requests).join(',')}`])
  list.push(['conversation continued after end', continuationOf(result.events, lastEndSeq(result.events)), ''])
  const projection = projectionAfterFirstTool(result.requests)
  list.push(['projection: summary present after compress', projection.includes('Exchange 1: the user asked for a survey of the durable surface model'), ''])
  list.push(['projection: shadowed original gone after compress', projection.length > 0 && !projection.includes('Note 0: the pruning section documents behavior 0'), ''])
  list.push(...nudgeTableChecks(result))
  return list
}
const checksRhythm = (result) => {
  const list = []
  const fired = nudgeInjections(result.requests)
  // The pacing record starts at 0, so the FIRST firing is certain once the provider
  // reports a prompt length — the old "silence while history is small" rule needed the
  // first-sight gate this rewrite deleted. What has to hold instead is the CADENCE: a
  // re-fire needs a change at least one floor wide (max(minCompressRange, limit×0.10)),
  // so two adjacent requests cannot both inject and the small turns after the first
  // nudge stay quiet until a fold-sized growth arrives.
  // P2 (2026-12-15): a ready gate with an EMPTY range table no longer injects, so the
  // first firing now waits for a foldable range instead of firing on the first billed
  // request with an empty table. The old `<= 3` bound described that pre-P2 behaviour;
  // what must still hold is that no nudge precedes a measured prompt (request 1 carries
  // no bill) and that one eventually arrives. The old `fired.some(i => i >= 6)` row was
  // dropped: under this scenario it is satisfied by the same single firing as row 1 and
  // only pins the fixture's request count.
  // P2 detection (audit 2026-12-15, round 3): the FIRST firing must carry a
  // NON-EMPTY range table. Without the P2 gate the first billed request fires
  // with `[No specific ranges …]` (or `Compressible ranges (0, …)`), and the
  // old `fired[0] >= 2` bound passed for BOTH shapes — measured: rolling P2
  // back left this scenario green with fired 6 → 2,6.
  const firings = nudgeFirings(result.requests)
  // Only the texts that APPEARED on this firing — an older active row with a table
  // must not make a new empty-table firing pass (round-4 audit 2026-12-15).
  const firstFiringText = firings.length === 0 ? '' : firings[0].texts.join('\n')
  // The engine re-renders the kernel's table as `Ranges (N, … latest rewrite point
  // first)`; accept the kernel header too so the check survives either render path.
  const firstCarriesRows = /(?:Compressible ranges|Ranges) \([1-9]/.test(firstFiringText)
  // Split into two rows so one passing cannot hide the other: the old combined row
  // stayed green for the pre-P2 shape (fired 2,6) because `>= 2` held either way.
  list.push(['no nudge before the first billed request', fired.every((index) => index >= 2), `fired on ${fired.join(',') || 'none'}`])
  list.push(['first firing carries a non-empty table', fired.length >= 1 && firstCarriesRows, `fired on ${fired.join(',') || 'none'}; first-firing rows=${firstCarriesRows}`])
  list.push(['small turns do not re-fire the nudge', fired.every((index, i) => i === 0 || index - fired[i - 1] >= 2), `fired=${fired.join(',') || 'none'}`])
  list.push(['nudge not on every request', fired.length < result.requests.length, `fired=${fired.length} of ${result.requests.length}`])
  list.push(...nudgeTableChecks(result))
  return list
}
// A review pass regression on the real host: a 96K-window session growing in ~17K tokens
// per turn must be nudged BEFORE the host's own compaction line can take the session over
// (a review pass: ACP fires earlier and cheaper, basic is only the fallback). The shape is
// five ~73K-character turns on a 96K window, so usage lands on ~76% at the last request —
// past ACP's 0.70 over-limit line and just under basic's 0.80. Regress the growth floor,
// the over-limit band, or the nudge injection path and the first row goes red here instead
// of in a unit fixture.
const checksGrowthFloor = (result) => {
  const list = []
  const nudges = nudgeInjections(result.requests)
  const last = result.requests.length
  list.push(['session was growing AND got nudged', nudges.length >= 1, `injections on requests ${nudges.join(',') || 'none'} of ${last}`])
  list.push(['the nudge lands at the high-water mark, not after it', nudges.length > 0 && nudges[nudges.length - 1] >= last - 1, `last injection=${nudges[nudges.length - 1] ?? 'none'}, last request=${last}`])
  list.push(['host compaction never took the session before the nudge', countsOf(result.events).starts === 0, `compaction starts=${countsOf(result.events).starts}`])
  list.push(...nudgeTableChecks(result))
  return list
}
const checksDecompress = (result) => {
  const list = checksBasic(result).slice()
  list.push(['no new compaction events at recall step', countsOf(result.events).starts === 1 && countsOf(result.events).ends === 1, `starts=${countsOf(result.events).starts}`])
  list.push(['recall result carries original text', containsOf(result.events, 'Note 0: the pruning section'), ''])
  list.push(['compress result reports tier', containsOf(result.events, 'tier'), ''])
  return list
}
const checksStatus = (result) => {
  const list = []
  const report = statusReportOf(result.events)
  list.push(['acp_status report present', report.length > 0, `len=${report.length}`])
  list.push(['report has CONTEXT BREAKDOWN (kernel buildStatusReport)', report.includes('CONTEXT BREAKDOWN'), ''])
  list.push(['report has COMPRESSED BLOCKS section', report.includes('COMPRESSED BLOCKS'), ''])
  list.push(['report lists block b1', /^\s*b1\b/m.test(report), ''])
  list.push(['report has Checkpoint seqs row (distillation entry)', report.includes('Checkpoint seqs'), ''])
  list.push(['report has Surface: seq anchor', report.includes('Surface:'), ''])
  list.push(['report has Nudge decision row', report.includes('Nudge: '), ''])
  list.push(['report excludes window-semantics rows (human-side /acp-prune)', !report.includes('estimated context') && !report.includes('context window'), ''])
  return list
}
const overflowMarkersOf = (events) => {
  return events.filter((event) => event.type === 'compaction/summary').map((event) => deepText(event.data.summary ?? ''))
}
const overflowTopicsOf = (events) => {
  return events.filter((event) => event.type === 'compaction/summary').map((event) => deepText(event.data.rawOutput ?? ''))
}
const checksOverflow = (result) => {
  const list = []
  const counts = countsOf(result.events)
  const errorIdx = result.requests.findIndex((request) => request.kind === 'error')
  list.push(['scripted overflow reached the loop as a failed request', errorIdx >= 0, `errorIdx=${errorIdx}`])
  list.push(['loop retried and the retry request succeeded', errorIdx >= 0 && result.requests[errorIdx + 1]?.kind === 'text', `requests=${result.requests.length}`])
  list.push(['emergency compaction start/end paired', counts.starts >= 1 && counts.ends === counts.starts, `starts=${counts.starts} ends=${counts.ends}`])
  // The marker lead was renamed to `procedural fold` when the three engine-written
  // folds (overflow / degrade / manual) started sharing one body with a cause suffix;
  // the OLD spelling must still be accepted for blocks written before that change.
  const markerTexts = overflowMarkersOf(result.events)
  list.push(['emergency summary is the overflow recovery marker', markerTexts.some((text) => text.includes('procedural fold (overflow)') || text.includes('context-overflow emergency compaction')), ''])
  list.push(['recovery block labeled context-overflow recovery', overflowTopicsOf(result.events).some((raw) => raw.includes('context-overflow recovery')), ''])
  list.push(['durable replace node landed', surfaceOpOf(result.events), ''])
  list.push(['conversation continued after recovery', continuationOf(result.events, lastEndSeq(result.events)), ''])
  return list
}
// Prompt-cache guard at the WIRE level. The request body is the only thing a provider
// can key a cache on, so pin the parts of it that must not move across a scenario's LLM
// calls. `raw` is the exact body string the fake LLM received (fake-llm.mjs keeps it);
// per-message comparisons re-serialize the parsed form, which preserves the wire key
// order (JSON.parse keeps insertion order) and normalizes only whitespace.
const outboundMessagesOf = (request) => {
  return Array.isArray(request.body?.messages) ? request.body.messages : []
}
const rawEnvelopeOf = (request) => {
  const at = request.raw ? request.raw.indexOf('"messages"') : -1
  return at < 0 ? request.raw ?? '' : request.raw.slice(0, at)
}
const cachePrefixChecks = (result) => {
  const list = []
  const requests = result.requests.filter((request) => outboundMessagesOf(request).length > 0)
  if (requests.length < 2) {
    return [['wire: at least two LLM request bodies captured', false, `requests=${requests.length}`]]
  }

  // Envelope: model / stream flags / key order / spacing, i.e. everything before the
  // messages array. Comparing the RAW string is what makes key order observable.
  const envelopes = new Set(requests.map(rawEnvelopeOf))
  list.push(['wire: raw request envelope byte-stable (key order + spacing)', envelopes.size === 1, `${envelopes.size} distinct`])

  const schemas = new Set(requests.map((request) => JSON.stringify(request.body.tools ?? null)))
  list.push(['wire: tools array byte-stable across requests', schemas.size === 1, `${schemas.size} distinct schema(s)`])

  // The leading message is the largest cacheable prefix. Compare from the second request
  // on: the engine injects its one-time ACP guidance section during the first turn's
  // pre-step, so request 1 may legitimately precede that injection. Byte-stability
  // only holds UNTIL the scenario's first durable surface rewrite — a landed compress
  // splices its summary node ahead of older nodes, and an overflow recovery hides
  // whole ranges — so compare only the requests sent before that rewrite (the rewrite
  // request itself is still pre-rewrite: it is built before the tool result lands).
  // On the Anthropic Messages wire the system prompt travels in a top-level field
  // (already pinned by the raw-envelope check above), so the leading message is the
  // first user message; the old OpenAI wire led the array with a stable system
  // message that survived compaction, which is why this used to scan every request.
  const rewriteIdx = Math.max(
    requests.findIndex((request) => request.kind === 'tool'),
    requests.findIndex((request) => request.kind === 'error'),
  )
  const leadWindow = requests.slice(1, rewriteIdx < 1 ? requests.length : rewriteIdx + 1)
  if (leadWindow.length >= 2) {
    const leading = leadWindow.map((request) => JSON.stringify(outboundMessagesOf(request)[0] ?? null))
    const leadingDistinct = new Set(leading).size
    list.push(['wire: leading message byte-stable until first surface rewrite', leadingDistinct === 1, `${leadingDistinct} distinct`])
  } else {
    // Nothing to compare means the invariant was never exercised, not that it holds:
    // a scenario whose first request already rewrites the surface proves nothing about
    // byte-stability. Reporting PASS here is the false-green §4 forbids for host
    // probes ("a probe that returns early because a peer cannot be resolved is a
    // FALSE GREEN") — the same trap one level down. Fail closed so the next scenario
    // that lands here grows a second pre-rewrite turn instead of a silent green.
    list.push(['wire: leading message byte-stable until first surface rewrite', false, `nothing to compare before the first rewrite (${leadWindow.length} request(s) in the lead window)`])
  }

  // A scenario with no compaction is append-only by construction, so the previous
  // request's message list must be a byte-identical prefix of the next one — any
  // in-place rewrite of an earlier message lands here. Compaction scenarios skip this:
  // the durable replace rewrites the surface by design.
  if (!result.events.some((event) => event.type === 'compaction/summary')) {
    let firstChange = ''
    for (let i = 1; i < requests.length && firstChange === ''; i += 1) {
      const before = outboundMessagesOf(requests[i - 1])
      const after = outboundMessagesOf(requests[i])
      for (let j = 0; j < before.length; j += 1) {
        const a = JSON.stringify(before[j])
        const b = JSON.stringify(after[j] ?? null)
        if (a === b) continue
        // The ONE rewrite this sweep is allowed to make: the stale-nudge pass (rule 16)
        // collapses a superseded nudge rider to its short note. The rider shares the
        // message it rode on, so those bytes change by design — everything else in that
        // message must still be byte-identical, which the length-and-marker test below
        // enforces narrowly rather than skipping the slot.
        const isNudgeCollapse = a.includes(NUDGE_MARKER)
          && !b.includes(NUDGE_MARKER) && b.includes(NUDGE_SUPERSEDED_NOTE) && b.length < a.length
        if (isNudgeCollapse) continue
        firstChange = `request #${i + 1} message ${j}`
        break
      }
    }
    list.push(['wire: append-only turns keep every earlier message byte-identical', firstChange === '', firstChange])
  }
  return list
}
// --- JSONL persistence net (issue #183 part 2) ---------------------------------
// The harness mounts the REAL released JSONL backend for every scenario, so each
// row the engine writes passes through the writer's encode + admission path during
// the run. These checks decode what actually landed on disk and compare it against
// the live run — the admission-level blind spot (#163/#181 class) where a fully
// green in-memory suite still shipped sessions that wedged at write time.

const sessionFilesOf = (root) => {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd')) found.push(path)
    }
  }
  walk(root)
  return found
}
// A FRESH backend instance over the same root — as close to "restart and reload"
// as we can get without spinning up a second agent loop. open(id, 'read') takes no
// write claim, so it coexists with the harness's (now disposed) writer.
const storedEventsOf = async (result) => {
  const raw = []
  // The 0.2.2 backend compresses by default, and it does so as CONCATENATED
  // zstd frames (one per appended batch). A one-shot `zstdDecompressSync` over the
  // whole file silently decodes only frame 0 — the header — which made every
  // scenario report `0 rows` here while the file was perfectly fine. Always go
  // through the shared multi-frame decoder (scripts/lib/zstd-frames.mjs).
  let frames = 0
  for (const path of sessionFilesOf(result.persistRoot)) {
    const decoded = decodeSessionLog(readFileSync(path))
    frames += decoded.frames
    for (const line of decoded.text.split('\n')) {
      if (line.trim().length > 0) raw.push(JSON.parse(line))
    }
  }
  const header = raw[0] ?? {}
  const version = header.version ?? header.format?.version ?? 1
  const events = raw.slice(1)
  // The host's JSONL writer run-length-encodes strictly-increasing
  // `sourceEventSeqs` into `[start, end]` pairs (encodeSeqRanges) to keep a long
  // multi-seq fold compact on disk. A raw JSON.parse sees the tuples, and
  // `foldSurface`'s `assertSourceEventReferences` rejects them ("must densely
  // contain non-negative safe integers"). Re-expand with the host's own decoder
  // BEFORE the byte-comparison and the surface replay, so the stored shape matches
  // the live in-memory shape — a consecutive span is exactly the overflow-recovery
  // marker's case, the only row carrying sourceEventSeqs with a run ≥ 2.
  for (const event of events) {
    const rawSeqs = event.sourceEventSeqs
    if (Array.isArray(rawSeqs) && rawSeqs.some((entry) => Array.isArray(entry))) {
      event.sourceEventSeqs = decodeSeqRanges(rawSeqs)
    }
  }
  // The released v0/v1 codec only admits those two header shapes (its validator
  // rejects v4's `type` member). On the v4 line the fail-closed guarantee comes
  // from the LIVE writer the harness mounts — every row above went through
  // admission during the run — so decoding here is a line-level parse plus the
  // surface re-fold check below, not a v1 payload assertion.
  if (version === 0 || version === 1) {
    assertReleasedV1Header(header)
    for (const event of events) assertReleasedEventPayload(event, version)
  }
  return { events, format: version, frames, rows: raw.length }
}
// The retired V3 wrapper shape ({ kind: 'plugin', plugin: '<name>' }) is refused by
// the V4-line writer outright ("format v4 message requires a producer-owned source
// kind") — zero tolerance here is deliberate: any such row would brick the session.
// Source lives ON THE MESSAGE, not the event envelope: data.source on
// user/message rows, data.message.source on assistant/tool rows (rule 10's three
// durable locations). A string scan would false-positive on echoed argument text,
// so this checks the two structured positions only.
const retiredWrapperRows = (events) => {
  const rows = []
  for (const event of events) {
    const candidates = [event.data?.source, event.data?.message?.source].filter((s) => s && typeof s === 'object')
    if (candidates.some((s) => s.kind === 'plugin' && typeof s.plugin === 'string')) rows.push(`seq ${event.seq} (${event.type})`)
  }
  return rows
}
const firstRowMismatch = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (JSON.stringify(a[i] ?? null) !== JSON.stringify(b[i] ?? null)) {
      return `row ${i}: stored=${a[i]?.type ?? 'MISSING'}(seq ${a[i]?.seq ?? '?'}) vs live=${b[i]?.type ?? 'MISSING'}(seq ${b[i]?.seq ?? '?'})`
    }
  }
  return ''
}
// Shared by EVERY scenario: the file materialized, decodes fail-closed through the
// released codec, round-trips losslessly against the live log, re-folds to the same
// surface, and carries no retired wrapper shape.
const checksPersistence = (result, storedLoad) => {
  const list = []
  const files = sessionFilesOf(result.persistRoot)
  list.push(['persist: exactly one session log materialized on disk', files.length === 1, `files=${files.length}`])
  if (storedLoad.error) {
    list.push(['persist: stored log decodes through the released codec', false, storedLoad.error])
    return list
  }
  const stored = storedLoad.events
  const codecLabel = storedLoad.format === 0 || storedLoad.format === 1
    ? 'persist: stored log decodes through the released codec'
    : `persist: stored log decodes line-by-line (format v${storedLoad.format}; admission enforced by the live writer)`
  list.push([codecLabel, true, `${stored.length} rows`])
  // Regression anchor for the 2026-11-24 root cause: this log is CONCATENATED zstd
  // frames, and a one-shot `zstdDecompressSync` decodes only frame 0 (the header),
  // which made every scenario report `0 rows` behind a green codec line. A session
  // log that yields no frame, or no line, is a decoder bug — never an empty run.
  const frames = storedLoad.frames ?? 0
  const lines = storedLoad.rows ?? 0
  list.push(['persist: session log frame count', frames >= 1 && lines > 0, `${frames} frames, ${lines} lines`])
  const mismatch = firstRowMismatch(stored, result.events)
  list.push(['persist: stored rows equal live events (lossless round-trip)', mismatch === '', mismatch])
  const replayed = foldSurface(stored).nodes.map((node) => [node.seq, node.type])
  const live = result.surfaceNodes.map((node) => [node.seq, node.type])
  list.push(['persist: replayed surface equals live surface (#181 restart signature)', JSON.stringify(replayed) === JSON.stringify(live), `replay=${replayed.length} live=${live.length}`])
  const wrappers = retiredWrapperRows(stored)
  list.push(['persist: no retired wrapper source shape in any stored row', wrappers.length === 0, wrappers.join('; ')])
  return list
}
// Scenario-specific: the FIRST-turn compress transaction must be complete IN THE
// FILE, not just in memory. The replace op must carry exactly three keys (the
// 0.1.5+ dialect — one extra key fails both validators); the checkpoint source must
// be producer-owned.
const checksJsonlCompress = (result, stored) => {
  const list = []
  const counts = countsOf(result.events)
  list.push(['compaction start/end paired', counts.starts >= 1 && counts.ends === counts.starts, `starts=${counts.starts} ends=${counts.ends}`])
  list.push(['summary shadows first user turn', shadowedSeqsOf(result.events, result.seqs.U1), `U1=${result.seqs.U1}`])
  list.push(['durable replace node landed', surfaceOpOf(result.events), ''])
  list.push(['strict tool pairing in final request', wirePairing(result.requests), ''])
  list.push(['conversation continued after end', continuationOf(result.events, lastEndSeq(result.events)), ''])
  const projection = projectionAfterFirstTool(result.requests)
  // The frame prefix rides ONLY on real summary nodes (SUMMARY_FRAME_PREFIX in
  // src/messages.ts, pinned by tests/injection-governance.test.ts). An echoed
  // compress argument or a failure note quoting the call never carries it, so
  // this cannot pass on a compress that did not land. The opening literal must
  // stay in step with the constant; tests/injection-governance.test.ts B1-1 pins
  // the contract the wording has to satisfy.
  list.push(['projection: framed summary node present after compress', projection.includes('[compress-folded summary') && projection.includes('Exchange 1: the user asked for numbered pruning notes'), ''])
  list.push(['projection: shadowed original gone after compress', projection.length > 0 && !projection.includes('Note 0: the pruning section documents behavior 0'), ''])
  if (!stored) {
    list.push(['stored transaction checks skipped (decode failed)', false, ''])
    return list
  }
  const sCounts = countsOf(stored)
  const summaries = stored.filter((event) => event.type === 'compaction/summary')
  // data.source: user/message rows carry their source inside data (the message).
  const checkpoint = stored.find((event) => event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint' && event.surfaceOp?.op === 'replace')
  list.push(['stored: compaction start/end paired', sCounts.starts >= 1 && sCounts.ends === sCounts.starts, `starts=${sCounts.starts} ends=${sCounts.ends}`])
  list.push(['stored: summary shadows U1..A1', summaries.some((event) => {
    const s = event.data.shadowedSeqs ?? []
    return s.includes(result.seqs.U1) && s.includes(result.seqs.A1)
  }), `U1=${result.seqs.U1} A1=${result.seqs.A1}`])
  list.push(['stored: summary carries rawOutput block-ledger marker', summaries.some((event) => JSON.stringify(event.data.rawOutput ?? '').includes('$dshAcpBlockLedger')), ''])
  list.push(['stored: checkpoint replace op has EXACTLY three keys (op/startSeq/endSeq)', !!checkpoint && Object.keys(checkpoint.surfaceOp).sort().join(',') === 'endSeq,op,startSeq' && checkpoint.surfaceOp.op === 'replace', checkpoint ? Object.keys(checkpoint.surfaceOp).sort().join(',') : 'no checkpoint row'])
  list.push(['stored: checkpoint source is producer-owned (compact-checkpoint + compactionId)', !!checkpoint && typeof checkpoint.data.source.compactionId === 'string', ''])
  const endSeq = lastEndSeq(stored)
  list.push(['stored: conversation continued after the transaction', stored.some((event) => event.type === 'assistant/message' && event.seq > endSeq), ''])
  return list
}
// condense: the engine names the span, the model writes the handoff note. This is
// the path a real session uses, so it is verified against the real host here.
// condense: the engine names the span, the model writes the handoff note. This is
// the path a real session uses, so it is verified against the real host here.
const condenseCallArgs = (events) => {
  for (const event of events) {
    if (event.type !== 'tool/call' || event.data?.name !== 'compress') continue
    return String(event.data?.arguments ?? '')
  }
  return ''
}
const checksCondense = (result) => {
  const list = []
  const counts = countsOf(result.events)
  const args = condenseCallArgs(result.events)
  const notes = overflowMarkersOf(result.events)
  const projection = projectionAfterFirstTool(result.requests)
  list.push(['condense asked for an election, not a model-named range', args.includes('"condense"') && !args.includes('"content"'), `args=${args.slice(0, 60)}`])
  list.push(['engine elected and landed a compaction', counts.starts >= 1 && counts.ends === counts.starts, `starts=${counts.starts} ends=${counts.ends}`])
  list.push(['note weight gate accepted the note (a fold landed at all)', notes.length >= 1, `notes=${notes.length}`])
  list.push(['stored note carries Task and Now', notes.some((t) => t.includes('## Task') && t.includes('## Now')), `notes=${notes.length}`])
  list.push(['stored note is the model handoff text, not an engine summary', notes.some((t) => t.includes('E2E-CONDENSE-MARKER-7f3a')), ''])
  list.push(['election covered the oldest user turn', shadowedSeqsOf(result.events, result.seqs.U1), `U1=${result.seqs.U1}`])
  list.push(['durable replace node landed', surfaceOpOf(result.events), ''])
  list.push(['projection: handoff note present after the fold', projection.includes('E2E-CONDENSE-MARKER-7f3a'), ''])
  list.push(['projection: folded original gone', projection.length > 0 && !projection.includes('Note 0: the pruning section documents behavior 0'), ''])
  list.push(['strict tool pairing in final request', wirePairing(result.requests), ''])
  list.push(['conversation continued after end', continuationOf(result.events, lastEndSeq(result.events)), ''])
  return list
}

const checksOf = { 'basic-compress': checksBasic, 'condense-handoff': checksCondense, 'nudge-rhythm': checksRhythm, 'growth-floor-small-window': checksGrowthFloor, 'compress-then-decompress': checksDecompress, 'acp-status': checksStatus, 'overflow-recovery': checksOverflow, 'jsonl-compress': checksJsonlCompress }
const loadScenario = async (name) => {
  return JSON.parse(readFileSync(new URL(`./scenarios/${name}.json`, import.meta.url), 'utf8'))
}
const main = async () => {
  const fails = []
  for (const name of scenarioNames) {
  const scenario = await loadScenario(name)
  let result
  try {
    result = await runScenario(scenario)
  } catch (err) {
    console.log(`--- ${name}`)
    console.log(`  ERROR ${err && err.message ? err.message : String(err)}`)
    fails.push(`${name}: scenario threw`)
    continue
  }
  console.log(`--- ${name}`)
  const kinds = result.requests.map((request) => request.kind ?? 'error').join(',')
  console.log(`requests: ${kinds}`)
  // Decode what actually landed on disk ONCE; every scenario's rows went through
  // the real writer, so every scenario gets the persistence net.
  let storedLoad
  try {
    storedLoad = await storedEventsOf(result)
  } catch (err) {
    storedLoad = { error: err && err.message ? err.message : String(err) }
  }
  const checks = [...checksOf[name](result, storedLoad.events ?? null), ...cachePrefixChecks(result), ...checksPersistence(result, storedLoad)]
  const before = fails.length
  checks.forEach((row) => {
  console.log(`  ${row[1] ? 'PASS' : 'FAIL'} ${row[0]}${row[2] ? ` — ${row[2]}` : ''}`)
  if (!row[1]) fails.push(`${name}: ${row[0]}`)
  })
  if (fails.length === before) {
    rmSync(result.persistRoot, { recursive: true, force: true })
  } else {
    console.log(`  (persisted log kept at ${result.persistRoot} for inspection)`)
  }
}
  if (fails.length) {
    console.log(`e2e FAIL (${fails.length}): ${fails.join('; ')}`)
    process.exit(1)
  }
  console.log('e2e PASS')
  process.exit(0)
}
await main()
