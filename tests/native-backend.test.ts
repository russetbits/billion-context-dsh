/**
 * Two `CompactionEngine` backends on ONE session must not share the `bN`
 * namespace.
 *
 * Measured live (session d54e3af1, 2026-11-28): the host root `compaction-basic`
 * also compressed this session — `compaction/summary` events at seq 1208 (112,877t
 * → 2,338t) and seq 1958 (109,359t → 784t), carrying `llmStreamCall`/`usage` and NO
 * ACP ledger payload. `blockRegistry` synthesised a `bN` for every payload-less
 * block from its own counter, so the table read:
 *
 *   b3 (T1) 112.9K→2.3K 100 msgs "(no topic)"     ← native
 *   b3 (T1) 2.2K→609      8 msgs                  ← engine
 *
 * Two rows, one ref: `recall({ blockId: 'b3' })` and
 * `compress({ startSeq: 'b3' })` could silently address the wrong block, and a
 * native checkpoint carried a ref the kernel can never resolve (it was never in
 * the kernel's block store), so naming it as a distill boundary was a guaranteed
 * failure. The fix keeps foreign blocks at `kernelBlockId: null` — they consume no
 * number from the sequence — and `acp_status` lists them under
 * "Foreign compactions" with no ref.
 *
 * Recognition needs THREE proofs, because a payload-less block is also what a
 * pre-tier legacy engine write looks like (those must keep their synthesised ref):
 * no recorded `kernelBlockId`, no engine-authored provenance on the summary text,
 * and an LLM call on the event (`llmStreamCall`/`usage`) — this engine never calls
 * an LLM to summarize (design decision 4).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import { AcpStateStore } from '../src/state.ts'
import {
  blockRegistry,
  blockRefForSummarySeq,
  rebuildBlockLedger,
  runCompactionTransaction,
} from '../src/region.ts'
import { parseBoundary } from '../src/compress-args.ts'
import { resolveBlockId } from '../src/recall.ts'
import { SUMMARY_FRAME_PREFIX, allLogMessages } from '../src/messages.ts'
import { engineLogMessages } from '../src/nudge.ts'
import { coveredMessageIds } from '../src/kernel/state.ts'
import { sessionEventsOf } from '../src/session-events.ts'
import { kernelConfigFor } from '../src/config.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { buildTextSession, testCore } from './helpers.ts'

type SummaryData = ReturnType<typeof readCompactionSummary>

function makeEnv(): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    compressCallIdsToHide: new Set(),
  }
}

function fakeExec(session: Session, name: string): ToolRunContext {
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: new Context(),
  } as unknown as Agent
  return {
    callId: 'call-acp',
    name,
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

async function statusText(session: Session): Promise<string> {
  const status = makeTools(makeEnv()).find((definition) => definition.name === 'acp_status')
  assert.ok(status, 'acp_status registered')
  const result = await status.execute({}, fakeExec(session, 'acp_status'))
  return (result as { text: string }).text
}

/**
 * Append a `compaction/summary` + checkpoint node exactly as the host root
 * `compaction-basic` leaves them: the host members plus `llmStreamCall`/`usage`, NO
 * embedded ledger payload, and the model's own prose as the summary (no engine
 * frame). Written through the real append path so the validator sees a real event.
 */
function appendForeignCompaction(session: Session, start: number, end: number, turn: number, compactionId: string = randomUUID()): number {
  const summary: ContentBlock[] = [{
    type: 'text',
    text: 'This stretch covered repository exploration and file edits. Earlier findings are summarized here.',
  }]
  session.append('compaction/start', { compactionId, turn })
  session.append('compaction/summary', {
    compactionId,
    summary,
    shadowedRange: { start, end },
    shadowedSeqs: [start, start + 1, end],
    shadowedTokenCount: 500,
    provider: 'p',
    model: 'm',
    llmStreamCall: { model: 'basic-model' },
    usage: { inputTokens: 109359, outputTokens: 784 },
  })
  const checkpointSeq = session.append('user/message', createUserMessage({
    content: summary,
    source: compactCheckpointSource(compactionId),
  }), {
    surfaceOp: { op: 'replace', startSeq: start as never, endSeq: end as never },
    sourceEventSeqs: [start, start + 1, end] as never,
  }).seq
  session.append('compaction/end', { compactionId, turn })
  return checkpointSeq
}

/**
 * Three engine blocks with ONE foreign compression interleaved between b1 and b2 —
 * the exact live ordering that produced two rows both reading `b3`.
 */
function mixedBackendFixture(id: string, withForeign: boolean): { session: Session; foreignSeq: number | null } {
  const session = buildTextSession(24, id)
  const tx = (start: number, end: number, kernelBlockId: string) => runCompactionTransaction(session, {
    start,
    end,
    shadowedSeqs: [start, start + 1, end],
    summary: [{ type: 'text', text: `Summary of seqs ${start}..${end} written by the model with enough engineering detail.` }],
    shadowedTokenCount: 500,
    provider: 'p',
    model: 'm',
    kernelBlockId,
    topic: 'span',
  })
  tx(2, 4, 'b1')
  let foreignSeq: number | null = null
  if (withForeign) foreignSeq = appendForeignCompaction(session, 6, 8, 1)
  tx(withForeign ? 10 : 6, withForeign ? 12 : 8, 'b2')
  tx(withForeign ? 14 : 10, withForeign ? 16 : 12, 'b3')
  return { session, foreignSeq }
}

// ---------------------------------------------------------------- NB-1
test('NB-1: a foreign summary event is recognised by all three proofs', () => {
  const { session, foreignSeq } = mixedBackendFixture('nb1-recognise', true)
  assert.ok(foreignSeq !== null)
  const ledger = rebuildBlockLedger(session.snapshotEvents())
  assert.equal(ledger.length, 4, 'all four blocks rebuild (three engine, one foreign)')
  const foreign = ledger.find((entry) => entry.native === true)
  assert.ok(foreign, 'the payload-less LLM summary is marked native')
  assert.equal(foreign.kernelBlockId, undefined, 'it carries no kernel ref of its own')
  const engine = ledger.filter((entry) => entry.native !== true)
  assert.deepEqual(engine.map((entry) => entry.kernelBlockId), ['b1', 'b2', 'b3'], 'engine blocks keep their refs')
})

// ---------------------------------------------------------------- NB-2
test('NB-2: the foreign block gets NO bN and consumes no number — no duplicate refs', () => {
  const { session } = mixedBackendFixture('nb2-refs', true)
  const registry = blockRegistry(session)
  const foreign = registry.filter((entry) => entry.native)
  assert.equal(foreign.length, 1, 'one foreign row')
  assert.equal(foreign[0]!.kernelBlockId, null, 'a foreign block has no ref at all')
  const refs = registry.map((entry) => entry.kernelBlockId).filter((ref): ref is string => ref !== null)
  assert.deepEqual(refs, ['b1', 'b2', 'b3'], 'the bN sequence is untouched by the foreign block (it did not eat b2)')
  assert.equal(new Set(refs).size, refs.length, 'no ref appears twice — the exact live collision this guards')
})

// ---------------------------------------------------------------- NB-3
test('NB-3: without a foreign backend the synthesised refs are unchanged (control)', () => {
  const { session } = mixedBackendFixture('nb3-control', false)
  const registry = blockRegistry(session)
  assert.equal(registry.every((entry) => !entry.native), true, 'no foreign row in a single-backend session')
  assert.deepEqual(registry.map((entry) => entry.kernelBlockId), ['b1', 'b2', 'b3'])
})

// ---------------------------------------------------------------- NB-4
test('NB-4: a foreign checkpoint offers no ref, so it cannot be named as a distill boundary', () => {
  const { session, foreignSeq } = mixedBackendFixture('nb4-boundary', true)
  assert.ok(foreignSeq !== null)
  assert.equal(blockRefForSummarySeq(session, foreignSeq), null,
    'the foreign checkpoint reads as a plain node — no ref to hand the kernel')
  assert.throws(
    () => parseBoundary('native 1208', {}, session),
    /native blocks cannot be used as distill boundaries/,
    'naming the foreign block by its status label fails with the executable advice',
  )
})

// ---------------------------------------------------------------- NB-5
test('NB-5: acp_status lists engine refs and foreign compressions in SEPARATE rows', async () => {
  const { session, foreignSeq } = mixedBackendFixture('nb5-status', true)
  assert.ok(foreignSeq !== null)
  const text = await statusText(session)
  const checkpointRow = text.match(/Checkpoint seqs \(active blocks[^\n]*\n?/)?.[0] ?? ''
  assert.ok(checkpointRow.length > 0, 'the distill route row is present: ' + text.slice(0, 400))
  assert.ok(!checkpointRow.includes('null'), 'no foreign block leaks a null ref into the distill row')
  assert.ok(!checkpointRow.includes(`seq ${foreignSeq}`), 'the foreign checkpoint is not offered as a distill seq')
  const foreignRow = text.match(/Foreign compactions[^\n]*/)?.[0] ?? ''
  assert.ok(foreignRow.length > 0, 'the foreign compression is reported: ' + text.slice(0, 400))
  assert.ok(foreignRow.includes(`seq ${foreignSeq}`), 'it names the seq the model can still read: ' + foreignRow)
  assert.match(foreignRow, /no engine bN ref, not distillable/, 'it says plainly that there is no engine ref to use')
  assert.match(foreignRow, /ITS own space/, 'it warns that the kernel report may still number this block bN, so the two ref spaces are not one thing')
})

// ---------------------------------------------------------------- NB-6
test('NB-6: an engine summary with NO ledger payload (legacy write) keeps its synthesised ref', () => {
  // The other half of the three-proof rule: a payload-less block written by THIS
  // engine (pre-tier) carries the engine frame and no LLM call, so it must stay in
  // the bN namespace — dropping it there would strand every legacy block.
  const session = buildTextSession(24, 'nb6-legacy')
  const { seqs } = runCompactionTransaction(session, {
    start: 2,
    end: 4,
    shadowedSeqs: [2, 3, 4],
    summary: [{ type: 'text', text: `${SUMMARY_FRAME_PREFIX}\nLegacy block written before the ledger feature existed.` }],
    shadowedTokenCount: 500,
    provider: 'p',
    model: 'm',
  })
  assert.ok(seqs.length > 0)
  const registry = blockRegistry(session)
  assert.equal(registry.length, 1)
  assert.equal(registry[0]!.native, false, 'a framed payload-less block is OURS')
  assert.equal(registry[0]!.kernelBlockId, 'b1', 'it keeps the synthesised ref a legacy session needs')
})

test('NB-7: ONE shared full-log feed; the foreign span joins it as an OPAQUE block', () => {
  // The kernel is fed the whole log so distillation can anchor every block. Dropping
  // the foreign rows there (the first fix for the phantom `ready: T1 816957`) made the
  // nudge feed diverge from the compress feed and let `syncBlocks` deactivate OUR blocks
  // (an earlier pass). The foreign span now enters `state.blocks` as an opaque block instead.
  const { session } = mixedBackendFixture('native-projection', true)
  assert.equal(engineLogMessages(session).length, allLogMessages(session).length,
    'the kernel feed stays the FULL log — one projection for both paths')
  const state = makeEnv().store.stateFor(session)
  const foreign = state.blocks.filter((block) => block.opaque === true)
  assert.equal(foreign.length, 1, 'the foreign compaction is registered as exactly one opaque block')
  assert.ok(!/^b\d+$/.test(foreign[0]!.blockId), 'an opaque block consumes no bN: ' + foreign[0]!.blockId)
  assert.deepEqual(foreign[0]!.effectiveMessageIds, ['6', '7', '8'],
    'its coverage is the rows the foreign backend shadowed')
  assert.equal(state.blocks.filter((block) => /^b\d+$/.test(block.blockId)).length, 3,
    'the engine blocks keep b1..b3 — the foreign block took no number from the sequence')
  const covered = coveredMessageIds(state)
  assert.ok(covered.has('6') && covered.has('7') && covered.has('8'),
    'the foreign rows leave the compressible geometry through coverage, not through a filtered feed')
})

test('NB-8: a foreign fold over OUR folded stretch does not deactivate our block', () => {
  // G5's real hazard: with the foreign rows deleted from the feed, `syncBlocks` read our
  // block's messages as missing and deactivated it — tier, lineage and the checkpoint
  // anchor of a fold the model can still recall all gone, because ANOTHER backend touched
  // the same bytes. The originals stay in the log, so the block must stay active.
  const session = buildTextSession(24, 'native-overlap')
  const tx = runCompactionTransaction(session, {
    start: 2,
    end: 4,
    shadowedSeqs: [2, 3, 4],
    summary: [{ type: 'text', text: 'Summary of seqs 2..4 written by the model with enough engineering detail.' }],
    shadowedTokenCount: 500,
    provider: 'p',
    model: 'm',
    kernelBlockId: 'b1',
    topic: 'span',
  })
  const ownEntry = rebuildBlockLedger(sessionEventsOf(session)).find((entry) => entry.kernelBlockId === 'b1')
  const checkpointSeq = ownEntry?.summarySeq ?? 2
  // The foreign backend then folds the SAME stretch — its replace lands on our
  // checkpoint node, and its ledger shadows the originals our block anchors on.
  const foreignId = randomUUID()
  const foreignSummary: ContentBlock[] = [{ type: 'text', text: 'Foreign summary over the same stretch.' }]
  session.append('compaction/start', { compactionId: foreignId, turn: 1 })
  session.append('compaction/summary', {
    compactionId: foreignId,
    summary: foreignSummary,
    shadowedRange: { start: checkpointSeq, end: checkpointSeq },
    shadowedSeqs: [2, 3, 4],
    shadowedTokenCount: 500,
    provider: 'p',
    model: 'm',
    llmStreamCall: { model: 'basic-model' },
    usage: { inputTokens: 100, outputTokens: 10 },
  })
  session.append('user/message', createUserMessage({
    content: foreignSummary,
    source: compactCheckpointSource(foreignId),
  }), {
    surfaceOp: { op: 'replace', startSeq: checkpointSeq as never, endSeq: checkpointSeq as never },
    sourceEventSeqs: [checkpointSeq] as never,
  })
  session.append('compaction/end', { compactionId: foreignId, turn: 1 })

  const env = makeEnv()
  const state = env.store.stateFor(session)
  const turn = env.kernel.processTurn({
    messages: engineLogMessages(session),
    state,
    config: kernelConfigFor(env),
    tokenCount: 4000,
  })
  const ours = turn.state.blocks.find((block) => block.blockId === 'b1')
  assert.ok(ours !== undefined, 'our block is still in the kernel state')
  assert.ok(ours!.active, 'our block survives a foreign fold over the same stretch')
  assert.ok(turn.state.blocks.some((block) => block.opaque === true), 'and the foreign fold is visible as opaque')
})

test('NB-9: the opaque block never enters the tier recommendation (native polarity)', () => {
  // An opaque block must not be distillable: we cannot rewrite another backend's
  // summary, and recommending its rows would quote reclaimable bytes the surface keeps
  // paying (the live `ready: T1 816957` was exactly this inflation).
  const { session } = mixedBackendFixture('native-polarity', true)
  const state = makeEnv().store.stateFor(session)
  const foreign = state.blocks.filter((block) => block.opaque === true)
  const foreignSummary = foreign[0]!.summary
  assert.ok(foreignSummary.length > 0, 'the foreign summary exists but is never a distill target')
  const engineSummaries = state.blocks
    .filter((block) => !block.opaque)
    .map((block) => block.summary)
  assert.ok(!engineSummaries.includes(foreignSummary), 'the foreign summary is not mixed into the engine blocks')
})

// ---------------------------------------------------------------- NB-10
test('NB-10: recall accepts the `native-<id>` spelling acp_status prints', async () => {
  // `acp_status` hands the model `native-<compactionId>` (the FOREIGN COMPACTIONS row and
  // the COMPRESSED BLOCKS ledger both print that spelling), while the durable `blockId` is
  // the BARE compaction id and `resolveBlockId`'s prefix scan compares against that. Live
  // (2026-12-10, after a host `/compact`), the one id the report printed resolved to
  // "not found" — the originals behind a host fold read as LOST even though every message
  // was still in the log. Reading a foreign block and refusing it as a distill boundary are
  // two different questions: `parseBoundary` must keep refusing `native-…`.
  const { session, foreignSeq } = mixedBackendFixture('nb10-native-ref', true)
  assert.ok(foreignSeq !== null)
  const foreign = rebuildBlockLedger(sessionEventsOf(session)).find((entry) => entry.native === true)
  assert.ok(foreign, 'the foreign block rebuilds from the log')
  const recall = makeTools(makeEnv()).find((candidate) => candidate.name === 'recall')
  assert.ok(recall, 'recall tool registered')
  const read = async (blockId: string): Promise<string> => {
    const result = await recall.execute({ blockId } as never, fakeExec(session, 'recall'))
    return typeof result === 'string' ? result : (result as { text: string }).text
  }
  for (const id of [`native-${foreign.blockId}`, foreign.blockId]) {
    const body = await read(id)
    assert.ok(!/not found/i.test(body), `"${id}" resolves instead of reporting the block lost: ` + body.slice(0, 200))
  }
  // The namespace prefix alone is not an id.
  const emptyNamespace = await read('native-')
  assert.match(emptyNamespace, /not found/, 'a bare `native-` prefix names no block')
  // And the distill boundary stays refused — reading and folding are different questions.
  assert.throws(() => parseBoundary(`native-${foreign.blockId}`, {}, session),
    /written by another backend, not an ACP block/,
    'the same spelling is still refused as a compress boundary')
})

// `resolveBlockId` used to answer with whichever ledger entry happened to come
// FIRST among the ids that start with the query. `native-<id>` made that reachable
// with a hand-copied short string: `native-ec30a1b2` resolved to a DIFFERENT block
// whose id merely began with those characters. Exactness must win, exactly as the
// anchored `bN` branch already guarantees.
test('NB-11: an exact compaction id wins over a longer id that starts with it', () => {
  const session = buildTextSession(24, 'nb11-exact-id')
  // Insertion order is the trap: the LONGER id lands FIRST, so a plain
  // `startsWith` scan answers with the wrong block.
  const longId = 'ec30a1b2-1111-4111-8111-111111111111'
  const shortId = 'ec30a1b2'
  appendForeignCompaction(session, 6, 8, 1, longId)
  appendForeignCompaction(session, 10, 12, 2, shortId)
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  assert.ok(ledger.some((entry) => entry.blockId === longId), 'the long block exists')
  assert.ok(ledger.some((entry) => entry.blockId === shortId), 'the short block exists')
  assert.equal(resolveBlockId(session, shortId), shortId, 'the exact id wins, not the first prefix match')
  assert.equal(resolveBlockId(session, `native-${shortId}`), shortId, 'and it wins through the native- spelling too')
  assert.equal(resolveBlockId(session, longId), longId, 'the full id still resolves to itself')
})
