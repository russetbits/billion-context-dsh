import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { hideCompressToolPair } from '../src/region.ts'
import { appendTurn, appendToolCall, appendToolResult, appendUser, createTestSession, longText } from './helpers.ts'

// A call id is not an identity. PTC / code mode (hard-won rule 21) reaches the ACP
// tools through `await tools.compress({…})` inside ONE `run_code` call, and the
// host's executor hands the tool the invocation it was given — which can be the
// OUTER run_code call id. `hideCompressToolPair` replaces both rows of the pair it
// matches; matching on the id alone would therefore delete the row carrying the
// model's entire program, including unrelated code, with no way back except recall.

function appendCallNode(session: Session, callId: string, toolName: string, code: string): void {
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'text', text: 'dispatching through the code-mode bus' },
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify({ code, description: 'code-mode dispatch' }),
        },
      ],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
}

function visibleSeqs(session: Session): number[] {
  return [...session.surface.nodes]
}

test('PTC-HIDE-1: a run_code row that embeds tools.compress must never be hidden', () => {
  const session = createTestSession('ptc-pair')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  appendCallNode(session, 'call-rc', 'run_code', 'const a = await tools.bash({ command: "ls" });\nreturn await tools.compress({ content: [{ startSeq: 2, endSeq: 4, summary: "the whole earlier exchange" }] })')
  const callSeq = session.surface.nodes[session.surface.nodes.length - 1]!
  appendToolResult(session, 'Compressed 3 messages — reclaimed ~1200 tokens', 'call-rc')
  const resultSeq = session.surface.nodes[session.surface.nodes.length - 1]!

  const hidden = hideCompressToolPair(session, 'call-rc', resultSeq)
  assert.equal(hidden, false, 'a call row naming run_code is not our compress pair')
  assert.ok(visibleSeqs(session).includes(callSeq), 'the run_code row stays on the surface')
  assert.ok(visibleSeqs(session).includes(resultSeq), 'its tool result stays on the surface')
  assert.ok(
    session.snapshotEvents().some((event) => JSON.stringify(event.data ?? {}).includes('tools.compress')),
    'the model program that called compress survives verbatim',
  )
})

test('PTC-HIDE-2: an empty-name call row still hides (the shape the projection writes when the host omits a name)', () => {
  const session = createTestSession('empty-name-pair')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  appendCallNode(session, 'call-x', '', 'await tools.compress({ content: [] })')
  const callSeq = session.surface.nodes[session.surface.nodes.length - 1]!
  appendToolResult(session, 'Compressed 3 messages', 'call-x')
  const resultSeq = session.surface.nodes[session.surface.nodes.length - 1]!

  const hidden = hideCompressToolPair(session, 'call-x', resultSeq)
  assert.equal(hidden, true, 'a name-less native call row is hidden as before')
  assert.ok(!visibleSeqs(session).includes(callSeq), 'the call node left the surface')
  assert.ok(!visibleSeqs(session).includes(resultSeq), 'the result node left the surface')
})

test('PTC-HIDE-4: a row naming some other tool is never ours, even when its id matches', () => {
  const session = createTestSession('other-tool-pair')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  appendCallNode(session, 'call-b', 'bash', 'await tools.compress({ content: [] })')
  const callSeq = session.surface.nodes[session.surface.nodes.length - 1]!
  appendToolResult(session, 'ls output', 'call-b')
  const resultSeq = session.surface.nodes[session.surface.nodes.length - 1]!

  const hidden = hideCompressToolPair(session, 'call-b', resultSeq)
  assert.equal(hidden, false, 'the guard is about the tool named by the row, not one hard-coded name')
  assert.ok(visibleSeqs(session).includes(callSeq), 'the foreign call row stays on the surface')
  assert.ok(visibleSeqs(session).includes(resultSeq), 'its result stays on the surface')
})

test('PTC-HIDE-3: a row naming compress keeps hiding — the control that keeps the fix honest', () => {
  const session = createTestSession('native-pair')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  appendToolCall(session, 'compressing history', 'call-c', 1, 1, 'compress')
  const callSeq = session.surface.nodes[session.surface.nodes.length - 1]!
  appendToolResult(session, 'Compressed 3 messages', 'call-c')
  const resultSeq = session.surface.nodes[session.surface.nodes.length - 1]!

  const hidden = hideCompressToolPair(session, 'call-c', resultSeq)
  assert.equal(hidden, true, 'the native compress pair is hidden')
  assert.ok(!visibleSeqs(session).includes(callSeq), 'the call node left the surface')
  assert.ok(!visibleSeqs(session).includes(resultSeq), 'the result node left the surface')
})

// The two-state dialect (an earlier pass): a `run_code` row may be hidden when its program
// is nothing but the compress call, and must stay when it also reaches another tool.

function appendRunCode(session: Session, callId: string, args: unknown): { callSeq: number; resultSeq: number } {
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'text', text: 'code-mode turn' },
        { type: 'tool-call', id: callId, name: 'run_code', arguments: args },
      ],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
  const callSeq = session.surface.nodes[session.surface.nodes.length - 1]!
  appendToolResult(session, 'compress: 3 messages, reclaimed ~1200 tokens', callId)
  const resultSeq = session.surface.nodes[session.surface.nodes.length - 1]!
  return { callSeq, resultSeq }
}

test('PTC-HIDE-5: a run_code program holding only compress is hidden with its result', () => {
  const session = createTestSession('ptc-exclusive')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const { callSeq, resultSeq } = appendRunCode(session, 'call-e', {
    code: 'const r = await tools.compress({ content: [{ startSeq: 2, endSeq: 4, summary: "the earlier exchange" }] })\nreturn r',
    description: 'fold the consumed span',
  })

  assert.equal(hideCompressToolPair(session, 'call-e', resultSeq), true, 'the exclusive program is the fold’s own round-trip bytes')
  assert.ok(!visibleSeqs(session).includes(callSeq), 'the run_code row left the surface')
  assert.ok(!visibleSeqs(session).includes(resultSeq), 'its result left the surface')
  const text = session.snapshotEvents().map((event) => JSON.stringify(event.data ?? '')).join('\n')
  assert.ok(text.includes('reclaimed ~1200 tokens'), 'the fold outcome the model still needs stays visible')
})

test('PTC-HIDE-6: the same program with any other tool call is mixed and stays verbatim', () => {
  const session = createTestSession('ptc-mixed')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const { callSeq, resultSeq } = appendRunCode(session, 'call-m', {
    code: 'const log = await tools.bash({ description: "read the log", command: "tail -5 gate.log" })\nreturn await tools.compress({ content: [{ startSeq: 2, endSeq: 4, summary: "the earlier exchange" }] })',
    description: 'read the log, then fold',
  })

  assert.equal(hideCompressToolPair(session, 'call-m', resultSeq), false, 'a sibling tool call makes the row someone else’s work too')
  assert.ok(visibleSeqs(session).includes(callSeq))
  assert.ok(visibleSeqs(session).includes(resultSeq))
  assert.ok(
    session.snapshotEvents().some((event) => JSON.stringify(event.data ?? '').includes('tail -5 gate.log')),
    'the unrelated program survives verbatim',
  )
})

test('PTC-HIDE-7: call arguments arrive as an object as well as a JSON string', () => {
  const session = createTestSession('ptc-args-shapes')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const asObject = appendRunCode(session, 'call-o', { code: 'await tools.compress({ content: [] })', description: 'x' })
  assert.equal(hideCompressToolPair(session, 'call-o', asObject.resultSeq), true, 'object arguments are readable')

  const session2 = createTestSession('ptc-args-string')
  appendTurn(session2, 1)
  appendUser(session2, longText('q', 0))
  const asString = appendRunCode(session2, 'call-s', JSON.stringify({ code: 'await tools.compress({ content: [] })', description: 'x' }))
  assert.equal(hideCompressToolPair(session2, 'call-s', asString.resultSeq), true, 'stringified arguments are readable')
})

test('PTC-HIDE-8: an unreadable, empty or decoy-marked program is mixed, never hidden', () => {
  for (const [name, args] of [
    ['not-json', '{ this is not json'],
    ['no-code', { description: 'fold' }],
    ['no-tool-call', { code: 'return 1 + 1' }],
    ['comment-decoy', { code: '// tools.bash({ command: "ls" })\nawait tools.compress({ content: [] })' }],
  ] as const) {
    const session = createTestSession(`ptc-decoy-${name}`)
    appendTurn(session, 1)
    appendUser(session, longText('q', 0))
    const { callSeq, resultSeq } = appendRunCode(session, `call-${name}`, args)
    assert.equal(hideCompressToolPair(session, `call-${name}`, resultSeq), false, `${name} reads as mixed`)
    assert.ok(visibleSeqs(session).includes(callSeq), `${name} keeps the row visible`)
  }
})
