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
import { lastRequestInput } from '../src/usage.ts'
import { createTestSession, longText, testCore } from './helpers.ts'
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

test('CL-ST2: the nudge verdict is MUTED when the actionable volume is under the floor', async () => {
  // 2026-12-10: the status line printed the kernel's verdict, which decides with
  // `maxPending` (a cross-barrier pending sum), while the injection is gated in
  // `buildNudge` on `actionableFoldVolume`. A live session read
  // `Nudge: ACTIVE — CHANGE: 117926t` against a 30,370t actionable volume and a 49,152t
  // floor: the model was told a nudge was coming and none ever arrived. The line must
  // speak the same quantity the gate does.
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
  const env: ToolEnvironment = { ...makeEnv(10_000), nudgeMinFoldableTokens: 3000 }
  const out = await handleStatus(env, {}, execStub(session))
  const nudgeLine = out.text.match(/Nudge:[^\n]*/)?.[0] ?? 'NO NUDGE LINE'
  assert.match(out.text, /Nudge: muted —/, nudgeLine)
  assert.match(out.text, /under the 3000t floor/, 'and the reason names the floor it could not repay')
})
