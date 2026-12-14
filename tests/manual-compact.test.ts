/**
 * P1 — `/compact` honesty on an ACP-owned scope.
 *
 * Measured live (2026-12-10, after a host `/compact` on a mixed session): on a
 * preset whose realm isolates compaction, ACP IS the `ctx.compaction` provider,
 * so `dsh-command-compact` resolves to this engine — and `compactNow` used to
 * return `null` unconditionally, which the command layer reports as
 * "No compactable history yet." On a session full of foldable history that is a
 * lie: the history is all there, nothing was folded, and the user was told
 * there was nothing to fold.
 *
 * The fix: an explicit user instruction is not the automatic policy the engine
 * declines. `compactNow` now runs the ONE procedural fold the engine already
 * owns (the largest guarded eligible span, engine-written marker summary, no
 * LLM call — the same transaction the overflow recovery and the no-action
 * degrade run) and returns the real `CompactionResult`, so the command prints
 * "Compacted N history items (~M tokens)". `null` now means exactly what the
 * copy says: nothing eligible. `compactIfNeeded` STAYS null — automatic
 * pressure policy never summarizes (design decision 3).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import AcpCompactionEngine, { AcpCompactionEngine as Named } from '../src/index.ts'
import { rebuildBlockLedger } from '../src/region.ts'
import { sessionEventsOf } from '../src/session-events.ts'
import { buildTextSession, createTestSession } from './helpers.ts'
import { ManualCompactionError, type ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction'

/** An idle agent whose `runMaintenance` just runs the task (no turns are active in a test). */
function fakeIdleAgent(session: Session): ManualCompactAgentContext {
  return {
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    runMaintenance: <T,>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
  } as unknown as ManualCompactAgentContext
}

function compactionSummaryCount(session: Session): number {
  return sessionEventsOf(session).filter((event) => event.type === 'compaction/summary').length
}

test('MC-1: compactNow folds the largest eligible span and returns a real result', async () => {
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const surfaceBefore = session.surface.nodes.length
  const result = await engine.compactNow(fakeIdleAgent(session), new AbortController().signal)
  assert.ok(result !== null, 'a foldable session must produce a result, not the lying null')
  assert.equal(compactionSummaryCount(session), 1, 'exactly one durable compaction/summary')
  assert.ok(session.surface.nodes.length < surfaceBefore, 'the surface shrank')
  // The command prints these two numbers — they must be real.
  assert.ok(result.shadowedSeqs.length > 0, 'shadowedSeqs is non-empty: ' + JSON.stringify(result.shadowedSeqs))
  assert.ok(result.shadowedTokenCount > 0, 'shadowedTokenCount is non-zero')
  // The result describes the DURABLE transaction, seq-for-seq.
  const types = sessionEventsOf(session).map((event) => event.type)
  const starts: number[] = []
  const summaries: number[] = []
  const ends: number[] = []
  sessionEventsOf(session).forEach((event, index) => {
    if (event.type === 'compaction/start') starts.push(index)
    if (event.type === 'compaction/summary') summaries.push(index)
    if (event.type === 'compaction/end') ends.push(index)
  })
  assert.equal(result.startSeq, starts[0], 'startSeq names the compaction/start event')
  assert.equal(result.summarySeq, summaries[0], 'summarySeq names the compaction/summary event')
  assert.equal(result.endSeq, ends[0], 'endSeq names the compaction/end event')
  assert.ok(result.summary.some((block) => block.type === 'text'), 'summary blocks are present')
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  assert.equal(ledger.length, 1, 'one ledger block')
  assert.equal(ledger[0]!.topic, 'manual /compact fold', 'the block is labeled as a manual fold')
  assert.match(ledger[0]!.summary, /manual fold: the user ran \/compact/, 'the marker names its provenance')
  // The marker must name the REAL cause. This line used to pin the old lead — which
  // said a provider overflow had happened — on a fold the USER triggered, and that
  // node stays on the surface for every later request (a review pass, 2026-12-11).
  assert.match(ledger[0]!.summary, /procedural fold \(manual\)/, 'the engine-written marker lead is present (no LLM call)')
  assert.match(ledger[0]!.summary, /the user ran \/compact/, 'and it names /compact as the cause')
  assert.ok(!/context-overflow emergency compaction/.test(ledger[0]!.summary), 'a manual fold must never claim a provider overflow')
})

test('MC-2: compactNow on an EMPTY surface returns null — the honest "no history"', async () => {
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  // A session with only an open turn marker: no foldable surface at all.
  const session = createTestSession('mc2-empty')
  const result = await engine.compactNow(fakeIdleAgent(session), new AbortController().signal)
  assert.equal(result, null, 'nothing eligible — null now means what the command copy says')
  assert.equal(compactionSummaryCount(session), 0, 'nothing was written')
})

test('MC-3: compactIfNeeded stays null — automatic policy never summarizes', async () => {
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const result = await engine.compactIfNeeded(
    { session, options: {} } as never,
    'pressure',
    new AbortController().signal,
  )
  assert.equal(result, null, 'the automatic path keeps the model-driven contract')
  assert.equal(compactionSummaryCount(session), 0, 'no compaction on the automatic path')
})

test('MC-8: an async fold failure is classified, not rethrown raw', async () => {
  // MC-7 covers the SYNCHRONOUS busy throw. Everything after it is async, so a rejection
  // from the transaction pre-checks (reversed range, stale span, active transaction) used
  // to reach the command layer raw. It must arrive as a classified 'commit' failure
  // instead — nothing was written in any of those paths. The ctx getter throws on first
  // touch, which is the earliest async failure inside the fold (the window probe).
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const failingAgent = {
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    get ctx(): unknown { throw new Error('probe blew up') },
    runMaintenance: async (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
  } as unknown as ManualCompactAgentContext
  await assert.rejects(
    () => engine.compactNow(failingAgent, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof ManualCompactionError, 'never a raw Error')
      assert.equal((error as ManualCompactionError).code, 'commit')
      return true
    },
  )
})

test('MC-7: a busy session reports a classified ManualCompactionError, not an internal error', async () => {
  // `runMaintenance` throws SYNCHRONOUSLY when the agent is not idle. The command layer
  // rethrows anything that is not a `ManualCompactionError`, so an unclassified busy
  // made the user read an internal failure instead of "compaction is unavailable".
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const busyAgent = {
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    runMaintenance: () => { throw new Error('agent is not idle') },
  } as unknown as ManualCompactAgentContext
  await assert.rejects(
    () => engine.compactNow(busyAgent, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof ManualCompactionError, 'the failure is classified for the command layer')
      assert.equal((error as ManualCompactionError).code, 'busy')
      return true
    },
  )
  assert.equal(compactionSummaryCount(session), 0, 'a busy refusal writes nothing')
})

test('MC-6: an abort DURING the window probe also stops before any write', async () => {
  // MC-4 only exercises the entry `throwIfAborted()`. This one aborts from a microtask
  // queued BEFORE the call, so the abort lands inside/just after `windowFor`'s await —
  // the exact point `foldLargestEligibleSpan`'s own `signal?.throwIfAborted()` guards.
  // Deleting that line, or dropping `AbortSignal.any`, turns this test red while MC-4
  // stays green.
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const controller = new AbortController()
  queueMicrotask(() => controller.abort())
  await assert.rejects(
    () => engine.compactNow(fakeIdleAgent(session), controller.signal),
    'the fold must honour a signal that fires after the entry check',
  )
  assert.equal(compactionSummaryCount(session), 0, 'the abort landed before the transaction')
})

test('MC-4: a cancelled request stops before any durable write', async () => {
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => engine.compactNow(fakeIdleAgent(session), controller.signal),
    'an already-aborted signal must reject',
  )
  assert.equal(compactionSummaryCount(session), 0, 'nothing was written')
})

test('MC-5: the initiating command id rides the checkpoint source and the result', async () => {
  // COVERAGE NOTE: on the pinned 0.2.2 baseline `compactCheckpointSource` returns a
  // direct `compact-checkpoint` source and `checkpointSourceFor` hands it back verbatim,
  // so the v4 wrapper-normalization branch is unreachable here. This test pins the
  // VERBATIM path; the normalization branch is covered by the durable-admission net.
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const commandId = 'cmd-test' as never
  const result = await engine.compactNow(fakeIdleAgent(session), new AbortController().signal, commandId)
  assert.ok(result !== null)
  assert.equal(result.sourceCommandId, commandId, 'the result names the command that asked for the fold')
  // The checkpoint node's data IS the user message (content/source/role/id), so the
  // source lives at `data.source` — not under a nested `message` wrapper.
  const checkpoint = sessionEventsOf(session).find((event) => (
    event.type === 'user/message'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint'
  )) as { data: { source: { sourceCommandId?: unknown } } } | undefined
  assert.ok(checkpoint !== undefined, 'the checkpoint node is on the surface')
  assert.equal(checkpoint.data.source.sourceCommandId, commandId, 'the checkpoint source carries the same command id')
})

test('MC-9: a committed-but-incomplete transaction result is a classified error, never "no history"', async () => {
  // `null` means exactly "no foldable geometry"; the command layer renders it as
  // "no compactable history". A fold that DID commit a block but came back without a
  // complete transaction result must not borrow that message — it throws instead.
  const engine = new Named(new Context(), { modelContextLimit: 100000 })
  const session = buildTextSession(30)
  const agent = fakeIdleAgent(session)
  const real = engine as unknown as { foldLargestEligibleSpan: (...args: unknown[]) => Promise<unknown> }
  const original = real.foldLargestEligibleSpan.bind(engine)
  real.foldLargestEligibleSpan = async (...args: unknown[]) => {
    const folded = await original(...args) as Record<string, unknown> | null
    if (folded === null) return null
    // Drop the fields the command layer needs, keeping the block committed.
    return { ...folded, transactionSeqs: undefined }
  }
  await assert.rejects(
    () => engine.compactNow(agent, new AbortController().signal),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'commit', 'classified as a commit-side failure')
      return true
    },
  )
  assert.equal(compactionSummaryCount(session), 1, 'the block really was committed — which is why null would lie')
})
