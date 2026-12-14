/**
 * Printed caliber (an earlier pass G9, cross-review 2026-11-28).
 *
 * Every figure a MODEL reads must be in ONE unit — the provider-billed one that
 * `live`/`peak`/`window` already use — converted by the SAME ratio, and labelled
 * so an uncalibrated estimate is never mistaken for a billed number. Gates and
 * geometry stay local; only the printed number converts, so a printed floor and
 * a printed row size satisfy the same inequality the gate applies.
 *
 * Contracts pinned here (CL-1..CL-4):
 *   CL-1  no paired sample ⇒ `local-est`, ratio 1 (never a guessed haircut)
 *   CL-2  a paired sample ⇒ `provider-est (×N)` with the paired factor
 *   CL-3  a refusal's floor, live and shortfall convert by the same ratio, and the
 *         printed inequality still matches the local gate
 *   CL-4  the no-candidate reason converts its minimum too (one caliber, one file)
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MAX_TOKENIZER_INFLATION, MIN_TOKENIZER_INFLATION, billedRatioOf, billedTokens, caliberLabelOf, displayInflation, recordRequestPair } from '../src/usage.ts'
import { condenseFloorRefusal, condenseNoCandidateReason } from '../src/condense-note.ts'
import { MIN_CONDENSE_SPAN_TOKENS } from '../src/region.ts'
import { createTestSession } from './helpers.ts'

const pick = (tokens: number, kept: number, floor: number, foldCost: number): never => ({
  spans: [{ start: 1, end: 4, endBlock: null, carriers: [], tokens }],
  tokens,
  noteTokens: 900,
  keptTokens: kept,
  workingSetTokens: kept,
  workingSetTotal: Math.max(kept, floor),
  floorTokens: floor,
  belowFloor: kept < floor,
  aboveFloorAvailable: false,
  guardedRowCount: 3,
  eligibleRangeCount: 3,
  carrierCount: 0,
  foldCostTokens: foldCost,
  paybackRequests: 1,
  gates: { capacity: kept >= floor },
}) as never

test('CL-1: an uncalibrated session prints local-est with ratio 1', () => {
  const session = createTestSession('cl1')
  assert.equal(billedRatioOf(session), 1)
  assert.equal(caliberLabelOf(session), 'local-est')
  assert.equal(billedTokens(1000, 1), 1000)
})

test('CL-2: a paired sample labels the printed caliber with its factor', () => {
  const session = createTestSession('cl2')
  recordRequestPair(session, 20000, 10000)
  assert.equal(billedRatioOf(session), 2)
  assert.equal(caliberLabelOf(session), 'provider-est (x2.00)')
})

test('CL-2b: DISPLAY keeps a cheaper-than-estimated provider, the safety gate does not', () => {
  // Measured on a Chinese session (2026-12-10): the provider billed 0.69x what our
  // counter estimated. The safety floor (MIN_TOKENIZER_INFLATION) lifts that to 1.05
  // for fit checks — correct there, catastrophic here: the range table multiplied a
  // 107.8K local estimate by 1.05 and advertised 110.0K of compressible context
  // inside a 76.0K prompt. Display must never print a part larger than its whole.
  const session = createTestSession('cl2b')
  recordRequestPair(session, 6900, 10000)
  assert.equal(billedRatioOf(session), MIN_TOKENIZER_INFLATION, 'the safety gate still refuses to believe the provider is cheaper')
  assert.equal(displayInflation(session), 0.69, 'display reports the measured ratio verbatim')
  assert.equal(displayInflation(createTestSession('cl2b-empty')), undefined, 'no pair → no ratio to report')
})

test('CL-2c: the display ratio is still capped so a degenerate pair cannot inflate rows unbounded', () => {
  const session = createTestSession('cl2c')
  recordRequestPair(session, 90000, 1000)
  assert.equal(displayInflation(session), MAX_TOKENIZER_INFLATION)
})

test('CL-3: the refusal prints live, floor and shortfall in ONE caliber — and only the local side converts', () => {
  const local = condenseFloorRefusal(pick(9000, 7495, 16384, 9000), 16384)
  const billedCopy = condenseFloorRefusal(pick(9000, 7495, 16384, 9000), 16384, undefined, {
    ratio: 2,
    label: 'provider-est (x2.00)',
  })
  assert.match(local, /totaling 9000t/)
  assert.match(billedCopy, /totaling 18000t/)
  assert.match(billedCopy, /leaves ~14990 live \(provider-est \(x2\.00\)\)/)
  // The floor is a PROVIDER amount already (`window × foldFloorPct`); multiplying it by
  // the same ratio printed 16,384 as 32,768 — two numbers that LOOKED like one caliber
  // while the gate demanded twice the working set it was chosen to mean (2026-12-11,
  // session fc05162d). This test used to pin that doubling.
  assert.match(billedCopy, /fold floor ~16384/)
  assert.ok(!/fold floor ~32768/.test(billedCopy), 'the floor must never be converted a second time')
  // The shortfall is provider − provider: 16,384 floor against 14,990 billed live.
  assert.match(billedCopy, /short by ~1394/)
  // The inequality must survive the conversion or the copy contradicts the gate.
  const printedLive = Number(billedCopy.match(/~(\d+) live/)?.[1] ?? 0)
  const printedFloor = Number(billedCopy.match(/fold floor ~(\d+)/)?.[1] ?? 0)
  assert.ok(printedLive < printedFloor, 'printed live stays under the printed floor')
})

test('CL-4: the no-candidate reason carries the same caliber', () => {
  const reason = condenseNoCandidateReason({
    startIndex: 0,
    endIndex: 4,
    nearest: { startSeq: 1, endSeq: 5, tokens: 1200, keptTokens: 9000, workingSet: 9000, foldCostTokens: 1000, failed: ['capacity'] },
    surfaceTotal: 20000,
    floorTokens: 16384,
    payback: 0.83,
    eligibleRangeCount: 2,
    guardedRowCount: 1,
    caliber: { ratio: 1.5, label: 'provider-est (x1.50)' },
  })
  assert.match(reason, /removes ~1800 tokens \(provider-est \(x1\.50\)\)/)
  assert.match(reason, new RegExp(`~${Math.round(MIN_CONDENSE_SPAN_TOKENS * 1.5)}-token minimum`))
  assert.doesNotMatch(reason, new RegExp(`~${MIN_CONDENSE_SPAN_TOKENS}-token minimum`))
})

test('CL-5: the overflow projection keeps its own inflation — never multiplied by the billing ratio', () => {
  // The overflow fit is `liveAfter × pairedInflation + requestOverhead`. The ratio
  // there is the tokenizer gap on the counted part; the billing ratio is the SAME
  // paired number used for PRINTING. Multiplying a projected live size by it again
  // would double the correction and refuse the one fold that could save the request
  // (a review pass, re-litigated round 4). Guarded by structure: the overflow path must
  // not read the print-side helper at all.
  const source = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8')
  assert.ok(!source.includes('billedRatioOf'), 'the overflow path must not consume the print-side billing ratio')
  assert.ok(source.includes('pairedInflation'), 'it reads the paired inflation once, for its own projection')
})
