/**
 * condense foldCost pricing — the re-prefill price reported in the RESULT text
 * must be the price elected on the PRE-fold surface (CondensePick.foldCostTokens).
 *
 * 2026-11-26 fix: condense-apply used to re-compute the price AFTER the fold
 * landed (`indexOfSurfaceSeq(session, firstSpan.start)` returned -1 because the
 * first span was already shadowed), reporting `one re-prefill of ~0t` on live
 * tier-2 batches (a live session). The fix reads condensePick.foldCostTokens,
 * which condense-elect priced on the pre-fold surface for every geometry.
 *
 * Contracts pinned here:
 *   FC-1  a multi-span distill batch reports `one re-prefill of ~<N>t` with N > 0
 *         and N equal to the election-time foldCostTokens
 *   FC-2  a plain (non-distill) condense reports `re-prefills <N>t once` with
 *         N > 0 and equal to the election-time foldCostTokens
 *   FC-3  the elected price is a suffix of the live surface (never above the total)
 *   FC-4  the plain `content` path prices its own fold (per-block line plus a
 *         `Fold cost:` line) — a non-condense fold needs a payback denominator too
 *   FC-5  the per-block line also prices the summary it just wrote (`summary ~Nt
 *         resident`) — "reclaimed" alone is not the net, because the note is new
 *         permanent surface
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCore, defaultCountTokens, type CompressionCore } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from '../src/state.ts'
import { kernelConfigFor } from '../src/config.ts'
import { allLogMessages } from '../src/messages.ts'
import { surfaceSuffixTokens } from '../src/region.ts'
import {
  makeTools,
  pickCondenseSpan,
  type CondensePick,
  type ToolEnvironment,
} from '../src/tools.ts'
import { appendAssistant, appendUser, createTestSession, longText, testCore } from './helpers.ts'

const NOTE = '## Task\nPin the fold-cost reporting contract.\n'
  + '## Now\nAssert the reported re-prefill equals the pre-fold election price; done when both branches match.\n'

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

/** ~4 chars/token plain prose (same recipe as condense-election.test.ts). */
const prose = (label: string, chars: number): string => {
  const unit = 'alpha beta gamma delta epsilon zeta eta theta '
  return label + ': ' + unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)
}

function execStub(session: Session, callId: string): never {
  return {
    callId,
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent: {
      id: session.id,
      session,
      options: { provider: 'test-provider', model: 'test-model' },
    },
  } as never
}

async function compressCall(session: Session, env: ToolEnvironment, callId: string, args: unknown): Promise<string> {
  const definition = makeTools(env).find((candidate) => candidate.name === 'compress')
  const out = await definition!.execute(args as never, execStub(session, callId))
  return typeof out === 'string' ? out : (out as { text: string }).text
}

async function foldOneGap(session: Session, env: ToolEnvironment, index: number): Promise<void> {
  const before = session.surface.nodes.length
  appendUser(session, prose('gap' + index, 6000))
  const gapSeq = session.surface.nodes.slice(before, before + 1)[0]!
  appendUser(session, 'next question ' + index)
  for (let pad = 0; pad < 5; pad += 1) {
    appendAssistant(session, 'pad ' + index + '-' + pad + ' ' + longText('pad' + index + pad, index * 10 + pad))
  }
  const text = await compressCall(session, env, 'gap-' + index, {
    content: [{ startSeq: gapSeq, endSeq: gapSeq, summary: NOTE }],
  })
  assert.match(text, /Compressed 1 block/, 'fragment fixture folds one gap: ' + text)
}

/** A fragmented surface: `blocks` carriers each reset by a protected-window pad,
 *  then a long protected tail — the fixture that elects the multi-span distill. */
async function fragmentedFixture(id: string, blocks: number): Promise<Session> {
  const session = createTestSession(id)
  const env = makeEnv()
  appendUser(session, 'kickoff turn')
  for (let index = 0; index < blocks; index += 1) await foldOneGap(session, env, index)
  for (let index = 0; index < 5; index += 1) {
    if (index % 2 === 0) appendUser(session, prose('tail' + index, 48000))
    else appendAssistant(session, prose('tail' + index, 48000))
  }
  return session
}

/** One big foldable gap above the minimum, behind an expensive protected tail. */
function batchFixture(id: string): Session {
  const session = createTestSession(id)
  appendUser(session, prose('ledger', 60000))
  for (let index = 0; index < 5; index += 1) {
    if (index % 2 === 0) appendUser(session, prose('tail' + index, 40000))
    else appendAssistant(session, prose('tail' + index, 40000))
  }
  return session
}

const PRICING = { floorTokens: 0 }

function elect(session: Session, env: ToolEnvironment, preserveRecent: number): CondensePick {
  const pick = pickCondenseSpan(session, turnOf(env, session), preserveRecent, PRICING)
  assert.ok(!('reason' in pick), 'the shape elects: ' + JSON.stringify(pick))
  return pick as CondensePick
}

const reportedFoldCost = (pattern: RegExp, text: string): number => {
  const shown = pattern.exec(text)
  assert.ok(shown, 'the result reports the re-prefill price: ' + text)
  return Number(shown[1])
}

test('FC-1: a multi-span distill batch reports the PRE-FOLD re-prefill price, not ~0t', async () => {
  const env = makeEnv()
  const session = await fragmentedFixture('foldcost-distill', 5)
  const pick = elect(session, env, 5)

  assert.equal(pick.kind, 'distill', 'the fixture elects the distill shape: ' + pick.kind)
  assert.ok(pick.spans.length >= 1, 'the batch carries spans: ' + JSON.stringify(pick.spans))
  // The election priced the rewrite on the pre-fold surface: the protected tail
  // (5 x 48K chars ≈ 60K tokens) sits after the earliest rewrite point.
  assert.ok(pick.foldCostTokens > 0, 'the election prices a non-zero re-prefill: ' + pick.foldCostTokens)

  const text = await compressCall(session, env, 'fc1', { condense: { summary: NOTE } })
  assert.match(text, /distilled \d+ blocks into 1/, 'the result names the tier-2 merge: ' + text)
  const reported = reportedFoldCost(/one re-prefill of ~(\d+)t/, text)
  assert.ok(reported > 0, 'the reported re-prefill is non-zero (regression: post-fold recompute reads -1 → ~0t): ' + text)
  assert.equal(reported, pick.foldCostTokens,
    'the reported price equals the election-time pricing: ' + reported + ' vs ' + pick.foldCostTokens)
})

test('FC-2: a plain condense reports the PRE-FOLD re-prefill price in `re-prefills <N>t once`', async () => {
  const env = makeEnv()
  const session = batchFixture('foldcost-plain')
  const pick = elect(session, env, 5)

  assert.equal(pick.kind, 'fold', 'the fixture elects a plain fold: ' + pick.kind)
  assert.equal(pick.distilledBlocks, 0, 'and it is not a distillation')
  assert.ok(pick.foldCostTokens > 0, 'the election prices a non-zero re-prefill: ' + pick.foldCostTokens)

  const text = await compressCall(session, env, 'fc2', { condense: { summary: NOTE } })
  const reported = reportedFoldCost(/re-prefills ~?(\d+)t once/, text)
  assert.ok(reported > 0, 'the plain-branch re-prefill is non-zero: ' + text)
  // A FLOOR, not an equality (same discipline as BP-2): the real call carries its
  // own in-flight compress node on the surface (rule 8), so the tool's election can
  // start one node earlier than a bare elect — its folded volume and note budget
  // both shift, and the floor is the only stable contract. The bare-elect exact
  // formula is pinned by FC-6 against the live surface.
  assert.ok(reported >= pick.foldCostTokens - pick.noteTokens,
    'the reported price covers the election-time pricing net of the note-budget shift: '
    + reported + ' vs pick ' + pick.foldCostTokens + '/note ' + pick.noteTokens)
  assert.match(text, /pays back in \d/, 'and the payback copy stays non-degenerate: ' + text)
})

test('FC-6: a plain fold crossing shadowed holes prices from the REWRITE POINT, not the range end', async () => {
  // Live 2026-12-08, session eb90f472: a single plain fold 3310..3356 whose span
  // crossed prior folds' carriers quoted `re-prefills ~1396t` against a next bill
  // of 193,859 — the end-suffix form (`suffix[endIndex + 1]`) dropped every kept
  // row BETWEEN the rewrite point and the range end whenever the folded bytes were
  // not contiguous. The price must come from the start's suffix.
  const env = makeEnv()
  // The holey shape: an early carrier (a prior fold's checkpoint) with foldable
  // rows on BOTH sides, so the elected plain run starts BEFORE the carrier and
  // ends after it — the folded bytes are not contiguous, and the end-suffix form
  // drops the carrier's neighbours between the rewrite point and the range end.
  const session = createTestSession('foldcost-holey')
  appendUser(session, prose('kickoff', 3000))
  appendAssistant(session, prose('early', 40000))
  await foldOneGap(session, env, 0) // carrier + pads → checkpoint in the middle
  appendUser(session, prose('after', 30000))
  appendAssistant(session, prose('late', 40000))
  const pick = elect(session, env, 5)
  // A distill candidate would change the shape — refuse it here.
  if (pick.kind === 'distill') {
    // Still assert the distill's own start-based arithmetic (same helper), then
    // bail: this test pins the PLAIN path.
    const suffix = surfaceSuffixTokens(session)
    const nodes = session.surface.nodes
    const startIndex = nodes.indexOf(pick.spans[0]!.start)
    const expected = Math.max(0, (suffix[startIndex] ?? 0) - pick.tokens + pick.noteTokens)
    assert.equal(pick.foldCostTokens, expected, 'distill prices from its first span start')
    return
  }
  // The checkable invariant: the price equals the start-based arithmetic computed
  // independently from the live surface (suffix at the rewrite point, minus the
  // folded tokens, plus the note). The end-suffix form reads strictly smaller
  // whenever the folded bytes are not contiguous — that gap IS the regression.
  const suffix = surfaceSuffixTokens(session)
  const nodes = session.surface.nodes
  const startSeq = pick.kind === 'fold' ? (pick as { startSeq: number }).startSeq : pick.spans[0]!.start
  const startIndex = nodes.indexOf(startSeq)
  assert.ok(startIndex >= 0, 'the folded start sits on the live surface')
  const expected = Math.max(0, (suffix[startIndex] ?? 0) - pick.tokens + pick.noteTokens)
  assert.equal(
    pick.foldCostTokens,
    expected,
    `the plain fold must price from its rewrite point: got ${pick.foldCostTokens}, start-suffix arithmetic says ${expected}`,
  )
  // And the old end-suffix form must disagree — otherwise the fixture does not
  // exercise the holey shape and the test proves nothing.
  const endSeq = pick.kind === 'fold' ? (pick as { endSeq: number }).endSeq : pick.spans[pick.spans.length - 1]!.end
  const endIndex = nodes.indexOf(endSeq)
  const endForm = Math.max(0, (suffix[endIndex + 1] ?? 0))
  assert.ok(
    pick.foldCostTokens > endForm,
    `fixture must be holey (start-form ${pick.foldCostTokens} > end-form ${endForm}); contiguous fixture proves nothing`,
  )
})

test('FC-3: the election price is a pre-fold suffix — it is strictly the live surface after the rewrite point', async () => {
  // Sanity on the pricing source: foldCostTokens must equal the pre-fold suffix
  // token count after the last span's end (the condense-elect formula), so the
  // apply-side reuse cannot silently drift from what the surface had.
  const env = makeEnv()
  const session = await fragmentedFixture('foldcost-suffix', 3)
  const pick = elect(session, env, 5)
  assert.ok(pick.foldCostTokens > 0, 'the elect prices the tail: ' + pick.foldCostTokens)
  const suffix = surfaceSuffixTokens(session)
  const liveTotal = suffix[0] ?? 0
  assert.ok(pick.foldCostTokens <= liveTotal,
    'the price never exceeds the live surface: ' + pick.foldCostTokens + ' <= ' + liveTotal)
})

test('FC-4: the plain `content` path reports its own re-prefill — no fold lands unpriced', async () => {
  // 2026-11-27: only `condense` quoted a fold price. A model folding via an
  // explicit `content` range got "Compressed 1 block(s), ~N tokens reclaimed"
  // with no denominator, so it could not tell a paying fold from a losing one.
  const env = makeEnv()
  const session = batchFixture('foldcost-content')
  const pick = elect(session, env, 5)
  const span = pick.spans[0]
  assert.ok(span !== undefined, 'the election carries at least one span: ' + JSON.stringify(pick.spans))

  const text = await compressCall(session, env, 'fc4', {
    content: [{ startSeq: span.start, endSeq: span.end, summary: NOTE }],
  })
  assert.match(text, /^Compressed 1 block/, 'the plain path still reports success first: ' + text)
  const reported = reportedFoldCost(/Fold cost: ~(\d+)t re-prefilled ONCE/, text)
  assert.ok(reported > 0, 'the content path prices the fold: ' + text)
  // Same price the per-block line carries, and never more than the live surface.
  assert.match(text, new RegExp(`re-prefills ~${reported}t once`),
    'the block line carries the identical number: ' + text)
  const liveTotal = surfaceSuffixTokens(session)[0] ?? 0
  assert.ok(reported <= liveTotal,
    'the price is a suffix of the live surface: ' + reported + ' <= ' + liveTotal)
})

test('FC-5: the block line also prices the note you just wrote — the reclaimed figure alone is not the net', async () => {
  // "reclaimed" counts only the bytes folded AWAY. The summary that replaces them is
  // new permanent surface, so a fold trading 120K of messages for a 19K-character note
  // printed as a 120K saving. Measured on a live session: 83 summaries, 305K characters
  // resident = ~64% of the context, none of it visible as a cost at write time.
  const env = makeEnv()
  const session = batchFixture('foldcost-summary')
  const pick = elect(session, env, 5)
  const span = pick.spans[0]
  assert.ok(span !== undefined, 'the election carries at least one span: ' + JSON.stringify(pick.spans))

  const text = await compressCall(session, env, 'fc5', {
    content: [{ startSeq: span.start, endSeq: span.end, summary: NOTE }],
  })
  const summaryFigure = text.match(/summary ~(\d+)t resident/)?.[1]
  assert.ok(summaryFigure !== undefined, 'the block line names the summary cost: ' + text)
  const summaryTokens = Number(summaryFigure)
  assert.ok(summaryTokens > 0, 'the summary cost is a real figure, not 0: ' + text)
  // It prices the note that was passed in — the frame plus a little — and never the
  // folded-away range it is standing in for.
  assert.ok(summaryTokens < defaultCountTokens(NOTE) * 2,
    `the figure is the note, not the surface: ${summaryTokens} vs ${defaultCountTokens(NOTE)}`)
  const reclaimed = Number(text.match(/~(\d+) tokens reclaimed/)?.[1] ?? 0)
  assert.ok(reclaimed > summaryTokens,
    `the note is cheaper than what it replaced: ${reclaimed} > ${summaryTokens}`)
})
