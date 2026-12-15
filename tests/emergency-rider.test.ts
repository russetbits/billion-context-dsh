/**
 * Emergency nudge — the three table-shape riders (src/nudge.ts:1255-1275).
 *
 * The rider appended at the emergency tier is chosen by the SHAPE of the range
 * table the reader actually sees (`tableShape`), not by any compressible-range
 * count:
 *   - `rows`    → EMERGENCY_ACTION_RIDER_NATIVE   ("Fold a row that STILL LEAVES the floor")
 *   - `none`    → EMERGENCY_ACTION_RIDER_NO_ROWS  ("There is no foldable row in the range table right now")
 *   - `distill` → EMERGENCY_ACTION_RIDER_DISTILL  ("distill the block pair it names")
 *
 * Before this file the third shape had zero coverage, so a copy-paste that made
 * two riders identical (or pointed a distill table at `condense`) stayed green.
 * Each case below asserts BOTH that its own rider is shipped AND that the other
 * two are absent — a rider that ships on the wrong shape is the bug these texts
 * exist to prevent (they are printed beside the table they must not argue with).
 *
 * Fixtures:
 *   - none:    `buildTextSession(4)` — 4 messages render an empty table
 *              (`rangeTable` returns `''`, pinned in tests/prompts.test.ts M4/prompts 4).
 *   - rows:    `buildTextSession(12)` — the table carries plain `seq 1..7` rows.
 *   - distill: the fragmented fixture from tests/table-election-alignment.test.ts:180-215
 *              (A-4): 8 contiguous segments folded one by one, each fold distilling a
 *              block and leaving every remaining plain stretch below the note-carrying
 *              minimum, so the table carries ONLY its `distill: b1..b8` line.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCore, type CompressionCore, type NudgeDecision } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import {
  buildNudgeText,
  EMERGENCY_ACTION_RIDER_DISTILL,
  EMERGENCY_ACTION_RIDER_NATIVE,
  EMERGENCY_ACTION_RIDER_NO_ROWS,
  rangeTable,
} from '../src/nudge.ts'
import {
  appendAssistant,
  appendTurn,
  appendUser,
  buildTextSession,
  createTestSession,
  longText,
  testCore,
  wholeSurfaceRangeView,
} from './helpers.ts'

// ── the three copies, pinned against each other ──────────────────────────────

/** The clause that must appear ONLY in its own rider (the "who folds what" half). */
const NATIVE_MARK = 'Fold a row that STILL LEAVES the floor'
const NO_ROWS_MARK = 'There is no foldable row in the range table right now'
/** The distill marker includes `NOW` so the advisory example line cannot satisfy it. */
const DISTILL_MARK = "content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) NOW"

test('rider copies: three distinct constants, each carrying its own clause', () => {
  assert.notEqual(EMERGENCY_ACTION_RIDER_NATIVE, EMERGENCY_ACTION_RIDER_NO_ROWS)
  assert.notEqual(EMERGENCY_ACTION_RIDER_NATIVE, EMERGENCY_ACTION_RIDER_DISTILL)
  assert.notEqual(EMERGENCY_ACTION_RIDER_NO_ROWS, EMERGENCY_ACTION_RIDER_DISTILL)

  assert.ok(EMERGENCY_ACTION_RIDER_NATIVE.includes(NATIVE_MARK), 'the native copy points at a table row')
  assert.ok(EMERGENCY_ACTION_RIDER_NO_ROWS.includes(NO_ROWS_MARK), 'the zero-row copy denies the row exists')
  assert.ok(EMERGENCY_ACTION_RIDER_DISTILL.includes(DISTILL_MARK), 'the distill copy names the block pair')

  // Every copy keeps the shared action deadline; only the ending differs.
  for (const [label, rider] of [['native', EMERGENCY_ACTION_RIDER_NATIVE], ['no-rows', EMERGENCY_ACTION_RIDER_NO_ROWS], ['distill', EMERGENCY_ACTION_RIDER_DISTILL]] as const) {
    assert.match(rider, /ACTION REQUIRED THIS STEP/, `${label}: the action deadline is present`)
    assert.match(rider, /before doing anything else in this turn/, `${label}: deferring is forbidden`)
  }
  // And none of them is a copy-paste of its neighbour.
  assert.ok(!EMERGENCY_ACTION_RIDER_NATIVE.includes(NO_ROWS_MARK))
  assert.ok(!EMERGENCY_ACTION_RIDER_NATIVE.includes(DISTILL_MARK))
  assert.ok(!EMERGENCY_ACTION_RIDER_NO_ROWS.includes(NATIVE_MARK))
  assert.ok(!EMERGENCY_ACTION_RIDER_NO_ROWS.includes(DISTILL_MARK))
  assert.ok(!EMERGENCY_ACTION_RIDER_DISTILL.includes(NATIVE_MARK))
  assert.ok(!EMERGENCY_ACTION_RIDER_DISTILL.includes(NO_ROWS_MARK))
})

// ── rendering: buildNudgeText picks the rider from the table shape ───────────

/** A kernel decision stub: only the fields buildNudgeText reads are set (same shape as tests/prompts.test.ts). */
function fakeDecision(pct: number, emergency: boolean): NudgeDecision {
  return {
    shouldInject: true,
    reason: 'probe',
    compressibleRanges: [],
    tierTargetBlocks: [],
    contextUsage: pct / 100,
    tier: null,
    breakdown: {
      usage: pct / 100,
      growth: 0,
      growthReference: 0,
      effectiveThreshold: 0,
      nudgeGrowthTokens: 50000,
      growthFloor: 20000,
      hasPendingNudge: 0,
      overLimit: emergency ? 1 : 0,
      emergencyOverride: emergency ? 1 : 0,
      pendingT1: 0,
      pendingT2: 0,
      pendingT3: 0,
    },
  } as never
}

function renderEmergency(session: Session): string {
  return buildNudgeText(fakeDecision(96, true), true, session, wholeSurfaceRangeView(session))
}

// The folded fixture needs the compress tool, so the entry point is the same
// `makeTools` environment tests/table-election-alignment.test.ts uses.
const bigText = (label: string, seed: number): string => longText(label, seed) + longText(label + 'b', seed + 100)
const NOTE = '## Task\nFold the consumed stretch.\n## Now\nNext step is to verify the rider shape.\n'

function makeFoldEnv(): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    foldFloorPct: 0,
    compressCallIdsToHide: new Set(),
  } as never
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

async function fold(session: Session, env: ToolEnvironment, range: { start: number; end: number }, callId: string): Promise<void> {
  const definition = makeTools(env).find((candidate) => candidate.name === 'compress')
  assert.ok(definition, 'the compress tool is registered')
  const out = await definition.execute({ content: [{ startSeq: range.start, endSeq: range.end, summary: NOTE }] } as never, execStub(session, callId))
  const text = typeof out === 'string' ? out : (out as { text: string }).text
  assert.match(text, /Compressed 1 block/, 'fixture fold lands: ' + text)
}

test('rider: a ZERO-row table ships the no-row rider and neither sibling', () => {
  const session = buildTextSession(4)
  assert.equal(rangeTable(session, wholeSurfaceRangeView(session)), '', 'the fixture table is empty')
  const text = renderEmergency(session)
  assert.ok(text.includes(NO_ROWS_MARK), 'the zero-row rider is shipped')
  assert.ok(!text.includes(NATIVE_MARK), 'no "fold a row" advice on a table with no row')
  assert.ok(!text.includes(DISTILL_MARK), 'no distill instruction on a table with no distill line')
})

test('rider: a table with plain rows ships the native rider and neither sibling', () => {
  const session = buildTextSession(12)
  const table = rangeTable(session, wholeSurfaceRangeView(session))
  assert.match(table, /seq \d+\.\.\d+ · \d+msg/, 'the fixture table carries at least one plain row')
  const text = renderEmergency(session)
  assert.ok(text.includes(NATIVE_MARK), 'the table-row rider is shipped')
  assert.ok(!text.includes(NO_ROWS_MARK), 'no "there is no foldable row" on a table that has one')
  assert.ok(!text.includes(DISTILL_MARK), 'no distill instruction on a table of plain rows')
})

test('rider: a fragmented (distill-only) table ships the distill rider and neither sibling', async () => {
  const session = createTestSession('rider-distill')
  const env = makeFoldEnv()
  appendTurn(session, 1)
  // Append everything first, then fold (tests/prefix-fold.test.ts fixture rule:
  // folding mid-build puts the newest rows inside the protected window).
  const works: Array<{ start: number; end: number }> = []
  for (let index = 0; index < 8; index += 1) works.push(segment(session, 'w' + index, 100 + index * 7, 2))
  segment(session, 'tail', 900, 3)
  for (const [index, work] of works.entries()) await fold(session, env, work, 'rider-b' + index)

  const table = rangeTable(session, wholeSurfaceRangeView(session) as never)
  assert.match(table, /distill: b1\.\.b8/, 'the fixture table carries the distill line: ' + table.slice(0, 200))
  assert.doesNotMatch(table, /seq \d+\.\.\d+ · \d+msg/, 'the fixture really has no plain row: ' + table.slice(0, 200))

  const text = renderEmergency(session)
  assert.ok(text.includes(DISTILL_MARK), 'the distill rider is shipped')
  assert.ok(!text.includes(NATIVE_MARK), 'no "fold a row" advice when the table lists no plain row')
  assert.ok(!text.includes(NO_ROWS_MARK), 'the table is not row-less — it names a block pair')
})
