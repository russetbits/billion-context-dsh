/**
 * FC — the fold floor and the kept quantity must be in ONE token caliber.
 *
 * The bug (live, session fc05162d, 2026-12-11): `floorTokens` is a
 * PROVIDER-caliber amount — `modelContextLimit × foldFloorPct`, and
 * `modelContextLimit` is the provider's own window — while every surface figure
 * the gate reads (`surfaceSuffixTokens`, `keptTokens`, `liveAfterTokens`) is our
 * LOCAL `defaultCountTokens` estimate. Comparing them directly scales the guard
 * by the tokenizer gap: on that session the provider billed ×2.00 what the
 * estimator counted, so the 16,384 floor demanded 32,768 provider tokens and a
 * condense that would have left 29,502 provider tokens standing (well clear of
 * the floor) was refused.
 *
 * The fix converts the floor into the local caliber once, at the ONE predicate
 * (`belowSurfaceFloorFor`), and prints the floor unconverted (it was already a
 * provider figure; converting it again is what made 16,384 print as 32,768).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Session } from '@deepseek-ai/dsh-session'
import { belowSurfaceFloorFor, belowSurfaceFloor, buildCompressibleSeqRanges, foldSpanPricing, surfaceTokens, type SeqCompressibleRange } from '../src/region.ts'
import { foldPlanOf } from '../src/nudge.ts'
import { condenseNoCandidateReason } from '../src/condense-note.ts'
import { recordRequestPair, billedRatioOf } from '../src/usage.ts'
import { buildTextSession, createTestSession, wholeSurfaceRangeView } from './helpers.ts'

/** A session whose paired sample says the provider bills `ratio` × our estimate. */
function sessionWithRatio(ratio: number, id = 'fc'): Session {
  const session = createTestSession(id)
  recordRequestPair(session, 1000 * ratio, 1000)
  return session
}

// The measured shape of the refusal: 16,384 provider floor, 14,751 local kept.
const FLOOR = 16384
const LOCAL_KEPT = 14751
const LOCAL_TOTAL = 20000

test('FC-1: a 2.00 tokenizer gap does NOT turn a 16,384 provider floor into a 32,768 demand', () => {
  const session = sessionWithRatio(2)
  // The shape that DISTINGUISHES "divide the floor" from "multiply it", which the
  // measured values alone do not: at total 20,000 a multiplied floor (32,768) is
  // above the whole surface, so `belowSurfaceFloor` short-circuits on `total > floor`
  // and returns false for the WRONG reason — the same answer the correct code gives.
  // With a surface comfortably above both candidate floors, only the multiplied one
  // still guards.
  assert.equal(belowSurfaceFloor(40000, 15000, FLOOR), true, 'raw comparison refuses (the bug)')
  assert.equal(belowSurfaceFloorFor(session, 40000, 15000, FLOOR), false, 'divided floor clears it')
  // And the measured shape too, so the regression reads like the live session it came from.
  assert.equal(belowSurfaceFloor(LOCAL_TOTAL, LOCAL_KEPT, FLOOR), true, 'the measured shape was refused')
  assert.equal(belowSurfaceFloorFor(session, LOCAL_TOTAL, LOCAL_KEPT, FLOOR), false, 'and is folded now')
})

test('FC-1b: with NO paired sample the ratio is exactly 1 and the boundary is unmoved', () => {
  // `billedRatioOf` returns 1 when the session has no paired sample — that is the
  // calibration-free path every fresh session takes, and it is NOT the same as
  // `sessionWithRatio(1)`, which the MIN clamp lifts to 1.05.
  const bare = createTestSession('fc-uncalibrated')
  assert.equal(belowSurfaceFloorFor(bare, 20000, FLOOR - 1, FLOOR), true, 'one under the floor still refuses')
  assert.equal(belowSurfaceFloorFor(bare, 20000, FLOOR, FLOOR), false, 'exactly at the floor clears it')
  assert.equal(belowSurfaceFloorFor(bare, FLOOR, FLOOR - 1, FLOOR), false, 'a surface at the floor cannot be guarded')
})

test('FC-2: a paired sample BELOW 1.05 is clamped up, so the floor only ever shrinks', () => {
  // `sessionWithRatio(1)` does not produce ratio 1: MIN_TOKENIZER_INFLATION lifts any
  // sample under 1.05, because a safety guard must not assume the engine bills less
  // than we estimate. 16,384 / 1.05 ≈ 15,604.
  const session = sessionWithRatio(1)
  assert.equal(belowSurfaceFloorFor(session, 20000, 15604, FLOOR), false, 'exactly the clamped floor clears')
  assert.equal(belowSurfaceFloorFor(session, 20000, 15603, FLOOR), true, 'one under it refuses')
})

test('FC-3: a cheaper-than-estimated provider must not tighten the floor', () => {
  // ratio 0.9 (the provider bills LESS) is clamped UP to MIN_TOKENIZER_INFLATION
  // (1.05) by `billedRatioOf`, so the local floor only ever SHRINKS (16,384 / 1.05
  // ≈ 15,604), never grows toward 16,384 / 0.9 ≈ 18,204. A safety guard must not
  // assume the engine bills less than we estimate, but it also must not manufacture
  // a stricter floor out of a discount.
  const session = sessionWithRatio(0.9)
  assert.equal(belowSurfaceFloorFor(session, LOCAL_TOTAL, 15800, FLOOR), false, '15,800 clears the clamped 15,604 floor — not tightened to 18,204')
  assert.equal(belowSurfaceFloorFor(session, LOCAL_TOTAL, LOCAL_KEPT, FLOOR), true, '14,751 is still under it')
})

test('FC-4: no floor configured never refuses', () => {
  const session = sessionWithRatio(2)
  assert.equal(belowSurfaceFloorFor(session, LOCAL_TOTAL, 1, undefined), false)
  assert.equal(belowSurfaceFloorFor(session, LOCAL_TOTAL, 1, 0), false)
})

test('FC-5: a surface already under the floor is not refused (fold cannot help)', () => {
  const session = sessionWithRatio(2)
  // total <= floorLocal: there was no room to keep, so guarding here would reject
  // every compress on a short session instead of protecting a working set.
  assert.equal(belowSurfaceFloorFor(session, 5000, 4000, FLOOR), false)
})

test('FC-6: the refusal prints the floor UNCONVERTED — one caliber, not two', () => {
  const text = condenseNoCandidateReason({
    startIndex: 0,
    endIndex: 10,
    nearest: {
      startSeq: 1,
      endSeq: 10,
      tokens: 5000,
      keptTokens: LOCAL_KEPT,
      workingSet: 9000,
      foldCostTokens: 1000,
      failed: ['capacity'],
    },
    surfaceTotal: LOCAL_TOTAL,
    floorTokens: FLOOR,
    payback: null,
    eligibleRangeCount: 1,
    guardedRowCount: 0,
    caliber: { ratio: 2, label: 'provider-est (x2.00)' },
  })
  // The kept figure converts (local → provider): 14,751 × 2 = 29,502.
  assert.match(text, /~29502 tokens visible/, 'kept stays converted')
  // The floor does NOT: it is already the provider's own number.
  assert.match(text, /fold floor ~16384 /, 'the floor prints verbatim')
  assert.ok(!/fold floor ~32768/.test(text), 'the floor must never be multiplied a second time')
})

// ---------------------------------------------------------------------------
// FC-7 / FC-8: the two range-ROW gates that were raw comparisons until a review
// pass caught them. Both are model-visible: a row marked `below floor` is one the
// model is told it cannot fold, so a ×2.00 gap hid every span between 8,192 and
// 16,384 local tokens (16,384–32,768 provider) from BOTH the range table and the
// batch plan. Neither had a test, which is why the omission survived a full
// green suite.
// ---------------------------------------------------------------------------

/** A `FoldPricing` carrying nothing but the floor — the other fields are not gates. */
const PRICING = { floorTokens: FLOOR } as const

function row(partial: Partial<SeqCompressibleRange> & Pick<SeqCompressibleRange, 'start' | 'end' | 'tokens' | 'foldCostTokens'>): SeqCompressibleRange {
  return {
    count: 1,
    chars: 0,
    toolPct: 0,
    images: 0,
    files: 0,
    spills: 0,
    liveAfterFoldTokens: 0,
    belowFloor: false,
    ...partial,
  }
}

test('FC-7: a REAL priced span is not marked below floor when only the raw caliber would', () => {
  // An earlier version of this test asserted the predicate directly and never
  // exercised the producing code at all — reverting `foldSpanPricing`'s marker to the
  // raw comparison left it green. This one reads the real return value.
  const session = buildTextSession(40, 'fc-7')
  recordRequestPair(session, 2 * surfaceTokens(session), surfaceTokens(session))
  const total = surfaceTokens(session)
  const nodes = session.surface.nodes
  const start = nodes[2]!
  const end = nodes[5]!
  // A floor just under the surface: the raw comparison marks any span that leaves
  // less than it standing; halved, the same remainder clears it comfortably.
  const floor = Math.floor(total * 0.95)
  const priced = foldSpanPricing(session, start, end, { floorTokens: floor })
  assert.ok(priced.liveAfterTokens !== undefined, 'the span prices')
  const kept = priced.liveAfterTokens
  assert.ok(kept < floor, `fixture: the raw comparison would mark it (kept ${kept} < floor ${floor})`)
  assert.ok(kept >= Math.round(floor / billedRatioOf(session)), `fixture: the halved floor clears it`)
  assert.equal(priced.belowFloor, false, 'the priced span must not read below floor')

  // The control: the same span in an UNPAIRED session keeps the raw marking.
  const bare = buildTextSession(40, 'fc-7-bare')
  const bareTotal = surfaceTokens(bare)
  const bareNodes = bare.surface.nodes
  const barePriced = foldSpanPricing(bare, bareNodes[2]!, bareNodes[5]!, { floorTokens: Math.floor(bareTotal * 0.95) })
  assert.equal(barePriced.belowFloor, true, 'uncalibrated, the same shape is marked — so the assertion above measures the caliber')
})

test('FC-8: the batch plan does not drop a fold the caliber wrongly refused', () => {
  // One batch whose post-fold surface is 20,000 local with 15,000 kept: raw says
  // below floor, so `foldPlanOf` returned null and the nudge advertised no batch at
  // all — the model was told "fold nothing" while a legal fold existed.
  const session = sessionWithRatio(2)
  const batch = [row({ start: 1, end: 10, tokens: 5000, foldCostTokens: 4000, liveAfterFoldTokens: 15000 })]
  assert.equal(foldPlanOf(batch, 0, PRICING), null, 'without a session the raw gate still refuses (ratio 1)')
  const plan = foldPlanOf(batch, 0, PRICING, session)
  assert.ok(plan !== null, 'with the paired sample the same batch is visible')
  assert.equal(plan.reclaimTokens, 5000)
})

test('FC-9: no call site reintroduces the raw comparison', () => {
  // The two omissions this guards were BOTH found by a review pass, not by a test:
  // `buildCompressibleSeqRanges` (range rows) and `foldPlanOf` (batch gate) kept
  // comparing the provider floor against a local figure while the suite stayed green.
  // A shape assertion catches "someone added a call site", which no behavioral test
  // can cover, because every behavioral test covers the sites that existed when it was
  // written. It is a SECOND line, not the first: a ternary wrapper or an inlined copy
  // of the comparison walks through it (measured by a review pass), so FC-7 and FC-8
  // carry the behavioral weight and this one only keeps the obvious regression out.
  //
  // All four files that hold a gate are scanned — an earlier version listed only the
  // two that carry the definition and the nudge plan, which left the two condense
  // paths unwatched.
  const allowed = new Set([
    'src/region.ts',
    'src/nudge.ts',
    'src/condense-elect.ts',
    'src/condense-apply.ts',
  ])
  const rawCall = /\bbelowSurfaceFloor\(/g
  for (const file of allowed) {
    const text = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    const hits = [...text.matchAll(rawCall)].map((match) => ({
      line: text.slice(0, match.index ?? 0).split('\n').length,
      // the surrounding line decides whether it is the definition, the internal
      // delegation inside `belowSurfaceFloorFor`, or a real call site
      text: text.split('\n')[(text.slice(0, match.index ?? 0).split('\n').length) - 1] ?? '',
    }))
    const offenders = hits.filter((hit) => (
      !hit.text.includes('export function belowSurfaceFloor(')
      && !hit.text.includes('return belowSurfaceFloor(')
      // `foldPlanOf`'s documented ratio-1 fallback: with no session there is no paired
      // sample, so `billedRatioOf` answers exactly 1 and the raw test IS the calibrated one.
      && !hit.text.includes('? belowSurfaceFloor(')
    ))
    assert.deepEqual(
      offenders,
      [],
      `${file} compares the provider floor against a local figure; use belowSurfaceFloorFor(session, …)`,
    )
  }
})
