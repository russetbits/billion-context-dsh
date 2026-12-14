/**
 * The soft-protected recent zone must NOT be occupied by ACP's own bulk results.
 *
 * Background — why this file exists. The kernel's recent zone (last
 * `preserveRecentMessages` messages plus the last `preserveRecentTokens` tokens
 * of the tail) is what keeps the working set live. Tools that hand back a
 * genuinely huge payload in one result — a restored block, a search hit list, a
 * file body, command output — are listed in `NEVER_PRESERVE_RECENT_TOOLS` so a
 * such result neither occupies the last-N slots nor is hidden from the
 * compressible-range recommendations; it stays fully visible, it just stops
 * protecting whatever sits behind it.
 *
 * That list carried `decompress` and `search_context`, but this fork's engine
 * merged both into the single tool `recall` (src/tools.ts registers
 * compress / recall / acp_status) and the rename never reached the list. The
 * measured consequence: one `recall({ blockId })` dump — tens of thousands of
 * tokens of original messages — landed in the tail, protected itself, ate the
 * whole 5000-token budget, and hid the rest of the tail from the range table.
 * The model could only reclaim it by waiting for newer turns to push it out, so
 * the session ran hotter and forced an earlier fold: exactly the re-prefill cost
 * the zone is supposed to avoid. `recall` is now in the list; the retired names
 * stay (other hosts still expose them).
 *
 * The fixture is a real DSH session projected through `allLogMessages`, so the
 * tool-name backfill the projection performs is part of what is being tested.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { allLogMessages } from '../src/messages.ts'
import { computeProtectedRefs } from '../src/kernel/recommend.ts'
import { assignRefs, createInitialState, defaultConfig, defaultCountTokens } from '../src/kernel/index.ts'
import { NEVER_PRESERVE_RECENT_TOOLS, isNeverPreserveRecent } from '../src/kernel/protected.ts'
import { appendAssistant, appendTurn, appendUser, createTestSession, longText } from './helpers.ts'

/** A tool call with a controllable tool name — the shape `recall` really has. */
function appendNamedToolCall(
  session: Session,
  name: string,
  callId: string,
  turn: number,
  step: number,
): void {
  session.append(
    'assistant/message',
    {
      turn,
      step,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name, arguments: '{"blockId":"b1"}' }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
    },
    { surfaceOp: 'append' },
  )
}

function appendNamedToolResult(session: Session, callId: string, text: string, turn: number, step: number): void {
  session.append(
    'tool/result',
    {
      turn,
      step,
      message: {
        id: `res-${callId}`,
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }] }],
        source: { kind: 'tool', callId },
      },
    },
    { surfaceOp: 'append' },
  )
}

/** Project a session and hand the kernel the ref map it would have built. */
function refStateOf(session: Session) {
  const messages = allLogMessages(session)
  const state = createInitialState()
  const assigned = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 })
  return { messages, state: { ...state, messageRefs: assigned.map } }
}

/** A session whose tail is: recall call, huge recall result, three short turns. */
function buildRecallTailSession(dumpTokens: number) {
  const session = createTestSession('recall-zone')
  appendTurn(session, 1)
  appendUser(session, longText('early', 1))
  appendAssistant(session, longText('answer', 1), 1, 1)
  appendNamedToolCall(session, 'recall', 'call-recall', 1, 2)
  appendNamedToolResult(session, 'call-recall', longText('dump', 1).repeat(dumpTokens), 1, 3)
  appendAssistant(session, longText('after-1', 2), 1, 4)
  appendAssistant(session, longText('after-2', 3), 1, 5)
  appendUser(session, longText('latest-user', 4))
  return session
}

test('recall is excluded from the recent zone like the tools it replaced', () => {
  const asResult = (toolName: string) => ({
    id: `r-${toolName}`,
    role: 'tool' as const,
    contentType: 'tool-result' as const,
    text: 'payload',
    toolName,
  })
  assert.equal(isNeverPreserveRecent(asResult('recall') as never, undefined, undefined), true)
  assert.equal(isNeverPreserveRecent(asResult('decompress') as never, undefined, undefined), true, 'the retired name still matches')
  assert.equal(isNeverPreserveRecent(asResult('search_context') as never, undefined, undefined), true)
  assert.equal(isNeverPreserveRecent(asResult('read') as never, undefined, undefined), true)
  assert.equal(isNeverPreserveRecent(asResult('bash') as never, undefined, undefined), true)
  assert.equal(isNeverPreserveRecent(asResult('web_search') as never, undefined, undefined), false, 'an ordinary host tool keeps its zone protection')
  assert.equal(isNeverPreserveRecent(asResult('compress') as never, undefined, undefined), false, 'compress is metadata, handled by ALWAYS_PROTECTED_TOOLS')
})

test('the zone matcher is case-insensitive for the fork tool names too', () => {
  assert.equal(
    isNeverPreserveRecent({ id: 'r', role: 'tool', contentType: 'tool-result', text: 'x', toolName: 'Recall' } as never, undefined, undefined),
    true,
  )
})

test('an explicit override replaces the built-in list verbatim', () => {
  const asResult = (toolName: string) => ({ id: 'x', role: 'tool', contentType: 'tool-result', text: 'x', toolName })
  assert.equal(isNeverPreserveRecent(asResult('recall') as never, ['read'], undefined), false, 'recall is not excluded by a list that only names read')
  assert.equal(isNeverPreserveRecent(asResult('read') as never, ['read'], undefined), true)
  assert.equal(isNeverPreserveRecent(asResult('recall') as never, [], undefined), false, '[] excludes nothing')
  assert.equal(isNeverPreserveRecent(asResult('recall') as never, ['recall*'], undefined), true, 'the glob-suffix form matches')
})

test('preserveRecentTools subtracts one entry without restating the list', () => {
  const asResult = (toolName: string) => ({ id: 'x', role: 'tool', contentType: 'tool-result', text: 'x', toolName })
  assert.equal(isNeverPreserveRecent(asResult('read') as never, undefined, ['read']), false, 'read is put back under protection')
  assert.equal(isNeverPreserveRecent(asResult('recall') as never, undefined, ['read']), true, 'the rest of the built-in list survives')
})

test('a huge recall dump neither occupies the zone nor hides the tail', () => {
  const { messages, state } = refStateOf(buildRecallTailSession(30))
  const dump = messages.find((m) => m.toolName === 'recall' && m.contentType === 'tool-result')
  assert.ok(dump, 'the projection backfills toolName onto the result (rule 10)')
  const config = defaultConfig(128_000)
  assert.ok(
    defaultCountTokens(dump!.text) > config.preserveRecentTokens,
    'the fixture really exceeds the token budget',
  )

  const protectedRefs = computeProtectedRefs(messages, state, config, defaultCountTokens)
  const dumpRef = state.messageRefs.byRaw[dump!.id]
  assert.ok(dumpRef, 'the dump carries a ref at all')
  assert.ok(!protectedRefs.has(dumpRef!), 'the dump is not protected — the model can fold it right away')

  // The three turns written after the dump must still hold the last-N slots;
  // before the fix the dump consumed them and they never appeared as foldable.
  const tail = messages.filter((m) => m.role !== 'tool').slice(-3)
  for (const message of tail) {
    const ref = state.messageRefs.byRaw[message.id]
    assert.ok(ref && protectedRefs.has(ref), `the live turn after the dump stays protected: ${message.id}`)
  }
})
