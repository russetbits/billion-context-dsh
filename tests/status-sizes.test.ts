/**
 * acp_status must show the model what a fold costs it in the ONLY units that
 * matter on this machine: the LIVE request input (what a fold leaves behind to
 * re-prefill), the PEAK it has already paid, and the ROOM to the window.
 *
 * Paper vocabulary (arXiv 2611.05306 §2.4): total length vs peak length, and a
 * named compaction threshold. Rule 9 used to keep window semantics human-side;
 * measured fold pricing (one durable replace ≈ one near-full re-prefill) moved
 * them to the model, and all three cross-reviews asked for this row.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { lastRequestInput, recordPendingFoldQuote } from '../src/usage.ts'
import { buildNudge, type NudgeGate } from '../src/nudge.ts'
import { runCompactionTransaction } from '../src/region.ts'
import { buildTextSession, createTestSession, longText, testCore } from './helpers.ts'
import { handleStatus } from '../src/status.ts'

function makeEnv(limit = 128000): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
    compressCallIdsToHide: new Set(),
  }
}

function execStub(session: Session): never {
  return {
    callId: 'call_1_status',
    name: 'acp_status',
    arguments: {},
    signal: new AbortController().signal,
    agent: { id: session.id, session, options: { provider: 'p', model: 'm' }, ctx: {} } as never,
  }
}

type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

/** One request with provider usage attached (the real event shape). */
function request(session: Session, turn: number, text: string, usage: Usage): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }),
    usage,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
}

test('lastRequestInput reads the newest request, not a cumulative sum', () => {
  const session = createTestSession('sizes-last')
  request(session, 1, longText('u1', 1), { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 60000, cacheWriteTokens: 0 })
  request(session, 2, longText('u2', 2), { inputTokens: 3000, outputTokens: 120, cacheReadTokens: 1000, cacheWriteTokens: 0 })
  assert.equal(lastRequestInput(session), 4000, 'the newest request input, not 62000 nor 66000')
})

test('acp_status shows live, peak, window and room in one row', async () => {
  const session = createTestSession('sizes-status')
  request(session, 1, longText('u1', 1), { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 60000, cacheWriteTokens: 0 })
  request(session, 2, longText('u2', 2), { inputTokens: 3000, outputTokens: 120, cacheReadTokens: 1000, cacheWriteTokens: 0 })
  const definition = makeTools(makeEnv()).find((candidate) => candidate.name === 'acp_status')
  assert.ok(definition, 'acp_status registered')
  const result = await definition.execute({}, execStub(session))
  const text = (result as { text: string }).text
  // The row must name all four numbers. The occupancy percent is part of the copy since
  // the live session where the same session read 59% in the host UI and near-full in our
  // panel — one denominator per number, each labeled, so the regex allows the annotation.
  assert.match(text, /Request input sizes: live 4000 \| peak 62000 \| window 128000 \(\d+% used\) \| room 124000/, 'the row names all four numbers')
  assert.match(text, /live\/peak are the billed request header/, 'the row says live/peak are billed, not an estimate')
})

// The mislabelled row this pins: `host takes the session at 196608 (93% of raw)` divided
// by 196608 while naming raw as the divisor, so the operator read an occupancy no
// measurement produced. Every percentage in this row divides by the RAW window.
test('the window row prints ONE denominator: raw window for every percentage', async () => {
  const session = createTestSession('sizes-single-caliber')
  request(session, 1, longText('u1', 1), { inputTokens: 118563, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const definition = makeTools({
    ...makeEnv(196608),
    windowFor: async () => ({
      limit: 196608, rawLimit: 262144, source: 'auto', provider: 'p', model: 'm',
      hostCeilingByRatio: 0.8, hostPressureSource: 'provider', hostThresholdRatio: 0.8, hostHeadroom: 65536, outputReserved: 0,
    }),
  } as ToolEnvironment).find((candidate) => candidate.name === 'acp_status')
  assert.ok(definition, 'acp_status registered')
  const text = (await definition!.execute({}, execStub(session)) as { text: string }).text
  assert.match(text, /window 262144 \(45% used\)/, 'occupancy divides by the raw window')
  assert.match(text, /host takes the session at 196608 \(75% of the window\)/, 'the host line is placed on the SAME denominator')
  assert.match(text, /room 78045 to that line \(30% of the window\)/, 'room is stated against the line and as a share of the window')
  assert.doesNotMatch(text, /of raw/, 'no second denominator hiding behind the "of raw" label')
})

test('the row degrades quietly when the session has no billed request yet', async () => {
  const session = createTestSession('sizes-empty')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const definition = makeTools(makeEnv()).find((candidate) => candidate.name === 'acp_status')
  const result = await definition.execute({}, execStub(session))
  assert.doesNotMatch((result as { text: string }).text, /Request input sizes/, 'no invented numbers')
})

test('CL-ST: acp_status names the spans below the per-range floor and points at condense', async () => {
  // 2026-12-10: the operator's requirement is that NO span may be invisible. The nudge
  // table can only offer rows that clear the note-carrying minimum, and this command used
  // to say nothing about what was left over — so a fragmented surface read as "nothing to
  // do" while `condense` could still fold the oldest prefix and absorb the small spans into
  // it. The leftover is now counted and the working move is named.
  const session = createTestSession('status-below-floor')
  session.append('turn/start', { turn: 1 })
  const tiny = 'tiny ' + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(2)
  for (let i = 0; i < 30; i++) {
    if (i % 2 === 0) {
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: tiny }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    } else {
      session.append('assistant/message', {
        turn: 1,
        step: i,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: tiny }], source: { provider: 'p', model: 'm' } }),
      }, { surfaceOp: 'append' })
    }
  }
  const out = await handleStatus(makeEnv(), {}, execStub(session))
  assert.match(out.text, /Below the per-range floor: \d+ span\(s\)/, 'the leftover spans are counted')
  assert.match(out.text, /`condense` folds the oldest prefix/, 'and the only working move is named')
})

test('CL-ST2: the status verdict and the injection can no longer disagree', async () => {
  // 2026-12-10: the status line printed the kernel's verdict while the injection was
  // gated on a different quantity — a live session read `Nudge: ACTIVE — CHANGE: 117926t`
  // against a 30,370t actionable volume and a 49,152t floor, and no nudge ever arrived.
  // 2026-12-14 removed the engine-side floor entirely, so the panel now prints exactly the
  // kernel verdict; this pins that no "muted" middle state can come back.
  const session = createTestSession('status-nudge-muted')
  session.append('turn/start', { turn: 1 })
  const body = 'body ' + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(40)
  for (let i = 0; i < 24; i++) {
    if (i % 2 === 0) {
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: body }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    } else {
      session.append('assistant/message', {
        turn: 1,
        step: i,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: body }], source: { provider: 'p', model: 'm' } }),
      }, { surfaceOp: 'append' })
    }
  }
  const out = await handleStatus(makeEnv(10_000), {}, execStub(session))
  const nudgeLine = out.text.match(/Nudge:[^\n]*/)?.[0] ?? 'NO NUDGE LINE'
  assert.doesNotMatch(out.text, /Nudge: muted/, nudgeLine)
  // The idle branch prints `Nudge: idle: …` with NO verdict dash (round-2 audit), so
  // this must not require one: the old `/Nudge: (ACTIVE|idle) —/` could never match
  // an idle session, and the fixture happened to be ACTIVE (round-3 audit 2026-12-15).
  assert.match(out.text, /Nudge: (ACTIVE|idle:)/, nudgeLine)
})

test('CL-ST3: an engine-side hold is disclosed, never printed as a bare ACTIVE', async () => {
  // A fold whose post-fold bill has not arrived yet: buildNudge returns null, and the
  // panel must name the hold instead of promising an injection that cannot come
  // (round-3 audit 2026-12-15 — this text had no test at all).
  const session = createTestSession('status-hold-fold')
  session.append('turn/start', { turn: 1 })
  const body = 'body ' + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(40)
  for (let i = 0; i < 24; i++) {
    if (i % 2 === 0) {
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: body }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    } else {
      session.append('assistant/message', {
        turn: 1,
        step: i,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: body }], source: { provider: 'p', model: 'm' } }),
      }, { surfaceOp: 'append' })
    }
  }
  recordPendingFoldQuote(session, 5000)
  const out = await handleStatus(makeEnv(10_000), {}, execStub(session))
  assert.match(out.text, /Nudge: ACTIVE \(engine will skip: waiting for the post-fold bill\)/)
})

test('CL-ST4: a spent per-turn emergency budget is disclosed too', async () => {
  // Real path (round-4 audit 2026-12-15): drive buildNudge into its per-turn cap
  // instead of stamping the WeakMap through a test hook. The old version stayed
  // GREEN when the production write (`emergencyCapTurn.set` in nudge.ts) was
  // deleted — it only proved the mark/read/render loop agreed with itself.
  const session = buildTextSession(12)
  const env = makeEnv(13_000) // 12 text messages ≈ 12.4K of 13K ≈ 95% — the emergency band
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: new Context(),
  } as unknown as Agent
  const emergencyNudges = new Map<string, { turn: number; count: number }>()
  const outcomes = [1, 2, 3, 4].map(() => buildNudge(agent, env, new Map<string, NudgeGate>(), emergencyNudges))
  assert.ok(outcomes[0] !== null && outcomes[1] !== null && outcomes[2] !== null, 'the first three injections fire')
  assert.equal(outcomes[3], null, 'the fourth hits EMERGENCY_NUDGE_MAX_PER_TURN')
  const out = await handleStatus(env, {}, execStub(session))
  assert.match(out.text, /Nudge: ACTIVE \(engine will skip: the per-turn emergency budget is spent\)/)
})

test('CL-ST5: a bill older than the latest rewrite is disclosed', async () => {
  // Round-4 audit 2026-12-15: the third hold branch (billPredatesLatestRewrite) had no
  // test at all. A HOST /compact rewrites the surface without writing the in-memory
  // pending quote, so the panel must not promise an injection the engine will skip.
  const session = createTestSession('status-hold-rewrite')
  session.append('turn/start', { turn: 1 })
  const body = 'body ' + 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(40)
  for (let i = 0; i < 12; i++) {
    if (i % 2 === 0) {
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: body }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    } else {
      session.append('assistant/message', {
        turn: 1,
        step: i,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: body }], source: { provider: 'p', model: 'm' } }),
        usage: { inputTokens: 5000, outputTokens: 100 },
      }, { surfaceOp: 'append' })
    }
  }
  // A durable rewrite lands a checkpoint node with a seq PAST the billed row.
  runCompactionTransaction(session, {
    start: 1,
    end: 4,
    shadowedSeqs: [1, 2, 3, 4],
    summary: [{ type: 'text', text: 'Folded prefix summary.' }],
    shadowedTokenCount: 100,
    provider: 'p',
    model: 'm',
    tier: 1,
  })
  const out = await handleStatus(makeEnv(10_000), {}, execStub(session))
  assert.match(out.text, /Nudge: ACTIVE \(engine will skip: the newest bill predates the latest rewrite\)/)
})
