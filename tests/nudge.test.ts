import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCore, defaultCountTokens, type CompressionCore, type NudgeDecision } from '../src/kernel/index.ts'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { MIN_CONDENSE_SPAN_TOKENS, surfaceTokens } from '../src/region.ts'
import { recordRequestPair } from '../src/usage.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpStateStore } from '../src/state.ts'
import { kernelConfigFor } from '../src/config.ts'
import { EMERGENCY_NUDGE_MAX_PER_TURN, buildNudge, buildNudgeText, checkpointNodeText, computeSurfaceBreakdown, foldPlanOf, nestedContainerOf, rangeTable, resolveTokenCount, type NudgeGate } from '../src/nudge.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { rebuildBlockLedger, runCompactionTransaction } from '../src/region.ts'
import { allLogMessages, eventsToCoreMessages, isCheckpointNode, surfaceEventsOf } from '../src/messages.ts'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { randomUUID } from 'node:crypto'
import { appendToolCall, appendToolResult, appendTurn, appendUser, buildTextSession, createTestSession, longText, testCore, wholeSurfaceRangeView } from './helpers.ts'
import { billPredatesLatestRewrite, calibrateRequestPair, foldAwaitingBill, lastRequestBreakdown, lastRequestUsage, recordFoldOutcome, recordPendingFoldQuote, setCalibrationAnchor } from '../src/usage.ts'

function fakeAgent(session: import('@deepseek-ai/dsh-session').Session): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: new Context(),
  } as unknown as Agent
}

function fakeExec(session: import('@deepseek-ai/dsh-session').Session): ToolRunContext {
  const agent = fakeAgent(session)
  return {
    callId: 'call-acp',
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

function makeEnv(limit: number): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
    // This file tests nudge copy and tiers, not fold pricing: an 8K window would
    // otherwise clamp the working-set floor to its 8K minimum and refuse the
    // tier-1 compressions this fixture needs to exist.
    foldFloorPct: 0,
  }
}

function toolOf(env: ToolEnvironment, name: string) {
  const tool = makeTools(env).find((definition) => definition.name === name)
  assert.ok(tool, `tool ${name} registered`)
  return tool
}

test('M4: buildNudge injects a compressible-range table under pressure', () => {
  // Small window + long history → the kernel recommends compression.
  const env = makeEnv(4000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()

  const outcome = buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges)
  assert.ok(outcome !== null, 'a nudge is produced under pressure')
  const text = outcome!.message.content.map((block) => (block as { text?: string }).text ?? '').join('')
  assert.match(text, /compress/i)
  assert.match(text, /seq \d+\.\.\d+/, 'the range table uses surface seq refs')
  assert.match(text, /compress\(\{ content: \[\{ startSeq, endSeq, summary \}\] \}\)/, 'the tool call shape is spelled out')
})

test('M4: a nudge is injected at most once per turn (dedup)', () => {
  // 12 messages ≈ 12.4K tokens; limit 15000 → ~83% usage: above the 75%
  // OVER-LIMIT line but below the 95% emergency threshold.
  const env = makeEnv(15000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const agent = fakeAgent(session)

  const first = buildNudge(agent, env, lastNudgeTurn, emergencyNudges)
  assert.ok(first !== null, 'first injection happens')
  assert.equal(first!.emergency, false, 'this is a normal-pressure nudge')
  assert.equal(buildNudge(agent, env, lastNudgeTurn, emergencyNudges), null, 'same turn is deduped')
  assert.deepEqual(lastNudgeTurn.get(session.id), { turn: 1, tier: 1 }, 'the turn AND the tier were recorded (~83% = hard)')
})

test('B-2: a same-turn tier ESCALATION is not swallowed by the dedup gate', () => {
  // 12 messages ≈ 12.4K of a 15K window = ~83%: above maxContextLimitPct (70%),
  // below the 85% emergency line → a HARD nudge. The gate is pre-seeded with a
  // SOFT one on the same turn, which is exactly what a soft nudge earlier in the
  // turn would have left behind. Keying the dedup on the TURN alone (the old
  // behavior) returned null here and the escalation never reached the model.
  const env = makeEnv(15000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  lastNudgeTurn.set(session.id, { turn: 1, tier: 0 })
  const agent = fakeAgent(session)

  const escalated = buildNudge(agent, env, lastNudgeTurn, emergencyNudges)
  assert.ok(escalated !== null, 'the hard nudge lands despite a soft one earlier in the SAME turn')
  assert.equal(escalated!.emergency, false, 'and it is still a normal (hard) nudge, not the emergency tier')
  assert.equal(lastNudgeTurn.get(session.id)?.tier, 1, 'the gate now records hard')

  assert.equal(buildNudge(agent, env, lastNudgeTurn, emergencyNudges), null, 'repeating the SAME tier is still deduped')
})

test('B-2 (2026-11-29): a same-turn repeat is NOT swallowed — the pacing record is the only cadence', () => {
  // The old per-turn throttle dropped every nudge after the first inside one user turn.
  // Live failure: turn 57 ran ~40 steps, the billed prompt went from ~48K to ~107K
  // (20% → 55% of the window), and the model received nothing — the kernel had already
  // advanced its pacing record on injections the throttle dropped, so every later step
  // read Δ≈0 against a number the model had never been shown. Pacing now lives in the
  // kernel's single record; the engine's map only reports the highest tier reached.
  const env = makeEnv(15000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  lastNudgeTurn.set(session.id, { turn: 1, tier: 1 })
  const outcome = buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges)
  assert.ok(outcome !== null, 'a second injection on the same turn is allowed')
  assert.deepEqual(lastNudgeTurn.get(session.id), { turn: 1, tier: 1 }, 'the map still records the highest tier reached')
})

test('M4: no nudge is produced for a comfortable context', () => {
  const env = makeEnv(128000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  assert.equal(buildNudge(fakeAgent(session), env, lastNudgeTurn, new Map()), null)
})

test('M4: emergency nudges are capped per user turn (issue #108)', () => {
  // Extreme pressure (usage >= 98%) forces the overflow/emergency path on
  // EVERY pre-step (the kernel wants to inject every time). Repeated pre-steps
  // in the same turn must NOT re-inject an emergency nudge forever — that was
  // the runaway feedback loop (each durable nudge's own tokens push usage
  // higher). The per-turn budget bounds it to EMERGENCY_NUDGE_MAX_PER_TURN:
  // the first 3 calls inject, the 4th returns null, and every call after
  // stays null.
  const env = makeEnv(1500)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const agent = fakeAgent(session)
  let capHits = 0

  const outcomes: Array<ReturnType<typeof buildNudge>> = []
  for (let i = 0; i < EMERGENCY_NUDGE_MAX_PER_TURN + 3; i++) {
    outcomes.push(buildNudge(agent, env, lastNudgeTurn, emergencyNudges, () => { capHits += 1 }))
  }
  for (let i = 0; i < EMERGENCY_NUDGE_MAX_PER_TURN; i++) {
    assert.ok(outcomes[i] !== null, `call ${i + 1} injects within the per-turn budget`)
    assert.equal(outcomes[i]!.emergency, true, 'every injected nudge here is emergency')
  }
  assert.equal(outcomes[EMERGENCY_NUDGE_MAX_PER_TURN], null, `call ${EMERGENCY_NUDGE_MAX_PER_TURN + 1} returns null once the per-turn budget is spent`)
  for (let i = EMERGENCY_NUDGE_MAX_PER_TURN + 1; i < outcomes.length; i++) {
    assert.equal(outcomes[i], null, `call ${i + 1} stays suppressed`)
  }
  assert.equal(capHits, 3, 'the cap-hit hook fires for every suppressed call (host logs it)')
})

test('M4: the emergency nudge cap resets on a new user turn (issue #108)', () => {
  // The budget is per USER TURN: once the turn advances, the session gets a
  // fresh EMERGENCY_NUDGE_MAX_PER_TURN budget (same semantics as the normal
  // per-turn dedup).
  const env = makeEnv(1500)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const agent = fakeAgent(session)

  for (let i = 0; i < EMERGENCY_NUDGE_MAX_PER_TURN; i++) {
    assert.ok(buildNudge(agent, env, lastNudgeTurn, emergencyNudges) !== null, `turn 1: call ${i + 1} injects`)
  }
  assert.equal(buildNudge(agent, env, lastNudgeTurn, emergencyNudges), null, 'turn 1: call 4 is capped')

  appendTurn(session, 2)
  const fresh = buildNudge(agent, env, lastNudgeTurn, emergencyNudges)
  assert.ok(fresh !== null, 'turn 2: the cap resets and an emergency nudge lands again')
  assert.equal(fresh.emergency, true, 'turn 2: still an emergency nudge')
})

test('M4: a normal nudge does not consume the emergency budget (issue #108)', () => {
  // Mixed pressure within one user turn: a normal-pressure nudge (above the
  // 70% over-limit line, below the 85% emergency line) fires once and then
  // dedups — but it must NOT eat into the emergency budget. When the same
  // turn's pressure then crosses the emergency line, the full
  // EMERGENCY_NUDGE_MAX_PER_TURN emergency injections are still available.
  // 12 longText messages = 12,391 tokens; limit 16000 → 77.4% (normal);
  // +3 user messages = 15,490 → 96.8% (emergency).
  const env = makeEnv(16000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const agent = fakeAgent(session)

  const first = buildNudge(agent, env, lastNudgeTurn, emergencyNudges)
  assert.ok(first !== null, 'a normal-pressure nudge lands at 77%')
  assert.equal(first.emergency, false, 'it is a normal nudge, not emergency')
  assert.equal(buildNudge(agent, env, lastNudgeTurn, emergencyNudges), null, 'the normal nudge dedups within the turn')

  appendUser(session, longText('more', 100))
  appendUser(session, longText('more', 101))
  appendUser(session, longText('more', 102))

  for (let i = 0; i < EMERGENCY_NUDGE_MAX_PER_TURN; i++) {
    const outcome = buildNudge(agent, env, lastNudgeTurn, emergencyNudges)
    assert.ok(outcome !== null, `emergency call ${i + 1} lands — the normal nudge did not consume the budget`)
    assert.equal(outcome.emergency, true, 'now it is an emergency nudge')
  }
  assert.equal(buildNudge(agent, env, lastNudgeTurn, emergencyNudges), null, 'call 4 is capped even after the normal nudge')
})

test('M4: range table is computed from the surface, skipping the protected tail', () => {
  const session = buildTextSession(12)
  const text = rangeTable(session, wholeSurfaceRangeView(session))
  assert.match(text, /Ranges \(/)
  assert.match(text, /Surface: 12 nodes, seqs 1\.\.12/, 'the range table also reports the surface span so edges are locatable')
  // The protected recent tail (last 5 messages) is skipped; older runs appear.
  assert.match(text, /seq \d+\.\.\d+ \u00b7 \d+msg/)
  assert.doesNotMatch(text, /65000/)
})

const NUDGE_TIER_SUMMARY = 'Tiered distillation test summary covering the authentication subsystem, the refresh-token lifecycle, the login flow, the rate-limiting strategy, the bcrypt cost factor, the session revocation rules, the deployment pipeline, the kubernetes canary rollout, and the health-check probe configuration with all critical file paths and decisions preserved verbatim for later recovery. '.repeat(50)

test('M4: buildNudge recommends tier-2 distillation when tier-1 blocks accumulate', async () => {
  // ~19K-char summaries ≈ 4.75K tokens each; the surface after two tier-1
  // compressions is [c1, c2, 11, 12] ≈ 14.5K tokens against an 8K window →
  // over-limit/emergency. Plain-message pending (all protected) < minCompressRange
  // (5000), tier-1 summaries pending ≈ 9.5K ≥ 5000 → the kernel picks tier 2.
  const env = makeEnv(8000)
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  await compress.execute({ content: [{ startSeq: 1, endSeq: 5, summary: NUDGE_TIER_SUMMARY }] } as never, fakeExec(session))
  // seq 10 is inside the protected recent tail: excluded with a warning, but
  // the block still lands (covering 6..9).
  await compress.execute({ content: [{ startSeq: 6, endSeq: 10, summary: NUDGE_TIER_SUMMARY }] } as never, fakeExec(session))

  // The two folds above each recorded a pending fold quote (recordPendingFoldQuote in
  // condense-apply); settle them the way the pre-step does when the next bill lands, so
  // this test exercises the tier-2 election rather than the fold-awaiting-bill silence.
  // The settle gate only accepts a bill AFTER the fold, so the fixture appends one.
  session.append('assistant/message', {
    turn: 1, step: 3, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'post-fold turn' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 14_500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })
  const breakdown = lastRequestBreakdown(session)
  if (breakdown !== undefined) recordFoldOutcome(session, breakdown.seq, breakdown)
  assert.ok(!foldAwaitingBill(session), 'fixture: no fold is awaiting a bill any more')
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const outcome = buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges)
  assert.ok(outcome !== null, 'distillable tier-1 blocks produce a tier-2 nudge')
  const text = outcome!.message.content.map((block) => (block as { text?: string }).text ?? '').join('')
  assert.match(text, /Tier 2:/)
  assert.match(text, /2 tier-1 block\(s\) distillable/)
})

test('M4: buildNudgeText renders the distillable tier-2 line with surface seqs', async () => {
  const env = makeEnv(128000)
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  await compress.execute({ content: [{ startSeq: 1, endSeq: 5, summary: NUDGE_TIER_SUMMARY }] } as never, fakeExec(session))

  const b1 = env.store.stateFor(session).blocks.find((block) => block.blockId === 'b1')
  assert.ok(b1 !== undefined, 'the tier-1 block exists in the live kernel state')
  const decision: NudgeDecision = {
    shouldInject: true,
    reason: 'tier-2 distillation recommended',
    compressibleRanges: [],
    tierTargetBlocks: [b1!],
    contextUsage: 0.9,
    tier: 2,
    breakdown: {
      usage: 0.9,
      growth: 0,
      growthReference: 0,
      effectiveThreshold: 0,
      nudgeGrowthTokens: 50000,
      growthFloor: 20000,
      hasPendingNudge: 0,
      overLimit: 1,
      emergencyOverride: 0,
      pendingT1: 0,
      pendingT2: 4750,
      pendingT3: 0,
    },
  }
  const text = buildNudgeText(decision, false, session, wholeSurfaceRangeView(session))
  assert.match(text, /Tier 2: 1 tier-1 block\(s\) distillable \(4750 tokens\)/)
  const summarySeq = rebuildBlockLedger(session.snapshotEvents())[0]!.summarySeq
  assert.ok(summarySeq !== undefined, 'the checkpoint seq is derivable from the log')
  assert.match(text, new RegExp(`seqs ${summarySeq}`), 'the line carries the surface seq of the block summary node')
  // The kernel's own T2 example names `startId`/`endId` with block ids (`bN`) —
  // a shape DSH cannot act on, and a model that copies it gets its call rejected
  // at the gate. The kernel stopped appending its rule blocks (omitGuidance), so
  // nothing after the trigger line is worth keeping: the whole stretch must be gone.
  assert.ok(!text.includes('startId'), 'the kernel bN example does not reach the model')
  assert.ok(!text.includes('Target tier-1 blocks to distill'), 'the kernel block list does not reach the model')
  assert.match(text, /compress\(\{ content: \[\{ startSeq: \d+, endSeq: \d+, summary \}\] \}\)/, 'the engine line ships ready-made seq parameters')
})

test('M4: resolveTokenCount prefers projectedTokens over surfaceTokens over character heuristic', () => {
  const session = buildTextSession(2)
  const coreMessages = [
    { id: '1', role: 'user' as const, contentType: 'text' as const, text: 'hello' },
    { id: '2', role: 'assistant' as const, contentType: 'text' as const, text: 'world' },
  ]

  // 1. Falls back to character heuristic when no services are available.
  const bareAgent = { session, ctx: new Context() } as unknown as Agent
  const heuristic = defaultCountTokens('hello') + defaultCountTokens('world')
  assert.equal(resolveTokenCount(bareAgent, coreMessages), heuristic)

  // 2. Uses surfaceTokens when tokenMeter is available but sessionProjections is not.
  const withMeter = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'tokenMeter') {
          return {
            measure: () => ({ surfaceTokens: 99999 }),
          }
        }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(withMeter, coreMessages), 99999)

  // 3. Uses projectedTokens when sessionProjections is available (highest priority).
  const withProjections = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({
              values: { contextPressure: { projectedTokens: 123456 } },
            }),
          }
        }
        if (name === 'tokenMeter') {
          return {
            measure: () => ({ surfaceTokens: 99999 }),
          }
        }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(withProjections, coreMessages), 123456)

  // 4. Rejects zero or negative from projectedTokens, falls through to surfaceTokens.
  const withZeroProjected = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({
              values: { contextPressure: { projectedTokens: 0 } },
            }),
          }
        }
        if (name === 'tokenMeter') {
          return {
            measure: () => ({ surfaceTokens: 77777 }),
          }
        }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(withZeroProjected, coreMessages), 77777, 'zero projectedTokens falls through to surfaceTokens')
})

// 2026-12-22: the nudge's primary figure is now the host's own next-request projection
// (the DSH ContextMeter figure), so a provider bill no longer outranks it. The bill is
// still read and printed beside it (M4c); it is just no longer the main number.
test('M4b: the host projection outranks the provider bill and the meter', () => {
  const session = createTestSession('nudge-provider-anchored')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 455, outputTokens: 362, cacheReadTokens: 67179, totalTokens: 67996 },
  }, { surfaceOp: 'append' })
  const agent = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'sessionProjections') return { snapshot: () => ({ values: { contextPressure: { projectedTokens: 30000 } } }) }
        if (name === 'tokenMeter') return { measure: () => ({ surfaceTokens: 99999 }) }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(agent, []), 30000, 'projectedTokens wins over the provider bill')
})

function projectionAgent(session: import('@deepseek-ai/dsh-session').Session, projectedTokens: number, contextWindow: number): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: {
      get(name: string) {
        if (name === 'sessionProjections') {
          return { snapshot: () => ({ values: { contextPressure: { projectedTokens, contextWindow } } }) }
        }
        return undefined
      },
    },
  } as unknown as Agent
}

function billedSession(billTokens: number): import('@deepseek-ai/dsh-session').Session {
  const session = buildTextSession(12)
  session.append('assistant/message', {
    turn: 1,
    step: 13,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'answer' }],
      source: { provider: 'p', model: 'm' },
    }),
    usage: { inputTokens: billTokens, outputTokens: 1, cacheReadTokens: 0, totalTokens: billTokens + 1 },
  }, { surfaceOp: 'append' })
  return session
}

test('M4c: the nudge prints the host projected context with the provider bill beside it', () => {
  const env = makeEnv(16000)
  // bill 13000 = 81% of 16000; host projection 14000 = 88% (the ContextMeter reading).
  const session = billedSession(13000)
  const agent = projectionAgent(session, 14000, 16000)
  const outcome = buildNudge(agent, env, new Map(), new Map())
  assert.ok(outcome !== null, 'a nudge is produced')
  const text = outcome!.message.content.map((block) => (block as { text?: string }).text ?? '').join('')
  assert.match(text, /Context: 14000t \(88% of the 16000t window\)\./, 'main figure is the host projection')
  assert.match(text, /Last provider bill: 13000t \(81% of the 16000t window\)\./, 'provider bill printed beside it')
})

// The forward projection: the billed row describes the request that ALREADY ran, so the
// surface movement since that step has to be added, unconverted (the tokenizer ratio is
// fitted to the whole prompt — system prompt, tool registry and AGENTS.md included — so
// multiplying a one-step delta by it fires the gate early). A shrink since the anchor is
// clamped away: a fold inside the same turn is reported by its own result, not by a
// negative pressure.
test('M4c: once a bill exists the figure IS the bill — the anchor never bends it', async () => {
  const { calibrateRequestPair } = await import('../src/usage.ts')
  const session = createTestSession('nudge-provider-drift')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 1000, cacheReadTokens: 40000 },
  }, { surfaceOp: 'append' })
  // PURE BILL caliber (rule 2, tightened 2026-12-01): the anchor exists for pairing the NEXT
  // bill, never for bending the printed figure. Surface movement of any sign is invisible to
  // the pressure number — a mixed figure was exactly what printed a fold as growth and a
  // total smaller than its own breakdown.
  calibrateRequestPair(session, 41000, 1, 9000)
  const agent = { session, ctx: new Context() } as unknown as Agent
  assert.equal(resolveTokenCount(agent, []), 41000, 'the billed number stands, whatever the surface does')
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'x'.repeat(4000) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  assert.equal(resolveTokenCount(agent, []), 41000, 'more surface content still does not move it')
})
test('M4: nudge contextBreakdown reflects the SURFACE, not the compressed-away history (#85.2K-tool regression)', () => {
  // A session with tool pairs; we compress the FIRST pair via a durable
  // transaction. The kernel computes `contextBreakdown` from the FULL log
  // (allLogMessages), so the raw nudge reports the historical tool total (both
  // pairs — the compressed one included). computeSurfaceBreakdown must report
  // only the LIVE surface tool messages (the surviving pair B), matching what
  // acp_status shows.
  const env: ToolEnvironment = { kernel: testCore() as CompressionCore, store: new AcpStateStore(), modelContextLimit: 128000 }
  const session = createTestSession('breakdown')
  appendTurn(session, 1)
  appendToolCall(session, 'plan a', 'c1')          // seq 2
  appendToolResult(session, longText('resA', 0), 'c1') // seq 3
  appendToolCall(session, 'plan b', 'c2')          // seq 4
  appendToolResult(session, longText('resB', 1), 'c2') // seq 5
  appendUser(session, longText('question', 2))     // seq 6
  // Durably compress exactly pair A (seqs 2..3) into one block.
  runCompactionTransaction(session, {
    start: 2,
    end: 3,
    shadowedSeqs: [2, 3],
    summary: [{ type: 'text', text: 'summary covering pair A with the auth subsystem decisions preserved verbatim' }],
    shadowedTokenCount: 500,
    provider: 'test-provider',
    model: 'test-model',
    kernelBlockId: 'b1',
    effectiveMessageIds: ['2', '3'],
    directMessageIds: ['2', '3'],
  })
  // First access after the durable transaction → stateFor rehydrates the block
  // from the ledger (state.ts rebuildKernelBlocks); the block stays active.
  const state = env.store.stateFor(session)
  assert.ok(state.blocks.some((b) => b.active), 'transaction rebuilt one active block')

  const breakdown = (total: number, change: number) => {
    const events = surfaceEventsOf(session)
    return computeSurfaceBreakdown(
      eventsToCoreMessages(events.filter((event) => isCheckpointNode(event) === false), new Map()),
      events.filter(isCheckpointNode).map(checkpointNodeText),
      total,
      change,
    )
  }
  // Full-log perspective: the compressed-away pair A is still in the log, so a
  // full-log breakdown would count BOTH tool pairs.
  const allToolTokens = allLogMessages(session)
    .filter((m) => m.contentType === 'tool-result')
    .reduce((sum, m) => sum + defaultCountTokens(m.text ?? ''), 0)
  const surfaceBreakdown = breakdown(12345, 100)
  assert.ok(surfaceBreakdown.tool > 0, 'the surviving surface tool pair is counted')
  assert.ok(surfaceBreakdown.tool < allToolTokens, 'surface tool < full-log tool (compressed pair excluded)')
  // summaries come from the checkpoint node the request carries, not from a block list.
  assert.ok(surfaceBreakdown.summaries > 0, 'the surface checkpoint summary is counted')
})

test('M4: summaries counts the carriers ON THE SURFACE, not state.blocks (218K vs 106K, live 2026-11-29)', () => {
  // Measured off a real session log: 252 durable compactions, 215 of whose checkpoint nodes
  // had been folded away by later folds. `summaries` was summed over
  // `state.blocks.filter(b => b.active)` and printed `218K summaries` against a billed prompt
  // of 106K — the breakdown's own sections (253K) exceeded the `total` it was printed next to.
  // Kernel state keeps a block `active` after a later fold folds away that block's OWN
  // carrier; only the log-derived registry notices. So the bucket must read the surface.
  const session = createTestSession('breakdown-carrier')
  appendTurn(session, 1)
  appendToolCall(session, 'task one', 'c1')
  appendToolResult(session, longText('r1', 0), 'c1')
  appendToolCall(session, 'task two', 'c2')
  appendToolResult(session, longText('r2', 1), 'c2')
  appendUser(session, longText('ask', 2))
  const env: ToolEnvironment = { kernel: testCore() as CompressionCore, store: new AcpStateStore(), modelContextLimit: 128000 }
  for (const [start, end, blockId] of [[2, 3, 'b1'], [4, 5, 'b2']] as const) {
    runCompactionTransaction(session, {
      start,
      end,
      shadowedSeqs: [start, end],
      summary: [{ type: 'text', text: 'carrier summary ' + blockId + ': ' + longText('decision', 4) }],
      shadowedTokenCount: 400,
      provider: 'test-provider',
      model: 'test-model',
      kernelBlockId: blockId,
      effectiveMessageIds: [String(start), String(end)],
      directMessageIds: [String(start), String(end)],
    })
  }
  const carriers = () => surfaceEventsOf(session).filter(isCheckpointNode)
  const breakdown = () => {
    const events = surfaceEventsOf(session)
    return computeSurfaceBreakdown(
      eventsToCoreMessages(events.filter((event) => isCheckpointNode(event) === false), new Map()),
      events.filter(isCheckpointNode).map(checkpointNodeText),
      0,
      0,
    )
  }
  assert.equal(carriers().length, 2, 'two checkpoint carriers on the surface')
  const before = breakdown()
  assert.ok(before.summaries > 0, 'both carrier summaries are counted while both are visible')
  const firstCarrier = carriers()[0]!
  const firstText = checkpointNodeText(firstCarrier)
  assert.ok(firstText.length > 0, 'the helper reads the checkpoint node text')

  // A host-backend fold over the first carrier's OWN row: its summary text leaves the request
  // entirely, and no ACP block ledger is written for a foreign fold.
  const compactionId = randomUUID()
  const foreignSummary = [{ type: 'text', text: 'host wrote over that row' }]
  session.append('compaction/start', { compactionId, turn: 1 })
  session.append('compaction/summary', {
    compactionId,
    summary: foreignSummary,
    shadowedRange: { start: firstCarrier.seq, end: firstCarrier.seq },
    shadowedSeqs: [firstCarrier.seq],
    shadowedTokenCount: 120,
    provider: 'p',
    model: 'm',
  })
  session.append('user/message', createUserMessage({ content: foreignSummary, source: compactCheckpointSource(compactionId) }), {
    surfaceOp: { op: 'replace', startSeq: firstCarrier.seq as never, endSeq: firstCarrier.seq as never },
    sourceEventSeqs: [firstCarrier.seq],
  })
  session.append('compaction/end', { compactionId, turn: 1 })

  const after = breakdown()
  assert.ok(
    after.summaries < before.summaries,
    `a folded-away carrier stops being billed (${before.summaries} → ${after.summaries})`,
  )
  const foldedBlock = env.store.stateFor(session).blocks.find((block) => block.blockId === 'b1')
  assert.ok(foldedBlock !== undefined, 'the folded block is still in kernel state')
  assert.equal(
    foldedBlock.active,
    true,
    'and kernel state still calls it active, although its summary text is gone from the request — '
    + 'that is exactly why state cannot be the source of this bucket',
  )
})

test('M4: a tier line never names a block whose carrier node left the surface', async () => {
  // The tier copy used to print `NudgeDecision.tierTargetBlocks` straight out of kernel state.
  // Kernel state keeps a block `active` after a later fold folds away that block's OWN carrier node
  // — the same split that made the summary bucket bill `218K` of vanished text (215 folded-away
  // carriers in one live session) — so a tier line could hand the model a checkpoint seq the
  // request no longer carries, and following it costs a rejected compress call.
  const env = makeEnv(128000)
  const session = buildTextSession(12)
  await toolOf(env, 'compress').execute(
    { content: [{ startSeq: 1, endSeq: 5, summary: NUDGE_TIER_SUMMARY }] } as never,
    fakeExec(session),
  )
  const b1 = env.store.stateFor(session).blocks.find((block) => block.blockId === 'b1')
  assert.ok(b1 !== undefined, 'the fold left a tier-1 block in kernel state')
  const carrierSeq = rebuildBlockLedger(session.snapshotEvents())[0]!.summarySeq!
  assert.ok(
    surfaceEventsOf(session).some((event) => (event as { seq: number }).seq === carrierSeq),
    'the carrier node is on the surface to begin with',
  )

  // A host-backend fold over the carrier's OWN row: the summary text leaves the request and no ACP
  // ledger entry is written for it, so nothing tells the kernel its block is no longer visible.
  const compactionId = randomUUID()
  const foreignSummary = [{ type: 'text', text: 'host wrote over that row' }]
  session.append('compaction/start', { compactionId, turn: 1 })
  session.append('compaction/summary', {
    compactionId,
    summary: foreignSummary,
    shadowedRange: { start: carrierSeq, end: carrierSeq },
    shadowedSeqs: [carrierSeq],
    shadowedTokenCount: 120,
    provider: 'p',
    model: 'm',
  })
  session.append('user/message', createUserMessage({ content: foreignSummary, source: compactCheckpointSource(compactionId) }), {
    surfaceOp: { op: 'replace', startSeq: carrierSeq as never, endSeq: carrierSeq as never },
    sourceEventSeqs: [carrierSeq],
  })
  session.append('compaction/end', { compactionId, turn: 1 })

  const stillActive = env.store.stateFor(session).blocks.find((block) => block.blockId === 'b1')
  assert.equal(stillActive?.active, true, 'kernel state still lists b1 as active, carrier or not')

  const decision: NudgeDecision = {
    shouldInject: true,
    reason: 'tier-2 distillation recommended',
    compressibleRanges: [],
    tierTargetBlocks: [b1!],
    contextUsage: 0.9,
    tier: 2,
    breakdown: {
      usage: 0.9,
      growth: 0,
      growthReference: 0,
      effectiveThreshold: 0,
      nudgeGrowthTokens: 50000,
      growthFloor: 20000,
      hasPendingNudge: 0,
      overLimit: 1,
      emergencyOverride: 0,
      pendingT1: 0,
      pendingT2: 4750,
      pendingT3: 0,
    },
  }
  const text = buildNudgeText(decision, false, session, wholeSurfaceRangeView(session))
  assert.doesNotMatch(text, /Target tier-1 blocks/, 'the kernel bN tier block is swallowed, not left in place')
  assert.doesNotMatch(text, /tier-1 block\(s\) distillable/, 'no tier line for a carrier nobody is billed for')
  assert.ok(!/\bb1\b/.test(text), 'the folded-away block is not named anywhere in the nudge')
  assert.match(text, /efficiency nudge|compress/i, 'the nudge keeps its frame instead of going blank')
})

test('M4: nudge contextBreakdown is wired to the surface (kernel path uses computeSurfaceBreakdown)', () => {
  // computeSurfaceBreakdown is exported and buildNudge re-points the nudge's
  // contextBreakdown to it before rendering; the pure function is verified
  // above. Here we assert the bare bodies (no blocks, no compression) produce a
  // sane total that matches the surface sum — a smoke guard that the override
  // does not corrupt the breakdown shape.
  const session = buildTextSession(6)
  const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session), new Map())
  const bd = computeSurfaceBreakdown(surfaceMessages, [], 9999, 50)
  assert.deepEqual(
    Object.keys(bd).sort(),
    ['change', 'code', 'summaries', 'system', 'text', 'tool', 'total'],
    'breaks down into tool/text/code/system/summaries/total/change',
  )
  assert.equal(bd.total, 9999)
  assert.equal(bd.change, 50)
  // No blocks → summaries is zero; text carries the alternating user/assistant plain text.
  assert.equal(bd.summaries, 0)
  assert.ok(bd.text > 0)
})

test('M4/P0-2: range table rows are ordered by rewrite-point cost ascending (= latest-first), and the render is deterministic', () => {
  // P0-2 (paper-alignment §4): the table must NOT teach the model to fold the OLDEST,
  // most re-read-heavy rows. The renderer sorts by `foldCostTokens` ascending —
  // everything after the rewrite point is what the next request re-prefills, so the
  // cheapest rewrite point IS the latest-first order, and it is the exact number the
  // payback gate and `foldPlanOf` price the same rows with (one vocabulary, no drift).
  // A "sort by seq descending" variant was rejected: it would optimise recency itself
  // instead of the cost the gates actually charge, and `foldPlanOf`'s greedy prefix
  // walk still needs seq order internally — the row ORDER the model reads is the
  // presentation layer only.
  // Tool pairs separated by AGENT-INSTRUCTION walls: a guarded row is never offered
  // and always splits the range, so each tool pair becomes its own row with a
  // DIFFERENT rewrite point (later rows are cheaper — that is the ordering under test).
  // One DISTINCT scope per wall so every row stays the NEWEST copy of its scope —
  // stale rows are now opt-in foldable and would not split; newest copies remain
  // walls on every path, which is the geometry this ordering test needs.
  const session = createTestSession('range-table-order')
  const wall = (digest: string): void => {
    session.append('user/message', {
      turn: 1, step: 1,
      message: { role: 'user', content: [{ type: 'text', text: 'Instructions v' + digest + ': ' + longText('instr' + digest, 77) }], provider: 'test-provider', model: 'test-model' },
      source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [{ action: 'set', scope: './w' + digest + '\u0000AGENTS.md', path: 'AGENTS.md', digest }] },
    } as never, { surfaceOp: 'append' })
  }
  for (let index = 1; index <= 4; index += 1) {
    if (index > 1) wall('w' + index)
    appendUser(session, longText('u' + index, index))
    appendToolCall(session, longText('call' + index, index), 'call-' + index, index)
    appendToolResult(session, longText('res' + index, index + 50), 'call-' + index, index)
  }
  const first = rangeTable(session, wholeSurfaceRangeView(session))
  const second = rangeTable(session, wholeSurfaceRangeView(session))
  assert.equal(first, second, 'the same surface renders the same plan twice — no jitter between nudges')
  // The cost columns are gone (they are priced at call time now, and printed values ran
  // 2.5–18.7× below the real bill), so the ORDER is the only cost information the table
  // carries — which is precisely why it stays. Rows are sorted by rewrite-point cost
  // ascending; on a surface without media surcharge that is the same order as seq
  // descending, and a regression to oldest-first would flip this assertion.
  assert.match(first, /latest rewrite point first/, 'the header states the ordering the rows obey')
  const starts = [...first.matchAll(/seq (\d+)\.\.\d+/g)].map((match) => Number(match[1]))
  assert.ok(starts.length >= 2, 'the fixture yields several rows: ' + first.split('\n').filter((line) => line.includes('seq ')).length)
  for (let index = 1; index < starts.length; index += 1) {
    assert.ok(starts[index]! <= starts[index - 1]!, 'row ' + index + ' is not later than its predecessor: ' + starts.join(', '))
  }
})

test('CL-2e: the "exact Nch" column counts the tool-call ARGUMENTS the provider actually reads', () => {
  // `extractEventText` skips a tool-call's `arguments` on purpose (the kernel prices
  // the call row from its text), but `projectEvent` serializes them into the request
  // text on EVERY turn. Measured on four real sessions (2026-12-10): arguments were
  // 20%-48% of a tool-heavy span's projected characters — and tool spans are the
  // rows a model most wants to fold. Counting text only understated exactly the
  // numbers this column calls MEASURED.
  const session = createTestSession('chars-tool-args')
  session.append('turn/start', { turn: 1 })
  for (let i = 0; i < 12; i++) appendUser(session, longText('padding' + i, 1))
  const bigArgs = 'y'.repeat(20000)
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call-big', name: 'bash', arguments: JSON.stringify({ command: bigArgs }) }],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })

  const text = rangeTable(session, wholeSurfaceRangeView(session))
  const match = /exact ([\d,]+)ch/.exec(text)
  assert.ok(match !== null, 'a priced row must exist')
  const chars = Number(match[1].replace(/,/g, ''))
  assert.ok(
    chars >= 20000,
    'the 20,000-char argument payload must be counted — a text-only count would come out far below it (got ' + chars + ')',
  )
})

test('CL-2d: the range table prices rows by the MEASURED ratio, not the safety floor', () => {
  // The whole point of this change, pinned at the call site. A mutation that puts
  // `pairedInflation` back inside `rangeTable()` must turn THIS red — it did not
  // (993 pass / 0 fail) before this test existed, so the benefit path was
  // unguarded even though `displayInflation` itself was tested.
  //
  // Fixture: the provider billed 0.69x our counter — a Chinese-session ratio. The
  // safety floor lifts it to 1.05; display must print 0.69.
  const session = createTestSession('range-table-display-ratio')
  session.append('turn/start', { turn: 1 })
  for (let i = 0; i < 12; i++) appendUser(session, longText('big' + i, 1))
  appendToolCall(session, longText('call', 2), 'call-big', 1)
  appendToolResult(session, longText('res', 3), 'call-big', 1)

  const localRow = (): number => {
    const text = rangeTable(session, wholeSurfaceRangeView(session))
    const match = /~(\d+)t \(exact [\d,]+ch\)/.exec(text)
    assert.ok(match !== null, 'a priced row must exist: ' + text)
    return Number(match[1])
  }

  const unpaired = localRow()
  assert.equal(unpaired, Math.round(localRow() * 1), 'no pair yet → the local estimate prints as-is')

  recordRequestPair(session, 6900, 10000) // 0.69 — cheaper than we estimate
  const shown = localRow()
  assert.equal(shown, Math.round(unpaired * 0.69), 'the row must be DEFLATED by the measured ratio')
  assert.notEqual(shown, Math.round(unpaired * 1.05), 'and must NOT be lifted by MIN_TOKENIZER_INFLATION')
  assert.ok(shown < unpaired, 'a cheaper provider means a smaller printed figure, not a larger one')
})

test('M4: range table drops rows below MIN_CONDENSE_SPAN_TOKENS (never electable dead rows)', () => {
  // Live observation (a live session): a row `seq 8937..8937 · 25t · payback 488.5`
  // listed a span the condense election can NEVER pick — the capacity gate's first
  // half requires folded >= MIN_CONDENSE_SPAN_TOKENS (src/region.ts, ~1143t), so a
  // below-threshold row is pure line noise that can steer the model at a span the
  // tool will refuse. One large span plus one tiny span: only the large one is shown.
  const session = createTestSession('range-table-dead-row')
  session.append('turn/start', { turn: 1 })
  appendUser(session, longText('big', 1))
  appendToolCall(session, longText('call', 2), 'call-big', 1)
  appendToolResult(session, longText('res', 3), 'call-big', 1)
  const tiny = 'tiny ' + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(2)
  for (let i = 0; i < 6; i++) {
    if (i % 2 === 0) appendUser(session, tiny)
    else session.append('assistant/message', { turn: 1, step: i, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: tiny }], source: { provider: 'test-provider', model: 'test-model' } }) }, { surfaceOp: 'append' })
  }
  const text = rangeTable(session, wholeSurfaceRangeView(session))
  const tokens = [...text.matchAll(/~(\d+)t \(exact [\d,]+ch\) tool/g)].map((match) => Number(match[1]))
  assert.ok(tokens.length >= 1, 'the large span survives the filter')
  for (const value of tokens) {
    assert.ok(value >= MIN_CONDENSE_SPAN_TOKENS, 'no row below the election floor remains: ' + tokens.join(', '))
  }
  assert.doesNotMatch(text, /payback \d\d\d\./, 'no tiny-row absurd payback (e.g. payback 488.5) survives')
})

test('M4: a range table whose every row is below MIN_CONDENSE_SPAN_TOKENS lists no ROW but says why, and points at condense', () => {
  // All-tiny surface: kernel ranges exist but every one is under the election
  // floor, so the table must collapse to '' — the same early return as a
  // zero-range surface — instead of printing a dead-row list.
  const session = createTestSession('range-table-all-tiny')
  session.append('turn/start', { turn: 1 })
  const tiny = 'tiny ' + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(2)
  for (let i = 0; i < 30; i++) {
    if (i % 2 === 0) appendUser(session, tiny)
    else session.append('assistant/message', { turn: 1, step: i, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: tiny }], source: { provider: 'test-provider', model: 'test-model' } }) }, { surfaceOp: 'append' })
  }
  const table = rangeTable(session, wholeSurfaceRangeView(session))
  assert.ok(!/^- seq /m.test(table), 'every row is below the floor, so no row is offered: a row nobody can fold alone is a dead row')
  // 2026-12-10: the silence used to be TOTAL, which let the model conclude there was
  // nothing to do. These spans are reachable — `condense` elects the oldest prefix and
  // `chunkItems` absorbs the small neighbours into that batch — so the table must name
  // them and the tool that can take them, or the only working move goes unmentioned.
  assert.match(table, /below-floor: \d+ span\(s\)/, 'the leftover spans are counted')
  assert.match(table, /`condense` folds the oldest prefix/, 'and the working move is named')
})

test('CL-BF: a small foldable volume no longer silences the change gate (the benefit floor is gone)', () => {
  // History worth keeping. Until 2026-12-14 a `nudge.minFoldableTokens` floor compared
  // the actionable fold volume against a fixed amount (49,152t) and fell silent when the
  // volume was smaller. That volume shrinks with every fold — each fold leaves a barrier —
  // so a long session drove its own volume below the floor and silenced itself exactly
  // when the host's compaction line was nearest (live session 729318dc: 45 blocks folded,
  // 101 barriers, 34K actionable against the 49,152 floor while the host was already
  // compacting). The floor is REMOVED: the change gate alone decides cadence, and the
  // range table prints what a fold can reclaim for the model to judge.
  const env = makeEnv(400000)
  // Small but NON-EMPTY: since the P2 gate (2026-12-15) a surface with no foldable
  // range at all stays silent, so this fixture must clear `minCompressRange` while
  // still reclaiming far less than the old 49,152 floor.
  const session = buildTextSession(12)
  const base = kernelConfigFor(env)
  const state = env.store.stateFor(session)
  // Δ is large (a whole session appeared), so the CHANGE gate agrees to speak.
  state.nudge.lastNudgeShownTokens = 0
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config: { ...base, nudge: { ...base.nudge, changeFloorPct: 0.0125 } },
    tokenCount: 135_000,
  })
  assert.equal(turn.nudge?.shouldInject, true, 'a tiny surface no longer vetoes the change gate')
})

test('CL-BF: the EMERGENCY band speaks by itself — silence near the ceiling is the failure', () => {
  const env = makeEnv(200_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 0
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    // 96% of a 200K window: past the emergency line on its own.
    config: { ...base, nudge: { ...base.nudge } },
    tokenCount: 192_000,
  })
  assert.equal(turn.nudge?.shouldInject, true, 'emergency fires without any change-gate help')
  assert.match(turn.nudge?.reason ?? '', /EMERGENCY/, 'and it still says why')
})

test('CL-BF: the EMERGENCY band still speaks when the surface offers no foldable range', () => {
  // Round-2 audit (2026-12-15): the empty-table gate added with P2 silenced the whole
  // decision when no range cleared minCompressRange — including the EMERGENCY band,
  // whose contract is that silence near the ceiling is itself the failure. A two-message
  // surface has nothing to fold; the band must still fire (tier 1, empty table and all).
  const env = makeEnv(200_000)
  const session = buildTextSession(2)
  const base = kernelConfigFor(env)
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 0
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config: { ...base, nudge: { ...base.nudge } },
    tokenCount: 192_000,
  })
  assert.equal(turn.nudge?.shouldInject, true, 'emergency must speak even with an empty range table')
  assert.equal(turn.nudge?.tier, 1)
  assert.match(turn.nudge?.reason ?? '', /EMERGENCY/, 'and it still says why')
})

test('F1: a SHRINK is a CHANGE the gate fires on — a negative Δ is not silence', () => {
  // The gate reads |Δ| against the prompt length shown at the last nudge. A second
  // compaction backend (or our own fold) dropping 55K off the surface is exactly the news
  // the model needs: the old one-way clamp printed `+0K since last nudge` and stayed quiet
  // while occupancy sat at the host's trigger line (live 2026-11-29, ceiling 196608).
  const env = makeEnv(400000)
  const session = buildTextSession(10)
  const config = { ...kernelConfigFor(env), nudge: { ...kernelConfigFor(env).nudge, changeFloorPct: 0.0125 } }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 190_000
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 135_000,
  })
  assert.equal(turn.nudge?.shouldInject, true, 'a 55K drop is a change worth reporting: ' + (turn.nudge?.reason ?? ''))
  assert.match(turn.nudge?.reason ?? '', /CHANGE: 55000t since the last nudge/, 'the reason names the change and its floor')
  assert.ok(!/\bgrowth\b/.test(turn.nudge?.reason ?? ''), 'the reason speaks change, not growth')
})
test('F2: the nudge that fired on a shrink re-stamps there — the same size is not a change', () => {
  // The debt the clamp existed to patch is gone by construction: the stamp is written only
  // when a nudge is injected, so it sits at the post-fold size. The surface neither owes a
  // climb back to the pre-fold watermark nor re-fires on a size that has not moved.
  const env = makeEnv(400000)
  const session = buildTextSession(10)
  const config = { ...kernelConfigFor(env), nudge: { ...kernelConfigFor(env).nudge, changeFloorPct: 0.0125 } }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 190_000

  const shrunk = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 135_000,
  })
  assert.equal(shrunk.state.nudge.lastNudgeShownTokens, 135_000,
    'the stamp sits at the post-fold size, not above it')

  const still = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: shrunk.state,
    config,
    tokenCount: 135_000,
  })
  assert.equal(still.nudge?.shouldInject, false, 'an unmoved surface is not a change')
  assert.match(still.nudge?.reason ?? '', /^idle: 0t since the last nudge < floor/, 'the idle reason names the two-way gate')
  // Read the floor back out of the reason rather than assuming it: the floor is derived
  // from the window, so a hardcoded number would test a value nobody used.
  const floorMatch = /floor (\d+)/.exec(still.nudge?.reason ?? '')
  assert.ok(floorMatch, 'the reason carries the change floor: ' + (still.nudge?.reason ?? ''))
  const floor = Number(floorMatch[1])
  assert.equal(floor, 5_000, 'the floor is limit × changeFloorPct, floored at minCompressRange')

  const grown = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: still.state,
    config,
    tokenCount: 135_000 + floor + 1,
  })
  assert.equal(grown.nudge?.shouldInject, true,
    'one floor past the FOLDED size fires, no climb back to 190K required: ' + (grown.nudge?.reason ?? ''))
  assert.match(grown.nudge?.reason ?? '', /CHANGE: 5001t/, 'the new step is measured from the folded size')
  assert.doesNotMatch(grown.nudge?.reason ?? '', /190/, 'the pre-fold watermark is gone from the pacing arithmetic')
})
test('F3: the change path fires at ANY occupancy — a percentage is not a need signal', () => {
  // A review-pass ruling, kept: the reminder keys on context movement in both directions.
  // A gate keyed on an occupancy percentage made a session genuinely moving at 38% silent —
  // a MISS caused by a percentage rather than by the absence of work. Movement past the
  // floor nudges at ANY occupancy; a surface that has not moved stays quiet at any
  // occupancy. `minContextLimitPct` was deleted with this ruling, not merely unused.
  const env = makeEnv(100_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = { ...base, nudge: { ...base.nudge, changeFloorPct: 0.02 } }
  const state = env.store.stateFor(session)
  // Seed the record so this is a MOVE and not the first sight of the session (record 0
  // makes the delta the whole length and always fires — pinned in F6).
  state.nudge.lastNudgeShownTokens = 38_000
  const low = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 38_000,
  })
  assert.equal(low.nudge?.shouldInject, false,
    'no movement at 38% stays idle — the floor still refuses a nudge nobody asked for: '
    + (low.nudge?.reason ?? ''))
  const grown = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: low.state,
    config,
    tokenCount: 40_001,
  })
  assert.equal(grown.nudge?.shouldInject, true,
    'the same movement now fires at 40% — occupancy does not gate the change path: '
    + (grown.nudge?.reason ?? ''))
  assert.match(grown.nudge?.reason ?? '', /CHANGE: 2001t/, 'the reason names the movement it keyed on')
  const past = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: grown.state,
    config,
    tokenCount: 60_000,
  })
  assert.equal(past.nudge?.shouldInject, true,
    'a further move past 60% is still actionable on its own movement: ' + (past.nudge?.reason ?? ''))
})
test('F5: the change floor is window-relative — a small window must not stay silent under the host line', () => {
  // The floor is `max(minCompressRange, limit × changeFloorPct)`. On a 96K window the old
  // adaptive-growth clamp made the floor 22500 on EVERY window — a dead zone: a session at
  // 55% taking 17K steps reaches the host's `thresholdRatio 0.8` without ever being told,
  // and `compaction-basic` takes the session. ACP must beat that line. Both directions are
  // pinned deliberately: no missed alarm, no false alarm.
  const growth = 17_280
  const run = (limit: number): NudgeDecision | undefined => {
    const env = makeEnv(limit)
    const session = buildTextSession(10)
    const base = kernelConfigFor(env)
    const config = { ...base, nudge: { ...base.nudge, changeFloorPct: 0.15 } }
    const state = env.store.stateFor(session)
    // 55% start, so the grown step still lands BELOW maxContextLimitPct — the pressure
    // band bypasses the change gate entirely and would not test the floor.
    const start = Math.round(limit * 0.55)
    const seeded = env.kernel.processTurn({
      messages: allLogMessages(session), state, config, tokenCount: start,
    })
    return env.kernel.processTurn({
      messages: allLogMessages(session), state: seeded.state, config, tokenCount: start + growth,
    })?.nudge
  }
  const small = run(96_000)
  assert.equal(small?.shouldInject, true,
    `a 17K step on a 96K window is a need, not an idle session (floor must be 14400, not 22500): ${small?.reason ?? 'no nudge decision'}`)
  assert.match(small?.reason ?? '', /CHANGE: 17280t/, 'the reason still keys on movement alone')
  const large = run(262_000)
  assert.equal(large?.shouldInject, false,
    `the identical step on a 262K window stays quiet — the floor scales with the window: ${large?.reason ?? 'no nudge decision'}`)
})
test('F4: inside the emergency line the nudge fires on EVERY step, movement or no movement', () => {
  // The user ruling this replaces: near the ceiling the next request is about to be
  // rejected, so silence is the failure. The old band needed a pending above a benefit
  // floor; a surface chopped by fold barriers could not produce one and sat silent at 84%
  // of the ceiling (live 2026-11-29). Emergency ignores the movement gate entirely and
  // repeats — an unmoved surface is still a surface about to be rejected.
  const env = makeEnv(100_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = { ...base, nudge: { ...base.nudge, changeFloorPct: 0.02, emergencyThresholdPct: 0.85 } }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 72_000
  const mid = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 72_000,
  })
  assert.equal(mid.nudge?.shouldInject, false,
    'below the emergency line an unmoved surface stays quiet: ' + (mid.nudge?.reason ?? ''))
  const hot = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: mid.state,
    config,
    tokenCount: 90_000,
  })
  assert.equal(hot.nudge?.shouldInject, true,
    'past the emergency line the nudge fires even though the surface barely moved: ' + (hot.nudge?.reason ?? ''))
  assert.match(hot.nudge?.reason ?? '', /EMERGENCY: usage 90%/, 'the reason names the emergency band')
  const again = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: hot.state,
    config,
    tokenCount: 90_100,
  })
  assert.equal(again.nudge?.shouldInject, true,
    'and it repeats on the next step — every step while inside the line: ' + (again.nudge?.reason ?? ''))
  assert.match(again.nudge?.reason ?? '', /EMERGENCY/, 'the repeated step keeps the emergency reason: ' + (again.nudge?.reason ?? ''))
})
/**
 * The pressure number a fold leaves behind. `resolveTokenCount` heads with the newest
 * billed prompt length and projects it forward by the LOCAL surface movement since the
 * step that produced that request. When the movement is a SHRINK (our fold, the host's
 * prune, tier-2 distillation), a one-sided clamp used to discard it, so the kernel kept
 * reading the pre-fold size: the ±Δ pacing gate saw Δ≈0 and stayed silent at 84% of the
 * host trigger line while the UI showed a number that had already dropped (live
 * 2026-11-29). The drift is the difference of two same-caliber local estimates, so it
 * carries in both directions.
 */
test('F6-silent: a fold whose bill has not landed silences the WHOLE nudge, every band', () => {
  // User ruling (2026-12-03, live re-fire at 72%): after a fold the newest VISIBLE bill
  // is the PRE-fold one — the fold's pair-hiding shadows the row that carried the last
  // usage, and the provider has not billed the folded request yet. Every pressure figure
  // available in that window is the pre-fold size the fold already answered, so no band
  // (occupancy, hard, emergency) may fire on it. The pending fold quote IS the marker:
  // recorded at fold time, settled by the first bill after the fold.
  const env = makeEnv(400_000)
  const session = buildTextSession(10)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 300_000

  // The pre-fold bill, still the newest visible one.
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 214_607, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })
  // The fold happened AFTER that bill: a pending quote waits for its bill.
  recordPendingFoldQuote(session, 40_000)
  assert.ok(foldAwaitingBill(session), 'fixture: a fold is awaiting its bill')

  assert.equal(buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges), null,
    'no nudge of any band fires on the stale pre-fold bill')

  // The next request bills the folded surface: the pending quote settles, nudging resumes.
  session.append('assistant/message', {
    turn: 1, step: 2, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'post-fold' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 150_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })
  const breakdown = lastRequestBreakdown(session)!
  recordFoldOutcome(session, breakdown.seq, breakdown)
  assert.ok(!foldAwaitingBill(session), 'the fresh bill settled the pending fold quote')
  const billed = lastRequestUsage(session)!
  calibrateRequestPair(session, billed.tokens, billed.seq, surfaceTokens(session))
  const outcome = buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges)
  assert.ok(outcome !== null, 'once the fresh bill lands, the real fall is reported again')
})

test('F6-drop: the pure-bill gate is self-consistent across a fold — no invented concept needed', () => {
  // User rulings (2026-12-01): the figure comes ONLY from provider bills, and a change
  // past the floor — rise OR fall — is reported, using bills on both sides of the
  // subtraction. Pure-bill caliber makes the fold sequence self-consistent with no
  // extra concept: right after a fold, the newest VISIBLE bill is the pre-fold one,
  // nearly simultaneous with the record set at the last injected nudge, so delta≈0 and
  // the gate stays silent; when the NEXT bill lands, the real fall is reported honestly.
  const env = makeEnv(400_000)
  const session = buildTextSession(10)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const state = env.store.stateFor(session)
  // The record was set at the last injected nudge — billed against the surface the fold
  // is about to shrink.
  state.nudge.lastNudgeShownTokens = 300_000

  // A fresh bill below the record, current (newer than any anchor): a REAL fall.
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 150_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })
  const billed = lastRequestUsage(session)!
  calibrateRequestPair(session, billed.tokens, billed.seq, surfaceTokens(session))

  const outcome = buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges)
  assert.ok(outcome !== null, 'a real 150K fall measured bill-vs-bill is reported, not silenced')
  const text = outcome!.message.content.map((b) => (b as { text?: string }).text ?? '').join('')
  assert.match(text, /-150(\.0)?K since last nudge/, 'the figure is the provider bill, verbatim, signed: ' + text.slice(0, 200))
  assert.equal(env.store.stateFor(session).nudge.lastNudgeShownTokens, 150_000,
    'the record moved with the injection, so the gate resumes from the real level')
})

test('F6-hostcompact: a host /compact leaves a stale bill that billPredatesLatestRewrite silences', () => {
  // compaction-basic rewrites the surface WITHOUT the engine's pending-fold quote,
  // and that WeakMap quote does not survive a restart anyway, so foldAwaitingBill
  // cannot cover a host /compact. The checkpoint node it writes IS durable, so
  // comparing its seq against the newest bill's seq is the restart-safe staleness
  // test — the "100% used while the breakdown reads 0K" class (live session-54e18eaa
  // seq 8680: bill 223335 @ seq 8662, host checkpoint @ 8669, breakdown summed 6831).
  const env = makeEnv(400_000)
  const session = buildTextSession(10)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 300_000

  // A pre-compact bill that would fire on its own (350K/400K = 87.5%, and a 50K move
  // past the 300K record), so the ONLY thing silencing it is the stale-bill gate.
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 350_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })

  // The host /compact lands its checkpoint AFTER that bill but writes NO pending
  // quote — compaction-basic is not the engine, so foldAwaitingBill stays false.
  const compactionId = randomUUID()
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'compacted summary' }],
    source: compactCheckpointSource(compactionId),
  }), { surfaceOp: 'append' })

  assert.ok(!foldAwaitingBill(session), 'fixture: host compact writes no pending fold quote')
  assert.ok(billPredatesLatestRewrite(session), 'the newest bill predates the host checkpoint')
  assert.equal(buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges), null,
    'no band fires on the stale pre-compact bill')

  // A fresh bill after the checkpoint lifts the staleness; the gate is seq-based, so
  // it clears itself with no cleanup.
  session.append('assistant/message', {
    turn: 1, step: 2, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'post-compact' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 60_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })
  assert.ok(!billPredatesLatestRewrite(session), 'the fresh bill postdates the checkpoint')
})

test('F6-hostcompact: a checkpoint the newest bill postdates does NOT silence a real nudge', () => {
  // Negative control: an EARLIER compaction whose checkpoint the newest bill already
  // postdates must not trip the gate, or every post-compaction session would be
  // silenced forever. Same 350K bill as the silencing test, checkpoint moved before it.
  const env = makeEnv(400_000)
  const session = buildTextSession(10)
  const lastNudgeTurn = new Map<string, NudgeGate>()
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 300_000

  const compactionId = randomUUID()
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'earlier summary' }],
    source: compactCheckpointSource(compactionId),
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 350_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })

  assert.ok(!billPredatesLatestRewrite(session), 'the bill postdates the checkpoint — not stale')
  const outcome = buildNudge(fakeAgent(session), env, lastNudgeTurn, emergencyNudges)
  assert.ok(outcome !== null, 'a real high-pressure bill after the checkpoint still nudges')
})

test('M4-drift: a fold leaves the bill verbatim until the next bill takes over', () => {
  const session = createTestSession('drift-signed')
  for (let i = 1; i <= 6; i++) {
    appendUser(session, longText(`consumed research pass ${i}`, i))
  }
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage: { inputTokens: 120000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }, { surfaceOp: 'append' })

  const billed = lastRequestUsage(session)
  assert.ok(billed !== undefined && billed.tokens === 120000, 'the fixture carries a billed row')
  const foldSeqs: number[] = []
  for (let seq = 1; seq < billed.seq; seq++) foldSeqs.push(seq)

  const before = surfaceTokens(session)
  calibrateRequestPair(session, billed.tokens, billed.seq, before)
  const agent = { session, ctx: new Context() } as unknown as Agent
  const surfaceMsgs = () => eventsToCoreMessages(surfaceEventsOf(session), new Map())
  assert.equal(resolveTokenCount(agent, surfaceMsgs()), 120000, 'no movement since the billed step: the billed number stands')

  runCompactionTransaction(session, {
    start: foldSeqs[0]!,
    end: foldSeqs[foldSeqs.length - 1]!,
    shadowedSeqs: foldSeqs,
    summary: [{ type: 'text', text: 'six consumed research passes folded into one line' }],
    shadowedTokenCount: 900,
    provider: 'test-provider',
    model: 'test-model',
    kernelBlockId: 'b-drift',
    effectiveMessageIds: foldSeqs.map(String),
    directMessageIds: foldSeqs.map(String),
  })

  const shrunk = surfaceTokens(session)
  assert.ok(shrunk < before, `the fold must shrink the surface (${before} -> ${shrunk})`)
  // PURE BILL caliber: between the two bills the figure does not move — it stays the bill the
  // provider issued, verbatim. The compress tool's result already told the model what the fold
  // reclaimed; the next bill confirms it in one step. (The old signed-drift figure was exactly
  // the arithmetic that printed a fold as GROWTH in session e5e60ad5, 2026-11-30.)
  assert.equal(resolveTokenCount(agent, surfaceMsgs()), 120000, 'between bills the billed number stands')
})

// ---------------------------------------------------------------------------
// Raw-window caliber: the nudge's occupancy percentage and every band threshold
// read against the PROVIDER's raw window, not the sustainable input budget, so
// the displayed figure and the verdict behind it share one denominator (live
// 2026-12-07: "58% of the 300000t window" printed beside an over-limit verdict
// computed at 74% of the host's 0.78 line — two calibers in one text).
// ---------------------------------------------------------------------------

test('RAW-1: occupancy reads the RAW window under the DEPLOYED preset', () => {
  // The deployed profile is `preset: efficient` => maxContextLimitPct 0.60,
  // emergencyThresholdPct 0.78. Written out explicitly, NOT inherited from the
  // kernel default (0.75): the default is what let an earlier version of this
  // test stay green while the bug it claimed to pin was still live.
  const env = makeEnv(234_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = {
    ...base,
    modelContextRawLimit: 300_000,
    outputReservationTokens: 66_000,
    nudge: {
      ...base.nudge,
      changeFloorPct: 0.08,
      maxContextLimitPct: 0.60,
      emergencyThresholdPct: 0.78,
    },
  }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 199_000
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 173_324,
  })
  const b = turn.nudge?.breakdown
  assert.ok(b, 'the kernel always returns a decision object')
  // The live complaint: 173,324 / 300,000 = 57.8% of the provider window.
  // Against the sustainable 234,000 it read 74.1% — and that is the number that
  // selected the "Context limit reached" copy.
  assert.ok(
    Math.abs(b!.usage - 173_324 / 300_000) < 1e-9,
    `usage must divide by the RAW window (got ${b!.usage})`,
  )
  assert.equal(b!.overLimit, 0, '57.8% of raw is below the 0.60 operating line')
  assert.equal(b!.emergencyOverride, 0, 'well below the 0.78 emergency line')
})

test('RAW-2: the absolute reservation line fires where the pct line cannot', () => {
  // sustainable == raw ON PURPOSE: with the pct fallback at 0.78 a bill of
  // 201,000 is 67% of the window, so ONLY the absolute line
  // (raw - reservation = 300,000 - 100,000 = 200,000) can fire. Delete that
  // branch and this assertion fails — which is the whole point of the test.
  const env = makeEnv(300_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = {
    ...base,
    modelContextRawLimit: 300_000,
    outputReservationTokens: 100_000,
    nudge: {
      ...base.nudge,
      changeFloorPct: 0.08,
      maxContextLimitPct: 0.60,
      emergencyThresholdPct: 0.78,
    },
  }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 199_000
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 201_000,
  })
  const b = turn.nudge?.breakdown
  assert.ok(b)
  assert.ok(Math.abs(b!.usage - 0.67) < 1e-9, '67% of the window: below the 0.78 pct line')
  assert.equal(b!.emergencyOverride, 1, 'the absolute reservation line alone must fire here')
  assert.equal(b!.change, 2_000, 'the change rider is still the record delta (+2.0K)')
})

test('RAW-6: the emergency line stays ahead of the HOST compaction trigger', () => {
  // Live 2026-12-07, the deployed profile shape: host backend readable
  // (compaction-basic, raw 300,000, reserved undisclosed => 0), so the host
  // ceiling is min(raw*0.8, raw-0-65536) = 234,464 — printed "78%" in the
  // nudge. The pct line ALONE (0.78 * 300,000 = 234,000) lands 464 tokens
  // before it: less than the nudge's own injection, so ACP and the host acted
  // at the same pre-step and the model never got its cheap fold. The
  // emergency line must carry a fixed margin BELOW the host line.
  const env = makeEnv(234_464)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = {
    ...base,
    modelContextRawLimit: 300_000,
    outputReservationTokens: 0,
    hostCompactionCeilingTokens: 234_464,
    nudge: {
      ...base.nudge,
      changeFloorPct: 0.08,
      maxContextLimitPct: 0.60,
      emergencyThresholdPct: 0.78,
    },
  }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 199_000
  // 230,000: past the margin-capped host line (234,464 - 4096 = 230,368 is
  // NOT yet crossed at 230,000 — pick 231,000 to cross it) but below the pct
  // line (234,000) and below the host ceiling itself.
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 231_000,
  })
  const b = turn.nudge?.breakdown
  assert.ok(b, 'the kernel always returns a decision object')
  assert.equal(
    b!.emergencyOverride,
    1,
    '231,000 is inside the 4096-token margin below the host line — warn NOW, before the host folds',
  )
})

test('RAW-6b: three lines coexist — the earliest of pct, absolute and host-margin wins', () => {
  // reserved > 0 AND a host ceiling: the absolute line (raw - reserved) sits
  // between the pct line and the host margin — it must win.
  const env = makeEnv(234_464)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = {
    ...base,
    modelContextRawLimit: 300_000,
    outputReservationTokens: 66_000,      // absolute line: 234,000
    hostCompactionCeilingTokens: 260_000, // host line 260,000 → margin 255,904
    nudge: {
      ...base.nudge,
      changeFloorPct: 0.08,
      maxContextLimitPct: 0.60,
      emergencyThresholdPct: 0.78,        // pct line: 234,000
    },
  }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 199_000
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 233_999, // below pct 234,000, above nothing else — must NOT fire
  })
  assert.equal(turn.nudge?.breakdown?.emergencyOverride, 0, '233,999 is below all three lines')
  const turn2 = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: (() => { const s2 = env.store.stateFor(session); s2.nudge.lastNudgeShownTokens = 199_000; return s2 })(),
    config,
    tokenCount: 234_000, // exactly the pct line AND the absolute line — must fire
  })
  assert.equal(turn2.nudge?.breakdown?.emergencyOverride, 1, '234,000 reaches both the pct and the absolute line')
})

test('RAW-7: a pct line still earlier than the host margin keeps its own line', () => {
  // The margin must not DELAY an operator-configured earlier warning: with a
  // small raw window the pct line (0.78 * 100,000 = 78,000) sits far below
  // the host margin (200,000 - 4096), so the emergency must fire at the pct
  // line, not be pushed toward the host.
  const env = makeEnv(80_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = {
    ...base,
    modelContextRawLimit: 100_000,
    outputReservationTokens: 0,
    hostCompactionCeilingTokens: 200_000, // degenerate: above raw — ignored
    nudge: {
      ...base.nudge,
      changeFloorPct: 0.08,
      maxContextLimitPct: 0.60,
      emergencyThresholdPct: 0.78,
    },
  }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 50_000
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 78_000,
  })
  const b = turn.nudge?.breakdown
  assert.ok(b, 'the kernel always returns a decision object')
  assert.equal(b!.emergencyOverride, 1, 'the pct line governs when it is the earlier one')
})

test('RAW-3: without raw fields the legacy sustainable semantics stand in', () => {
  // A host that does not resolve a separate raw window must get exactly the
  // pre-change behavior: modelContextLimit is both denominators, and the
  // emergency band keys on the pct threshold.
  const env = makeEnv(100_000)
  const session = buildTextSession(10)
  const base = kernelConfigFor(env)
  const config = {
    ...base,
    nudge: { ...base.nudge, changeFloorPct: 1.0, emergencyThresholdPct: 0.95 },
  }
  const state = env.store.stateFor(session)
  state.nudge.lastNudgeShownTokens = 95_000
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config,
    tokenCount: 95_001,
  })
  // 95,001/100,000 = 95.001% ≥ 0.95 → pct emergency fires with no reservation.
  assert.equal(turn.nudge?.breakdown.emergencyOverride, 1, 'legacy pct emergency still fires without raw fields')
})

// RAW-8 (rv-algo F1): a degenerate host ceiling or an over-eating reservation is
// BROKEN CONFIG, not an earlier warning — the line must not compete in the min.
test('RAW-8: a degenerate absolute or host line cannot pin the emergency band low', () => {
  const drive = (config: ReturnType<typeof kernelConfigFor>, tokenCount: number) => {
    const env = makeEnv(32_000)
    const session = buildTextSession(10)
    const turn = env.kernel.processTurn({
      messages: allLogMessages(session),
      state: env.store.stateFor(session),
      config,
      tokenCount,
    })
    return turn.nudge?.breakdown?.emergencyOverride ?? 0
  }
  // kernelConfigFor takes the RESOLVED thresholds (preset expansion happens at
  // the engine layer), so pass efficient's values explicitly: floor 0.08,
  // max 0.60, emergency 0.78.
  const base = {
    modelContextLimit: 32_000,
    modelContextRawLimit: 32_000,
    nudgeChangeFloorPct: 0.08,
    nudgeMaxContextLimitPct: 0.6,
    nudgeEmergencyThresholdPct: 0.78,
  }
  // A reservation that eats the whole window makes the absolute line degenerate —
  // it must vanish, not pin the emergency band at ~0.
  const resCfg = kernelConfigFor(base)
  ;(resCfg as { outputReservationTokens?: number }).outputReservationTokens = 32_000
  assert.equal(drive(resCfg, 20_000), 0, 'raw - reserved <= 0 must not fire emergency')
  // A host ceiling STRICTLY below the 10% degeneracy floor is broken config:
  // applyHostCeiling rejects it on the engine side, so it must not compete.
  // (Exactly 10% is NOT degenerate — the engine accepts it and tightens `limit`
  // to it, so the emergency band must follow; see RAW-9.)
  const hostCfg = kernelConfigFor(base)
  ;(hostCfg as { hostCompactionCeilingTokens?: number }).hostCompactionCeilingTokens = 3_000
  assert.equal(drive(hostCfg, 20_000), 0, 'a sub-10% host ceiling must not fire emergency')
  // The pct line still governs the same shape once the degenerate lines vanish.
  assert.equal(drive(hostCfg, 26_000), 1, 'the pct line still fires past 78%')
})

test('RAW-9: the engine/kernel degeneracy tests read the SAME quantity', () => {
  // The engine accepts a ceiling when `ceiling >= max(1024, floor(raw*0.1))`
  // and then TIGHTENS `limit` to it. The kernel used to test the
  // margin-subtracted line instead, so ceilings in the 4096-wide band between
  // the two formed a hole: the engine accepted (limit = ceiling, the session's
  // whole budget) while the nudge said nothing at all, and the host folded with
  // no EMERGENCY. Found in review, 2026-12-08.
  const drive = (config: ReturnType<typeof kernelConfigFor>, tokenCount: number) => {
    const env = makeEnv(32_000)
    const session = buildTextSession(10)
    const turn = env.kernel.processTurn({
      messages: allLogMessages(session),
      state: env.store.stateFor(session),
      config,
      tokenCount,
    })
    return turn.nudge?.breakdown?.emergencyOverride ?? 0
  }
  const base = {
    modelContextLimit: 32_000,
    modelContextRawLimit: 32_000,
    nudgeChangeFloorPct: 0.08,
    nudgeMaxContextLimitPct: 0.6,
    nudgeEmergencyThresholdPct: 0.78,
  }
  // raw = 32_000 → degeneracy floor = 3_200, margin = 4_096.
  // ceiling = 5_000 sits INSIDE the band: the accepted ceiling must still arm
  // the band, clamped to the floor rather than dropped or pushed to 904.
  const cfg = kernelConfigFor(base)
  ;(cfg as { hostCompactionCeilingTokens?: number }).hostCompactionCeilingTokens = 5_000
  assert.equal(drive(cfg, 3_000), 0, 'below the clamped line the band stays quiet')
  assert.equal(drive(cfg, 3_500), 1, 'the clamped line arms at 10% of raw, not at ceiling-margin')
  // Above the band the plain arithmetic holds: ceiling − margin.
  const wide = kernelConfigFor(base)
  ;(wide as { hostCompactionCeilingTokens?: number }).hostCompactionCeilingTokens = 20_000
  assert.equal(drive(wide, 15_000), 0, 'ceiling 20000 − margin 4096 = 15904, so 15000 is quiet')
  assert.equal(drive(wide, 16_000), 1, 'and 16000 arms it')
})

test('CL-N: the plan reports BOTH directions, because condense takes the oldest prefix and the table is latest-first', () => {
  // Live 2026-12-10: one table held `82msg 38253t` and `2msg 3031t`, and the plan said
  // "1 row(s) -> ~3031t less". The 38K row is the one `condense` lands; the 3K row is the
  // cheapest SINGLE step. A lone number made the tool look like it wanted the 3K row.
  const range = (start: number, end: number, tokens: number, foldCost: number, liveAfter = 400_000) => ({
    start, end, count: 1, tokens, chars: tokens * 4, toolPct: 0, tools: [], images: 0, files: 0, spills: 0,
    liveAfterFoldTokens: liveAfter, foldCostTokens: foldCost, netSavingTokens: tokens,
    reinjectTokens: 0, belowFloor: false,
  } as never)
  // Wide/old row: frees a lot but re-reads a lot after its rewrite point (high cost).
  // Narrow/new row: frees little, costs little (best payback).
  const plan = foldPlanOf([range(1, 80, 38_253, 165_000), range(79, 80, 3_031, 9_000)] as never)
  assert.ok(plan !== null)
  assert.equal(plan!.reclaimTokens, 3_031, 'the cheapest single step wins the payback ranking')
  assert.ok(
    plan!.maxReclaimTokens >= 38_253,
    'the max-reclaim direction must reach the wide row, not stop at the cheapest one (got ' + plan!.maxReclaimTokens + ')',
  )
  assert.ok(plan!.maxReclaimTokens > plan!.reclaimTokens, 'the two numbers must actually differ on this shape')
})

test('CL-N: a row nested inside another is marked, so it is not folded twice', () => {
  const wide = { start: 24832, end: 25112 }
  const inner = { start: 25095, end: 25112 }
  const disjoint = { start: 100, end: 200 }
  assert.equal(nestedContainerOf([wide, inner, disjoint], inner), wide, 'the narrow row names its container')
  assert.equal(nestedContainerOf([wide, inner, disjoint], wide), undefined, 'the wide row is nobody\'s child')
  assert.equal(nestedContainerOf([wide, inner, disjoint], disjoint), undefined, 'a disjoint row is untouched')
})

test('CL-BF2: the engine no longer re-gates the nudge on a fold-volume floor', () => {
  // History: 2026-12-10 added an engine-side re-check of `nudge.minFoldableTokens`
  // against `actionableFoldVolume` (the kernel's `maxPending` was a cross-barrier sum
  // that no real session could trip). That re-check had the same disease as the kernel
  // floor it corrected — the volume shrinks with every fold — and was REMOVED on
  // 2026-12-14 together with the floor itself. This pins that the engine gate is gone:
  // the same fixture nudges with no floor knob anywhere.
  //
  // 15000 keeps this OFF the emergency band (12 messages ≈ 83% — over-limit, not emergency);
  // if the engine still vetoed on fold volume, this session would come back null.
  const session = buildTextSession(12)
  const env = makeEnv(15000)
  const nudge = buildNudge(fakeAgent(session), env, new Map(), new Map())
  assert.notEqual(nudge, null, 'the engine no longer vetoes a nudge on fold volume')
})

test('F6: no reference, no delta — the first nudge never claims a full-context jump', () => {
  // 2026-12-14 live audit: with `record === 0` the kernel's `signedChange` IS the whole
  // prompt (the gate has to fire on the first nudge regardless of movement), and the
  // reason printed it as "N since the last nudge" — 161 live nudges read
  // "+222.4K since last nudge" on sessions that merely WERE 222K. The gate still fires;
  // only the copy stops inventing a delta.
  const env = makeEnv(15000)
  const session = buildTextSession(12)
  const state = env.store.stateFor(session)
  assert.equal(state.nudge.lastNudgeShownTokens, 0, 'a fresh session has no pacing record')
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state,
    config: kernelConfigFor(env),
    tokenCount: 12_000,
  })
  assert.equal(turn.nudge?.shouldInject, true, 'the first nudge still fires')
  assert.match(turn.nudge?.reason ?? '', /no nudge shown yet/, 'the reason says there is no record yet')
  assert.doesNotMatch(turn.nudge?.reason ?? '', /since the last nudge/, 'and never prints the whole prompt as a delta')
  assert.equal(turn.nudge?.contextBreakdown?.change, 0, 'the breakdown carries no delta either')

  // The rendered nudge text follows the same rule (its breakdown line prints only for a
  // non-zero change).
  const outcome = buildNudge(fakeAgent(buildTextSession(12)), env, new Map(), new Map())
  assert.ok(outcome !== null, 'the first nudge reaches the model')
  const text = outcome!.message.content.map((block) => (block as { text?: string }).text ?? '').join('')
  assert.doesNotMatch(text, /since last nudge/, 'the nudge body carries no delta line without a record')
})

test('F7: a CJK summary is measured by information, not by UTF-16 units', async () => {
  // 2026-12-14 audit: `summary.length` counts one Chinese character as one latin one, so
  // a 33-character Chinese summary (~100 English characters of information) failed the
  // 50-char floor — and the refusal asked the model to write MORE into a range whose
  // content it had already captured. The floor now measures through the tokenizer and
  // converts back to the char unit the config is written in, so CJK and latin face the
  // same bar while latin behaviour is unchanged.
  const env = makeEnv(128000)
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  const cjkSummary = 'SH-32688 早期时间戳行与时间上下文（已消费）。无未决事项。'
  assert.ok(cjkSummary.length < 50, 'fixture: below the raw 50-char floor')
  await compress.execute({ content: [{ startSeq: 1, endSeq: 5, summary: cjkSummary }] } as never, fakeExec(session))
  assert.equal(env.store.stateFor(session).blocks.length, 1, 'the CJK summary passes the floor')

  // A short LATIN summary still fails — the floor did not move for latin text.
  // The tool reports a refusal as TEXT (not a throw), so assert on the rendered result.
  // A DIFFERENT session id: buildTextSession defaults to 'test-session', and the state
  // store is keyed by session id, so reusing it would hand this session the first one's b1.
  const other = buildTextSession(12, 'other-session')
  const failed = await compress.execute({ content: [{ startSeq: 1, endSeq: 5, summary: 'too short' }] } as never, fakeExec(other))
  assert.match((failed as { text: string }).text, /Summary too short/)
})
