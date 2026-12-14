/**
 * K-FILT-1: nothing in this fork may rewrite or drop a message's TEXT inside the
 * turn pipeline — the projected bytes ARE the model's input.
 *
 * The vendored kernel shipped a message-filter module: a registry of per-message text
 * filters (`keep` / `modify` / `drop`) plus a pipeline node that applied them. That is
 * the mechanism upstream hosts use to strip tool noise before compression. It was dead
 * here in the strictest sense: nothing in the engine ever registered a filter (so the
 * registry stayed empty) and nothing ever set `Config.messageFilters` (so the node's
 * `enabled` gate could never open). A config knob whose writer side does not exist is
 * the same trap that an earlier pass removed with absorb / crush / ccr — a reader can turn it
 * on and get nothing. Deleted in an earlier pass together with the `messageFilters` field on
 * the kernel `Config`.
 *
 * The behavioural half of this test is the invariant the deleted seam used to break by
 * design: message text entering the pipeline must come out byte-identical. The e2e suite
 * asserts wire-level prompt-cache byte stability, so a silent in-pipeline rewriter would
 * corrupt that property without ever failing a unit test.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Session } from '@deepseek-ai/dsh-session'
import { eventsToCoreMessages, surfaceEventsOf } from '../src/messages.ts'
import { createCore, defaultConfig, defaultCountTokens } from '../src/kernel/index.ts'
import { createInitialState } from '../src/kernel/state.ts'
import { appendAssistant, appendMultiToolCall, appendToolResult, appendTurn, appendUser, createTestSession, longText, testCore } from './helpers.ts'

/** The pipeline as it stands after an earlier pass, in order. A node added or removed here
 *  must be an intentional edit — a new text-rewriting node would otherwise slip in under
 *  any name, and the byte-stability of the model's input would quietly go unsupervised. */
const PIPELINE = ['assign-refs', 'sync-blocks', 'prune', 'hide-compress-calls', 'recommend', 'nudge-inject', 'emergency-truncate']

function projectedFixture(): Session {
  const session = createTestSession('pipeline-text-fixture')
  appendTurn(session, 1)
  appendUser(session, longText('user', 1))
  appendAssistant(session, longText('assistant', 2))
  appendMultiToolCall(session, longText('calls', 3), ['c1', 'c2'])
  appendToolResult(session, longText('result', 4), 'c1')
  appendUser(session, longText('user', 5))
  return session
}

function runPipelineRespectingGates(messages: ReturnType<typeof eventsToCoreMessages>) {
  const kernel = testCore()
  const ctx = {
    config: defaultConfig(128000),
    tokenCount: 1200, // far below config.truncate.threshold — the truncation node stays gated off
    countTokens: defaultCountTokens,
  }
  let io = { messages, state: createInitialState(), effects: {} }
  for (const node of kernel.defaultNodes()) {
    if (node.enabled && !node.enabled(io, ctx)) continue
    io = node.run(io, ctx)
  }
  return io
}

test('K-FILT-1: the pipeline is exactly the seven surviving nodes, in order', () => {
  const names = testCore().defaultNodes().map((node) => node.name)
  assert.deepEqual(names, PIPELINE)
})

test('K-FILT-2: a projected session leaves the pipeline with its message text byte-identical', () => {
  const projected = eventsToCoreMessages(surfaceEventsOf(projectedFixture()))
  assert.ok(projected.length >= 4, 'the fixture must project a real session')
  const out = runPipelineRespectingGates(projected)
  assert.equal(out.messages.length, projected.length, 'a pipeline node dropped or injected a message')
  out.messages.forEach((message, index) => {
    assert.equal(message.text, projected[index]!.text, `node output rewrote the text of ${message.id}`)
  })
})

test('K-FILT-3: the filter seam is gone from the source and nothing still names it', () => {
  assert.equal(
    existsSync(fileURLToPath(new URL('../src/kernel/filter', import.meta.url))),
    false,
    'the message-filter module came back — it had no writer and no config reader (see the header of this file)',
  )
  const names = readdirSync(fileURLToPath(new URL('../src', import.meta.url)), { recursive: true })
    .filter((entry) => typeof entry === 'string' && /\.ts$/.test(entry))
    .map((entry) => `src/${entry}`)
  const FORBIDDEN = /registerMessageFilter|applyMessageFilters|MessageFilter|messageFilters|filterNode\b/
  for (const rel of names) {
    const offending = readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')
      .split('\n')
      .map((line, i) => ({ line, no: i + 1 }))
      .filter(({ line }) => FORBIDDEN.test(line))
    assert.deepEqual(offending, [], `${rel} references the deleted message-filter seam`)
  }
})
