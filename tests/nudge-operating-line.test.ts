/**
 * RAW-4 — the OPERATING line must never claim the provider window is exhausted.
 *
 * Live 2026-12-07, efficient preset (raw window 300,000): the nudge printed
 *
 *   Context: 173324t (58% of the 300000t window).
 *   ⚠️ Context limit reached — compress now.
 *
 * `⚠️ Context limit reached` is the EMERGENCY copy, and it was selected by
 * `isEmergency = emergencyOverride || overLimit`. `overLimit` is
 * `usage >= nudgeMaxContextLimitPct`, and efficient puts that at 0.60 — an
 * OPERATING line 40% short of the window. Two different facts shared one
 * sentence, and the sentence was false for one of them.
 *
 * The verdict now stays on the emergency band alone. `breakdown.overLimit`
 * survives for diagnostics; it never reaches the copy.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { renderNudgeText } from '../src/kernel/index.ts'

import type { NudgeDecision } from '../src/kernel/types.ts'

function decision(overLimit: 0 | 1, emergencyOverride: 0 | 1): NudgeDecision {
  return {
    shouldInject: true,
    reason: 'test',
    compressibleRanges: [],
    contextUsage: 0.6,
    tier: 1,
    breakdown: {
      usage: 0.6,
      change: 1_050,
      changeReference: 199_731,
      changeFloor: 24_000,
      overLimit,
      emergencyOverride,
      pendingT1: 2_000,
      pendingT2: 0,
      pendingT3: 0,
      maxPending: 2_000,
    },
    contextBreakdown: {
      system: 0,
      tool: 1_000,
      summaries: 0,
      code: 0,
      text: 1_000,
      total: 2_000,
      change: 1_050,
    },
  } as NudgeDecision
}

test('RAW-4: the operating line (overLimit) never renders the emergency copy', () => {
  // 60% of the raw window under the efficient preset: past the operating line,
  // 40% of the window still free.
  const text = renderNudgeText(decision(1, 0), undefined, { omitGuidance: true }).text
  assert.doesNotMatch(
    text,
    /Context limit reached/,
    'an operating-line crossing must not claim the provider window is exhausted',
  )
  assert.match(
    text,
    /not an overflow warning/,
    'the efficiency copy is the honest one at this occupancy',
  )
})

test('RAW-4b: a real emergency still renders the emergency copy', () => {
  const text = renderNudgeText(decision(0, 1), undefined, { omitGuidance: true }).text
  assert.match(
    text,
    /Context limit reached/,
    'the emergency band keeps the strong alert — that is its whole purpose',
  )
})

test('RAW-4c: overLimit without an emergency stays out of the tier trigger line too', () => {
  // The tier branches had the same `isEmergency` gate, so a tier nudge at the
  // operating line printed `[EMERGENCY — TIER 2 DISTILLATION] Context limit
  // reached — distill NOW`. Same false claim, different paragraph.
  const tiered = { ...decision(1, 0), tier: 2 as const, tierTargetBlocks: [] }
  const text = renderNudgeText(tiered, undefined, { omitGuidance: true }).text
  assert.doesNotMatch(text, /Context limit reached/)
  assert.match(text, /\[TIER 2 DISTILLATION TRIGGER\]/)
})
