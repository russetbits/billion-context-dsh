/**
 * Table-election alignment (2026-11-27, live session seq4356→4361→4365→4376).
 *
 * The bug: the nudge range table (buildCompressibleSeqRanges geometry, host
 * guards applied) listed only the NEW plain rows (e.g. 4014..4232) while the
 * condense election's timeline also sees the OLD ACTIVE block carriers, which
 * the guards deliberately keep out of the table (checkpoints are their own
 * class, rule 3). The election then picked a stretch made of old carriers plus
 * a thin new tail — a tier-2 distillation the table never offered. The model's
 * note, written for the table rows, landed on carrier distillation (note
 * mismatch) while the listed rows stayed untouched.
 *
 * Fix, two directions:
 * 1. the election REFUSES a pick whose span has NO positional overlap with the
 *    table's rows, with executable-hint copy (rule 9): explicit content range
 *    or explicit block-id distill;
 * 2. the range table ADVERTISES the distill candidates (`distill: b1..bN`
 *    line) so rule 7's "distillation is an explicit act" has a visible handle.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { AcpStateStore } from '../src/state.ts'
import { kernelConfigFor } from '../src/config.ts'
import { allLogMessages } from '../src/messages.ts'
import { blockRegistry } from '../src/region.ts'
import { makeTools, pickCondenseSpan, type CondensePick, type ToolEnvironment } from '../src/tools.ts'
import { rangeTable } from '../src/nudge.ts'
import { appendAssistant, appendTurn, appendUser, createTestSession, longText, testCore, wholeSurfaceRangeView } from './helpers.ts'

const bigText = (label: string, seed: number): string => longText(label, seed) + longText(label + 'b', seed + 100)
const NOTE = '## Task\nFold the consumed stretch.\n## Now\nNext step is to verify the table alignment.\n'

function makeEnv(): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    foldFloorPct: 0,
    nudgeMinFoldableTokens: 0,
    compressCallIdsToHide: new Set(),
  }
}

function turnOf(env: ToolEnvironment, session: Session) {
  return env.kernel.processTurn({
    messages: allLogMessages(session),
    state: env.store.stateFor(session),
    config: kernelConfigFor({ modelContextLimit: 128000 }),
    tokenCount: 300000,
  })
}

function execStub(session: Session, callId: string): never {
  return {
    callId,
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent: { id: session.id, session, options: { provider: 'test-provider', model: 'test-model' }, ctx: { tokenMeter: undefined } },
  } as never
}

function compressTool(env: ToolEnvironment) {
  const definition = makeTools(env).find((candidate) => candidate.name === 'compress')
  assert.ok(definition, 'compress tool registered')
  return definition
}

async function call(session: Session, env: ToolEnvironment, callId: string, args: unknown): Promise<string> {
  const out = await compressTool(env).execute(args as never, execStub(session, callId))
  return typeof out === 'string' ? out : (out as { text: string }).text
}

/** Append a wall-free group of rows; returns its surface span. */
function segment(session: Session, label: string, seed: number, rows: number, scale = 2): { start: number; end: number } {
  const before = session.surface.nodes.length
  for (let index = 0; index < rows; index += 1) {
    const text = Array.from({ length: scale }, (_, copy) => bigText(`${label}${index}c${copy}`, seed + index)).join('')
    if (index % 2 === 0) appendUser(session, text)
    else appendAssistant(session, text)
  }
  const nodes = session.surface.nodes.slice(before)
  return { start: nodes[0]!, end: nodes[nodes.length - 1]! }
}

/**
 * A host-carried `compaction/summary` exactly as `compaction-basic` leaves it: no
 * embedded ACP ledger, so the block registry sees an active carrier whose
 * `kernelBlockId` is absent. Live 2026-11-29: the nudge range table used the oldest
 * carrier's block id unguarded, so with such a carrier first the line printed
 * `startSeq: 'null'` — a token the model could not execute.
 */
function appendForeignCompaction(session: Session, range: { start: number; end: number }, turn = 1): void {
  const compactionId = randomUUID()
  const summary: ContentBlock[] = [{ type: 'text', text: 'Foreign summary of the first stretch (host-written, no block ledger).' }]
  const shadowed = session.surface.nodes.slice(
    session.surface.nodes.indexOf(range.start as never),
    session.surface.nodes.indexOf(range.end as never) + 1,
  ) as never[]
  session.append('compaction/start', { compactionId, turn })
  session.append('compaction/summary', {
    compactionId,
    summary,
    shadowedRange: { start: range.start, end: range.end },
    shadowedSeqs: shadowed,
    shadowedTokenCount: 500,
    provider: 'p',
    model: 'm',
    llmStreamCall: { model: 'basic-model' },
    usage: { inputTokens: 1000, outputTokens: 8 },
  })
  session.append('user/message', createUserMessage({ content: summary, source: compactCheckpointSource(compactionId) }), {
    surfaceOp: { op: 'replace', startSeq: range.start as never, endSeq: range.end as never },
    sourceEventSeqs: shadowed,
  })
  session.append('compaction/end', { compactionId, turn })
}

async function fold(session: Session, env: ToolEnvironment, range: { start: number; end: number }, callId: string): Promise<string> {
  const text = await call(session, env, callId, { content: [{ startSeq: range.start, endSeq: range.end, summary: NOTE }] })
  assert.match(text, /Compressed 1 block/, 'fixture fold lands: ' + text)
  return text
}

function activeCarriers(session: Session) {
  return blockRegistry(session).filter((entry) => entry.active && entry.summarySeq !== null)
}

/**
 * The live-session shape: contiguous work segments (NO gaps between them — the
 * carrier checkpoints then sit positionally BEFORE the newer rows) each folded
 * into a block, then a NEW tail segment the table offers as its own row.
 */
async function blocksPlusTail(id: string, blocks: number, tailRows = 3, tailScale = 2): Promise<{ session: Session; env: ToolEnvironment; tail: { start: number; end: number } }> {
  const session = createTestSession(id)
  const env = makeEnv()
  appendTurn(session, 1)
  // Append EVERYTHING first, then fold (tests/prefix-fold.test.ts fixture rule:
  // folding mid-build puts the newest rows inside the protected window).
  const works: Array<{ start: number; end: number }> = []
  for (let index = 0; index < blocks; index += 1) {
    works.push(segment(session, 'w' + index, 100 + index * 7, 2))
  }
  const tail = segment(session, 'tail', 900, tailRows, tailScale)
  for (const [index, work] of works.entries()) await fold(session, env, work, id + '-b' + index)
  return { session, env, tail }
}

// ---------------------------------------------------------------- A-1
test('A-1: an election whose stretch is pure old-carrier distillation is refused with executable guidance', async () => {
  // The live shape: MANY old checkpoint carriers whose summaries alone clear the
  // capacity gate, ZERO table-worthy plain rows (the thin tail is below the note
  // minimum). The election's timeline sees the carriers (the table does not —
  // host guards keep checkpoints out of the kernel geometry), so the cheapest
  // stretch is the OLD-CARRIER DISTILLATION. The alignment guard must refuse it
  // and name the explicit forms.
  // blocks=60 (2026-11-27): the note-weight cap re-derived MIN_CONDENSE_SPAN_TOKENS
  // to 2572 (900/0.35), and a 30-carrier cross shape (~2044t of stored summaries)
  // no longer clears the capacity gate — the election refused at the kernel-minimum
  // branch instead of the table-alignment branch this test pins. 60 carriers
  // (~4088t) restore the intended shape.
  const { session, env } = await blocksPlusTail('align-refuse', 60, 1, 1)
  const table = rangeTable(session, wholeSurfaceRangeView(session) as never, undefined)
  assert.doesNotMatch(table, /seq \d+\.\.\d+ · \d+msg/, 'the fixture really has no plain table row: ' + table.slice(0, 200))
  const pick = pickCondenseSpan(session, turnOf(env, session), 5)
  assert.ok('reason' in pick, 'a pure-carrier pick must be refused: ' + JSON.stringify('reason' in pick ? pick.reason : (pick as CondensePick).spans))
  if (!('reason' in pick)) return
  assert.match(pick.reason, /OUTSIDE the current range table/)
  assert.match(pick.reason, /compress\(\{ content:/, 'the guidance names an executable call shape')
  assert.match(pick.reason, /acp_status/, 'and points back at the latest table')
})

// ---------------------------------------------------------------- A-2
test('A-2: a table-row pick still passes (plain condense regression)', async () => {
  const { session, env, tail } = await blocksPlusTail('align-ok', 3, 8, 2)
  const pick = pickCondenseSpan(session, turnOf(env, session), 5)
  assert.ok(!('reason' in pick), 'a pick is elected: ' + JSON.stringify(pick))
  const elected = pick as CondensePick
  const overlapsTail = elected.spans.some((span) => span.start <= tail.end && span.end >= tail.start)
  assert.ok(overlapsTail, 'the elected stretch overlaps the table-offered tail row')
})

// ---------------------------------------------------------------- A-3
test('A-3: the range table advertises the distill candidates', async () => {
  const { session } = await blocksPlusTail('align-table', 4)
  const carriers = activeCarriers(session)
  assert.ok(carriers.length >= 2, 'the fixture carries multiple active blocks')
  const table = rangeTable(session, wholeSurfaceRangeView(session) as never, undefined)
  assert.match(table, /distill: b1\.\./, 'the distill line names the oldest block: ' + table)
  assert.match(table, /compress\(\{ content: \[\{ startSeq: 'b1', endSeq: 'b/, 'the line carries an executable call')
  assert.match(table, /tier-2/, 'and says what tier 2 costs')
})

// ---------------------------------------------------------------- A-4
test('A-4: the distill line rides the FRAGMENTED table (every plain row below the note minimum)', async () => {
  // 8 contiguous blocks folded one by one: every remaining plain stretch (thin
  // gap runs plus a short tail inside the protected window) stays below the
  // note-carrying minimum, so the range table offers ZERO plain rows — and the
  // explicit distill call must STILL be advertised there (it is the only
  // working move on a fragmented surface).
  const { session, env } = await blocksPlusTail('align-empty', 8)
  const carriers = activeCarriers(session)
  assert.equal(carriers.length, 8, 'the fixture really carries 8 active blocks')
  const table = rangeTable(session, wholeSurfaceRangeView(session) as never, undefined)
  assert.match(table, /distill: b1\.\./, 'the distill line is present on the fragmented table: ' + table)
  assert.match(table, /compress\(\{ content: \[\{ startSeq: 'b1', endSeq: 'b8'/, 'executable call shape')
  void env
})

// ---------------------------------------------------------------- A-5
test('A-5 (2026-11-29): the distill line never prints a null startSeq when the oldest carrier lacks a block id', async () => {
  // A host-carried checkpoint is the OLDEST carrier here and has no ACP block
  // ledger, so its `kernelBlockId` is absent. The old code used that field
  // unguarded, so the table shipped `startSeq: 'null'` — an unexecutable token
  // pointing at a span the model never named. The distill line must skip such
  // carriers and name only blocks that can actually resolve their edges.
  const session = createTestSession('align-null')
  const env = makeEnv()
  appendTurn(session, 1)
  // Append EVERYTHING first, then fold (same rule as blocksPlusTail): folding
  // mid-build puts the newest rows inside the protected window.
  const pre = segment(session, 'pre', 100, 2)
  const works = [segment(session, 'w', 200, 2), segment(session, 'w', 210, 2), segment(session, 'w', 220, 2), segment(session, 'w', 230, 2)]
  segment(session, 'tail', 300, 3)
  appendForeignCompaction(session, pre)
  for (const [index, work] of works.entries()) await fold(session, env, work, 'b' + (index + 1))
  const foreign = activeCarriers(session).find((entry) => typeof entry.kernelBlockId !== 'string')
  assert.ok(foreign !== undefined, 'the fixture really has a carrier without a block id')
  assert.equal(activeCarriers(session)[0]?.summarySeq, foreign?.summarySeq, 'the id-less carrier really is the OLDEST one')
  const table = rangeTable(session, wholeSurfaceRangeView(session) as never, undefined)
  assert.doesNotMatch(table, /distill: null\.\./, 'no null leaks into the distill range: ' + table)
  assert.doesNotMatch(table, /startSeq: 'null'/, 'no unexecutable startSeq token: ' + table)
  assert.match(table, /distill: b\d+\.\.b\d+/, 'the line still advertises a resolvable distill: ' + table)
})

// ---------------------------------------------------------------- A-6
test('A-6 (2026-11-29): the distill endpoints are positional and the checkpoint seqs print ascending', async () => {
  // One compress call with several ranges applies them back-to-front, so the EARLIER
  // stretch receives the LATER summary seq: its carrier sits at an earlier surface
  // position while carrying the higher number. That is exactly what live printed as
  // `distill: b210..b209 (checkpoint seqs 55538..55534, 3 blocks)` — an executable span
  // (`resolveSurfaceRange` judges a span by POSITION only) presented as an inverted seq
  // range. A model reading that will "fix" the inversion by swapping the two ids, and a
  // positionally reversed span is a throw. The endpoints stay positional; the seq pair
  // prints ascending and the copy forbids the swap.
  const session = createTestSession('align-pos')
  const env = makeEnv()
  appendTurn(session, 1)
  const front = segment(session, 'front', 100, 2)
  segment(session, 'gap', 150, 2)
  const back = segment(session, 'back', 200, 2)
  // Six tail rows: `back` is the LATER fold, so it must stay clear of the last-5
  // protected window (the earlier folds of this suite all sit further back already).
  segment(session, 'tail', 300, 6)
  // Fold the LATER stretch first so the earlier carrier ends up with the HIGHER seq.
  await fold(session, env, back, 'align-pos-back')
  await fold(session, env, front, 'align-pos-front')
  const nodes = session.surface.nodes as unknown as number[]
  const carriers = activeCarriers(session)
    .filter((entry) => typeof entry.kernelBlockId === 'string')
    .map((entry) => ({
      id: entry.kernelBlockId as string,
      seq: entry.summarySeq as number,
      index: nodes.indexOf(entry.summarySeq as number),
    }))
  assert.equal(carriers.length, 2, 'both folds leave a carrier on the surface')
  assert.ok(
    carriers.some((a) => carriers.some((b) => a.index < b.index && a.seq > b.seq)),
    'the fixture really puts a higher seq at an earlier position: ' + JSON.stringify(carriers),
  )
  const table = rangeTable(session, wholeSurfaceRangeView(session) as never, undefined)
  const printed = table.match(/distill: (b\d+)\.\.(b\d+)/)
  assert.ok(printed, 'the distill line is present: ' + table)
  const indexById = new Map(carriers.map((carrier) => [carrier.id, carrier.index]))
  assert.ok(
    indexById.get(printed[1] as string)! < indexById.get(printed[2] as string)!,
    `the advertised endpoints are positionally ascending (executable): ${table}`,
  )
  const seqPair = table.match(/checkpoint seqs (\d+)\.\.(\d+)/)
  assert.ok(seqPair, 'the line names the checkpoint seq pair: ' + table)
  assert.ok(
    Number(seqPair[1]) < Number(seqPair[2]),
    `the seq pair never reads as an inverted range: ${table}`,
  )
  assert.match(table, /never swap them by seq/, 'the copy forbids the seq-instinct swap: ' + table)
})

// ---------------------------------------------------------------- A-7
test('A-7 (2026-11-29): carriers that left the surface are neither barriers nor distill edges', async () => {
  // A block stays ACTIVE in the ledger while its checkpoint node is off the visible
  // surface — the host's own backend folding over it, or a pruned row, removes the node
  // without ever referencing the block as a parent. The old code gated the distill line on
  // that ledger count, so a surface whose only block-id carriers had all drifted off the
  // surface selected an empty list and indexed carriers[0] — a TypeError inside the nudge.
  // The barrier figure had the same flaw: live showed 186 barriers on a 3-carrier surface.
  const { session, env } = await blocksPlusTail('align-offsurface', 3)
  const before = activeCarriers(session)
  assert.equal(before.length, 3, 'the fixture really leaves three carriers on the surface')
  appendForeignCompaction(session, { start: before[0]!.summarySeq as number, end: before[2]!.summarySeq as number })
  const nodes = session.surface.nodes as unknown as number[]
  const stillVisible = before.filter((entry) => nodes.includes(entry.summarySeq as number))
  assert.equal(stillVisible.length, 0, 'the foreign fold really took every carrier off the surface')
  const table = rangeTable(session, wholeSurfaceRangeView(session) as never, undefined)
  assert.doesNotMatch(table, /distill:/, 'no distill span is advertised from off-surface carriers: ' + table)
  assert.doesNotMatch(table, /obstacle: barriers/, 'the barrier count names only carriers the model can see: ' + table)
  void env
})
