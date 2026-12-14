/**
 * B2 / round-4 audit copy: the three refusal texts the kernel gained for
 * "your range has nothing foldable in it" were untested (grep: zero hits in
 * tests/). This file pins them one test per sentence.
 *
 * Reachability notes (measured, not assumed — see the assertions):
 *  - The protected-zone sentence pair is reachable through
 *    `applyCompression` with an explicit protected set, but NOT through the
 *    `compress` tool: `resolveSurfaceRange` (src/region.ts) balances the
 *    surface edges onto the tool pair BEFORE the kernel sees them, so the
 *    kernel's own pairing adjuster never widens a tool-path range.
 *  - The "only the compress tool's own call/result" sentence is UNREACHABLE
 *    from ordinary tool messages: `applySingleRange` hands
 *    `validateCompressionRange` the ALREADY-FILTERED id list
 *    (`filteredIds`, src/kernel/compress.ts:1281) while `alwaysProtectedCount`
 *    is counted BEFORE the protected-tool filter, so for a range of compress
 *    rows `alwaysProtectedCount > 0` but `directMessageIds.length === 0` and
 *    the generic sentence wins. Test 2 pins the observed behaviour and says so;
 *    see the task report for the full evidence.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { allLogMessages } from '../src/messages.ts'
import { kernelConfigFor } from '../src/config.ts'
import {
  appendAssistant,
  appendToolCall,
  appendToolResult,
  appendTurn,
  appendUser,
  buildTextSession,
  createTestSession,
  longText,
  testCore,
} from './helpers.ts'

/** One long block of prose, counted at chars/4 by the kernel's fallback
 *  tokenizer — 60 repetitions stay above the default 1250-token
 *  `minCompressRange` gate, so the size check never masks the refusal under
 *  test. */
const BIG =
  'Filler payload describing the authentication subsystem in exhaustive detail with file paths and decisions. '.repeat(60)

const SUMMARY =
  'Compressed authentication summary with the login flow, token lifecycle and rate limiting details preserved for later recovery, including exact file paths and thresholds. '.repeat(20)

function makeEnv(limit = 128000): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
    // The fixtures here are sized for the refusal path, not the working-set
    // guard (tests/fold-floor.test.ts owns that one).
    foldFloorPct: 0,
    compressCallIdsToHide: new Set(),
  }
}

function fakeExec(session: Session): ToolRunContext {
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
  } as unknown as Agent
  return {
    callId: 'call-acp',
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

function toolOf(env: ToolEnvironment, name: string) {
  const tool = makeTools(env).find((definition) => definition.name === name)
  assert.ok(tool, `tool ${name} registered`)
  return tool
}

test('B2: a range that brushes only a tool result names the pairing expansion and the startSeq wording', () => {
  const env = makeEnv()
  const session = buildTextSession(6)
  // A complete tool pair OUTSIDE the requested range: the request names only
  // the result, and the kernel's pairing adjuster pulls its call in.
  appendToolCall(session, BIG, 'call-pair', 1, 2, 'grep')
  appendToolResult(session, BIG, 'call-pair', 1, 2)

  const messages = allLogMessages(session)
  const config = kernelConfigFor({ modelContextLimit: 128000 })
  const turn = env.kernel.processTurn({
    messages,
    state: env.store.stateFor(session),
    config,
    tokenCount: 300000,
  })
  const byRaw = turn.state.messageRefs.byRaw
  const callId = messages.find(
    (message) => message.contentType === 'tool-call' && message.toolCallId === 'call-pair',
  )!.id
  const resultId = messages.find(
    (message) => message.contentType === 'tool-result' && message.toolCallId === 'call-pair',
  )!.id
  const callRef = byRaw[callId]
  const resultRef = byRaw[resultId]
  assert.ok(callRef && resultRef, 'both halves of the pair carry a kernel ref')

  // Only the RESULT is requested; both rows sit in the soft-protected zone.
  const applied = env.kernel.applyCompression({
    ranges: [{ startRef: resultRef, endRef: resultRef, summary: SUMMARY }],
    messages,
    state: turn.state,
    config,
    protectedMessageIds: new Set([resultRef, callRef]),
  } as never)

  assert.equal(applied.result.blocksCreated, 0)
  const error = applied.result.errors.join('; ')
  assert.match(error, /Range is entirely within the protected zone/)
  // The pairing disclosure (only when the adjuster widened the request).
  assert.match(
    error,
    /were pulled in by the tool-pairing adjuster, not requested by you/,
  )
  // B4 wording: the fix names the seq parameters the model actually types.
  assert.match(error, /Adjust startSeq\/endSeq to older messages\./)
})

test('B2: a range holding only the compress tool own call/result names that cause', async () => {
  const env = makeEnv()
  // The compress pair sits at the head so it is neither in the protected zone
  // nor covered by a block.
  const session = createTestSession('b2-own-pair')
  appendTurn(session, 1)
  appendToolCall(session, BIG, 'call-acp', 1, 1, 'compress')
  appendToolResult(session, BIG, 'call-acp', 1, 1)
  for (let index = 0; index < 12; index += 1) {
    if (index % 2 === 0) appendUser(session, longText('msg', index))
    else appendAssistant(session, longText('reply', index), 1, index)
  }

  const compress = toolOf(env, 'compress')
  const result = await compress.execute(
    { content: [{ startSeq: 1, endSeq: 2, summary: SUMMARY }] } as never,
    fakeExec(session),
  )
  const text = (result as { text: string }).text
  assert.match(text, /compress failed:/)
  // The dedicated sentence names the cause instead of blaming checkpoint/block
  // coverage. It used to be unreachable: `validateCompressionRange` received the
  // POST-filter id list while `alwaysProtectedCount` came from the pre-filter
  // one, so the two could never be equal. The call now passes the before-filter
  // length as well (round-5, found by the test that could not reach it).
  assert.match(text, /Range contains only the compress tool's own call\/result \(2 message\(s\)\)/)
  assert.match(text, /never compressible by design/)
  assert.match(text, /Pick a range of ordinary conversation instead/)
  assert.doesNotMatch(text, /every seq in it is a checkpoint\/block node/)
})

test('B2: a range over rows consumed by a distilled block reports the generic refusal', () => {
  const env = makeEnv()
  const session = buildTextSession(12)
  const messages = allLogMessages(session)
  const config = kernelConfigFor({ modelContextLimit: 128000 })
  let state = env.store.stateFor(session)

  /** Process the turn, then apply one range against the fresh ref map. */
  const fold = (range: { startRef: string; endRef: string }) => {
    const turn = env.kernel.processTurn({
      messages,
      state,
      config,
      tokenCount: 300000,
    })
    state = turn.state
    const byRaw = state.messageRefs.byRaw
    const refOf = (ref: string) => (/^\d+$/.test(ref) ? byRaw[ref]! : ref)
    const applied = env.kernel.applyCompression({
      ranges: [{ startRef: refOf(range.startRef), endRef: refOf(range.endRef), summary: SUMMARY }],
      messages,
      state,
      config,
    } as never)
    state = applied.state
    return applied.result
  }

  // Tier 1 over rows 1..5, then tier 2 over that block plus 6..8: the tier-1
  // block is consumed, and rows 2..3 are now coverage-only — their ids are not
  // a foldable span and no block node is named, so nothing can be carved.
  const first = fold({ startRef: '1', endRef: '5' })
  assert.equal(first.blocksCreated, 1, 'the first fold lands a tier-1 block')
  const second = fold({ startRef: 'b1', endRef: '8' })
  assert.equal(second.blocksCreated, 1, 'the second fold distils the block into tier 2')
  assert.equal(second.errors.length, 0)

  const third = fold({ startRef: '2', endRef: '3' })
  assert.equal(third.blocksCreated, 0)
  const error = third.errors.join('; ')
  assert.match(error, /Range contains no compressible messages/)
  assert.match(error, /every seq in it is a checkpoint\/block node/)
  assert.match(error, /already covered by an active block/)
  assert.match(error, /Consult acp_status for the current foldable ranges/)
})
