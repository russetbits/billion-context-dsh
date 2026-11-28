/**
 * nudge-guidance-omit.test.ts — the kernel-side B6 switch.
 *
 * The engine used to render the kernel's full nudge and then cut the philosophy /
 * HOW TO COMPRESS / tier-rule blocks back out (`stripNudgeGuidance`). The kernel now
 * offers `renderNudgeText(decision, prompts, { omitGuidance: true })`, so those blocks
 * are never appended. This file pins the two properties that make that swap safe:
 *
 *  1. FIDELITY — the omitted render is byte-identical to the stripped render for every
 *     voice (gentle, emergency, tier-2), so the model sees exactly what it saw before.
 *  2. PARITY — the default render is untouched: the philosophy and rule blocks are
 *     still there when the switch is off, so nothing else that reads kernel output
 *     changes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultPrompts,
  renderNudgeText,
  COMPRESS_PHILOSOPHY,
  HOW_TO_COMPRESS_RULES,
  TIER2_DISTILL_RULES,
} from '../src/kernel/index.ts'
import type { NudgeDecision } from '../src/kernel/index.ts'
import { stripNudgeGuidance } from '../src/nudge.ts'

const breakdown = {
  system: 1000,
  tool: 2000,
  summaries: 0,
  code: 0,
  text: 3000,
  growth: 7000,
}

const decision = (overrides: Partial<NudgeDecision> = {}): NudgeDecision =>
  ({
    shouldInject: true,
    reason: 'probe',
    compressibleRanges: [
      {
        startRef: 'm00010',
        endRef: 'm00016',
        count: 7,
        tokens: 7227,
        toolPct: 0,
        textPct: 100,
        userMsgs: 0,
      },
    ],
    protectedRanges: [],
    tierTargetBlocks: [],
    contextUsage: 0.5,
    tier: null,
    contextBreakdown: breakdown,
    breakdown: {
      usage: 0.5,
      growth: 7000,
      growthReference: 0,
      effectiveThreshold: 0,
      nudgeGrowthTokens: 50000,
      growthFloor: 20000,
    },
    ...overrides,
  }) as never

const tierDecision = decision({
  tier: 2,
  tierTargetBlocks: [
    {
      blockId: 'b1',
      tier: 1,
      effectiveMessageIds: ['m1', 'm2', 'm3'],
      compressedTokens: 9000,
      summary: 'first tier-1 summary',
    },
    {
      blockId: 'b2',
      tier: 1,
      effectiveMessageIds: ['m4', 'm5'],
      compressedTokens: 8000,
      summary: 'second tier-1 summary',
    },
  ],
})

const emergencyDecision = decision({
  contextUsage: 0.96,
  breakdown: {
    usage: 0.96,
    growth: 7000,
    growthReference: 0,
    effectiveThreshold: 0,
    nudgeGrowthTokens: 50000,
    growthFloor: 20000,
    overLimit: true,
  },
})

const cases = [
  { name: 'gentle', decision: decision() },
  { name: 'emergency', decision: emergencyDecision },
  { name: 'tier-2', decision: tierDecision },
]

for (const c of cases) {
  test(`omitGuidance: the ${c.name} render is byte-identical to the stripped render`, () => {
    const stripped = stripNudgeGuidance(renderNudgeText(c.decision).text)
    const omitted = renderNudgeText(c.decision, defaultPrompts, { omitGuidance: true }).text
    assert.equal(omitted, stripped, `${c.name}: the model must see exactly what it saw before`)
  })
}

for (const c of cases) {
  test(`default render keeps the guidance sections (${c.name}) — the switch does not fork the kernel`, () => {
    const full = renderNudgeText(c.decision).text
    assert.ok(full.includes(COMPRESS_PHILOSOPHY), `${c.name}: philosophy still appended by default`)
    assert.ok(full.includes(HOW_TO_COMPRESS_RULES), `${c.name}: rules still appended by default`)
    if (c.name === 'tier-2') {
      assert.ok(full.includes(TIER2_DISTILL_RULES), 'tier-2 rules still appended by default')
    }
    const omitted = renderNudgeText(c.decision, defaultPrompts, { omitGuidance: true }).text
    assert.equal(omitted.includes(COMPRESS_PHILOSOPHY), false)
    assert.equal(omitted.includes(HOW_TO_COMPRESS_RULES), false)
  })
}

test('the frame, breakdown, tier line and batch tip survive the omission', () => {
  const omitted = renderNudgeText(tierDecision, defaultPrompts, { omitGuidance: true }).text
  assert.ok(
    omitted.startsWith('This is an efficiency nudge to compress early and keep context lean'),
    'the efficiency frame survives',
  )
  assert.ok(omitted.includes('Context breakdown:'), 'the context breakdown survives')
  assert.ok(omitted.includes('[TIER 2 DISTILLATION TRIGGER]'), 'the tier trigger line survives')
  assert.ok(omitted.includes('b1'), 'the target-block list survives')
  assert.ok(omitted.includes('Example: compress('), 'the example line survives')
})
