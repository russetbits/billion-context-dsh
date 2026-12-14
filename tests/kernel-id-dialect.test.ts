/**
 * K-IDS-1: DSH names every projected message by its surface seq, so there is no
 * content-hash id for any kernel pass to reconcile.
 *
 * The vendored kernel carried an id-reconciliation pass (`src/kernel/instance-reid.ts`,
 * upstream billion-context #1476/#462) as the FIRST pipeline node: hosts whose
 * converter names messages by a content hash (`h_` + 16 hex chars) resend the same
 * bytes every turn, and that pass had to tell a folded original's echo from a genuinely
 * new identical instance. DSH's `eventsToCoreMessages` emits only `"<seq>"` and
 * `"<seq>#<callId>"`, so `clusterRoot` matched nothing — the pass ran on every turn,
 * allocated a message array, and returned the input unchanged. Deleted in an earlier pass
 * together with its continuity field `state.lastPassIds` (written every turn, read by
 * nobody else).
 *
 * This is the invariant that justifies that deletion: if it ever goes red, DSH has
 * started producing ids that collide across turns, and the reconciliation has to come
 * back — do not "fix" it by loosening the assertions.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Session } from '@deepseek-ai/dsh-session'
import { eventsToCoreMessages, surfaceEventsOf } from '../src/messages.ts'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import { createInitialState } from '../src/kernel/state.ts'
import { defaultConfig, defaultCountTokens } from '../src/kernel/index.ts'
import { appendAssistant, appendEmptyToolResult, appendMultiToolCall, appendToolResult, appendTurn, appendUser, createTestSession, longText, testCore } from './helpers.ts'

/** The seq dialect the engine's projection is allowed to produce. */
const SEQ_ID = /^\d+(#.*)?$/
/** What the deleted content-hash converter (billion-context-pi) produced. */
const CONTENT_HASH_ID = /^h_[0-9a-f]{16}/

function idDialectFixture(): Session {
  const session = createTestSession('id-dialect-fixture')
  appendTurn(session, 1)
  appendUser(session, longText('user', 1))
  appendAssistant(session, longText('assistant', 2))
  // Multi-call assistant: its projection carries sub-ids (`<seq>#<callId>`).
  appendMultiToolCall(session, longText('calls', 3), ['c1', 'c2'])
  appendToolResult(session, longText('result', 4), 'c1')
  appendEmptyToolResult(session, 'c2')
  appendUser(session, longText('user', 5))
  return session
}

test('K-IDS-1: every projected DSH id is seq-derived — no content-hash id exists to reconcile', () => {
  const messages = eventsToCoreMessages(surfaceEventsOf(idDialectFixture()))
  assert.ok(messages.length >= 5, 'the fixture must project a real multi-call session')
  for (const message of messages) {
    assert.match(message.id, SEQ_ID, `projection produced a non-seq id: ${message.id}`)
    assert.doesNotMatch(message.id, CONTENT_HASH_ID, `content-hash id leaked into the DSH projection: ${message.id}`)
  }
  // The sub-id shape is the only variant allowed, and it still starts with a bare seq.
  assert.ok(
    messages.some((message) => message.id.includes('#')),
    'the fixture should exercise the `<seq>#<callId>` sub-id shape, or this file no longer proves the dialect',
  )
})

test('K-IDS-2: no pipeline node renames a projected id', () => {
  const kernel = testCore() as CompressionCore
  const projected = eventsToCoreMessages(surfaceEventsOf(idDialectFixture()))
  const inboundIds = new Set(projected.map((message) => message.id))
  const ctx = {
    config: defaultConfig(128000),
    tokenCount: 0,
    countTokens: defaultCountTokens,
  }
  let io = { messages: projected, state: createInitialState(), effects: {} }
  for (const node of kernel.defaultNodes()) {
    io = node.run(io, ctx)
  }
  for (const message of io.messages) {
    assert.ok(
      inboundIds.has(message.id),
      `node output carries an id the projection never produced (${message.id}) — an id minted or rewritten by the pipeline`,
    )
    assert.match(message.id, SEQ_ID, `a node rewrote a seq id into ${message.id}`)
  }
})

test('K-IDS-3: the deleted reconciliation pass is gone from the source, and nothing still reads its state field', () => {
  const kernelDir = fileURLToPath(new URL('../src/kernel', import.meta.url))
  const files = readdirSync(kernelDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => entry.name)
  for (const name of files) {
    const text = readFileSync(`${kernelDir}/${name}`, 'utf8')
    assert.ok(
      !/remintCoveredLiveIds|instance-reid/.test(text),
      `${name} references the content-hash reconciliation pass again; it only ever matched ids this host does not produce (see the header of this file)`,
    )
    assert.ok(
      !/lastPassIds/.test(text),
      `${name} still carries state.lastPassIds, which only the deleted pass consumed`,
    )
  }
  assert.equal('lastPassIds' in createInitialState(), false, 'createInitialState still mints the dead continuity field')
})
