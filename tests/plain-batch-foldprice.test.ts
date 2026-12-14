/**
 * Plain `content` batches must be priced at the EARLIEST rewrite point too.
 *
 * an earlier pass R1. The `condense` path already prices a multi-span batch from the
 * first span's start (tests/batch-foldprice.test.ts, BP-1..BP-4), but the plain
 * path summed the per-block numbers inside the write loop — and each later range
 * was priced against a surface the EARLIER fold had already rewritten, so the
 * stretch between the spans was charged twice AND a rewrite point the batch never
 * pays was added on top.
 *
 * Live signature (2026-11-28, this host): one call whose range was cut around a
 * protected line landed two blocks and reported `Fold cost: ~137,166t`, while a
 * request after a two-block fold billed `prompt 158,750 / reused 106,571` ⇒
 * 52,179 tokens actually re-prefilled. A quoted price above what the provider
 * bills makes the model refuse folds that would pay for themselves.
 *
 * Contracts pinned here (PF-1..PF-4):
 *   PF-1  a two-range batch reports the BATCH figure, strictly below the sum of
 *         the two per-range prices
 *   PF-2  the single-range case is byte-identical to `foldSpanPricing` for that
 *         range (no regression: the identity suffix[start] − tokens = suffix[end+1])
 *   PF-3  the reported number is derived from the PRE-fold snapshot, so the price
 *         does not silently drop because an earlier write shrank the surface
 *   PF-4  the result line names the EARLIEST rewrite point and tells the model the
 *         per-block columns add up to more than the call pays
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from '../src/state.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildCompressibleSeqRanges,
  type FoldBatchSnapshot,
  foldBatchSnapshot,
  foldBatchCost,
  foldSpanPricing,
  surfaceSuffixTokens,
} from '../src/region.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { appendAssistant, appendTurn, appendUser, createTestSession, longText, testCore, wholeSurfaceRangeView } from './helpers.ts'

const prose = (label: string, chars: number): string => {
  const unit = 'alpha beta gamma delta epsilon zeta eta theta '
  return label + ': ' + unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)
}

function makeEnv(): ToolEnvironment {
  return {
    kernel: testCore() as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    foldFloorPct: 0,
    nudgeMinFoldableTokens: 0,
    compressCallIdsToHide: new Set(),
  }
}

function execStub(session: Session, callId: string): never {
  return {
    callId,
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent: {
      id: session.id,
      session,
      options: { provider: 'test-provider', model: 'test-model' },
    },
  } as never
}

async function compressCall(session: Session, env: ToolEnvironment, callId: string, args: unknown): Promise<string> {
  const definition = makeTools(env).find((candidate) => candidate.name === 'compress')
  const out = await definition!.execute(args as never, execStub(session, callId))
  return typeof out === 'string' ? out : (out as { text: string }).text
}

/** A guarded wall — splits the surface so two DISJOINT ranges can be batched. */
function appendInstruction(session: Session, digest: string): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Instructions v' + digest + ': ' + longText('instr' + digest, 77) }],
    source: {
      kind: 'agent-instructions',
      form: 'instructions',
      baseline: true,
      changes: [{ action: 'set', scope: './\u0000AGENTS.md', path: 'AGENTS.md', digest }],
    },
  }), { surfaceOp: 'append' }).seq
}

/**
 * run A (60K chars) · wall · run B (40K chars) · protected tail.
 * Two disjoint foldable ranges separated by a guard, which is the shape whose
 * pricing was double-charged.
 */
function twoRangeFixture(id: string): Session {
  const session = createTestSession(id)
  appendTurn(session, 1)
  for (let i = 0; i < 3; i += 1) {
    appendUser(session, prose('a' + i, 20000))
    appendAssistant(session, prose('aa' + i, 20000))
  }
  appendInstruction(session, 'wall-1')
  for (let i = 0; i < 3; i += 1) {
    appendUser(session, prose('b' + i, 14000))
    appendAssistant(session, prose('bb' + i, 14000))
  }
  appendTurn(session, 9)
  appendUser(session, 'the live turn that must stay protected')
  appendAssistant(session, prose('tail', 4000))
  return session
}

function foldableRanges(session: Session) {
  return buildCompressibleSeqRanges(session, wholeSurfaceRangeView(session), { preserveRecent: 0 })
}

/** Every per-block re-prefill the result line reports (`block … re-prefills ~Nt once`). */
function perBlockCosts(text: string): number[] {
  return [...text.matchAll(/re-prefills ~([\d,]+)t/gu)].map((m) => Number(m[1]!.replace(/,/gu, '')))
}

/** The one figure the call pays (the batch line), or undefined when absent. */
function batchCostOf(text: string): number {
  const raw = text.match(/Fold cost: ~([\d,]+)t/)?.[1]
  assert.ok(raw !== undefined, `no parseable Fold cost line in:\n${text.slice(0, 400)}`)
  return Number(raw.replace(/,/gu, ''))
}

/** The seqs each block actually covered, in the order the result line lists them. */
function landedSpansOf(text: string): { startSeq: number; endSeq: number }[] {
  return [...text.matchAll(/block [0-9a-f]{8}: seqs (\d+)\.\.(\d+)/gu)].map((m) => ({
    startSeq: Number(m[1]),
    endSeq: Number(m[2]),
  }))
}

/** The span's volume under the SAME identity foldSpanPricing uses, from the snapshot. */
function spanTokensOf(snapshot: FoldBatchSnapshot, startSeq: number, endSeq: number): number {
  const from = snapshot.nodes.indexOf(startSeq)
  const to = snapshot.nodes.indexOf(endSeq)
  assert.ok(from >= 0 && to >= from, `landed span ${startSeq}..${endSeq} is not in the pre-fold snapshot`)
  return Math.max(0, (snapshot.suffix[from] ?? 0) - (snapshot.suffix[to + 1] ?? 0))
}

test('PF-1: a two-range batch reports one figure, strictly below the sum of the per-block prices', async () => {
  const env = makeEnv()
  const session = twoRangeFixture('pbf-1')
  const ranges = foldableRanges(session).filter((range) => range.tokens >= 2000)
  assert.ok(ranges.length >= 2, `need two disjoint foldable ranges, got ${ranges.length}`)
  const [first, second] = [ranges[0]!, ranges[1]!]
  assert.ok(first.start !== second.start && first.end !== second.end, 'ranges must be disjoint')

  const text = await compressCall(session, env, 'call-1', {
    content: [
      { startSeq: first.start, endSeq: first.end, summary: 'Run A consumed: fixture prose runs a1/aa1 — alpha..theta filler only, no facts retained.' },
      { startSeq: second.start, endSeq: second.end, summary: 'Run B consumed: fixture prose runs b1/bb1 — alpha..theta filler only, no facts retained.' },
    ],
  })
  const perBlock = perBlockCosts(text)
  assert.ok(perBlock.length >= 2, `expected >= 2 per-block prices, got ${JSON.stringify(perBlock)}\n${text.slice(0, 400)}`)
  const reported = batchCostOf(text)
  const naiveSum = perBlock.reduce((sum, value) => sum + value, 0)
  assert.ok(
    reported < naiveSum,
    `batch price ${reported} must stay below the naive per-block sum ${naiveSum} — the stretch between the spans is re-read once, not once per block`,
  )
})

test('PF-2: a single range reports exactly its own per-block price (identity, no regression)', async () => {
  const env = makeEnv()
  const session = twoRangeFixture('pbf-2')
  const range = foldableRanges(session).filter((candidate) => candidate.tokens >= 2000)[0]!
  const text = await compressCall(session, env, 'call-2', {
    content: [{ startSeq: range.start, endSeq: range.end, summary: 'One consumed run of fixture prose filler — nothing retained, no decisions, no file paths.' }],
  })
  const perBlock = perBlockCosts(text)
  assert.equal(perBlock.length, 1, `one range must land one price, got ${JSON.stringify(perBlock)}`)
  assert.equal(batchCostOf(text), perBlock[0], 'the batch line must equal the single block price — the formula degenerates exactly')
})

test('PF-3: the batch figure is computed from the PRE-fold snapshot of the landed spans', async () => {
  const env = makeEnv()
  const session = twoRangeFixture('pbf-3')
  const ranges = foldableRanges(session).filter((range) => range.tokens >= 2000)
  const snapshot = foldBatchSnapshot(session)
  assert.equal(snapshot.suffix[0], surfaceSuffixTokens(session)[0], 'the snapshot must expose the pre-fold suffix table')

  const text = await compressCall(session, env, 'call-3', {
    content: ranges.slice(0, 2).map((range) => ({
      startSeq: range.start,
      endSeq: range.end,
      summary: 'Consumed fixture run of filler prose — nothing retained, no decisions, no identifiers.',
    })),
  })
  const spans = landedSpansOf(text)
  assert.ok(spans.length >= 2, `expected >= 2 landed blocks, got ${JSON.stringify(spans)}`)
  const expected = foldBatchCost(
    snapshot,
    spans.map((span) => ({ startSeq: span.startSeq, spanTokens: spanTokensOf(snapshot, span.startSeq, span.endSeq) })),
    0,
  )
  assert.equal(batchCostOf(text), Math.round(expected.foldCostTokens), 'the reported figure must be the snapshot-derived batch cost')
  assert.ok(
    expected.foldCostTokens < (snapshot.suffix[snapshot.nodes.indexOf(spans[0]!.startSeq)] ?? 0),
    'the batch price stays below the whole pre-fold suffix from the earliest start (the folded volume comes back out)',
  )
})

test('PF-4: the result line names the earliest rewrite point and warns the columns add up to more', async () => {
  const env = makeEnv()
  const session = twoRangeFixture('pbf-4')
  const ranges = foldableRanges(session).filter((range) => range.tokens >= 2000)
  const text = await compressCall(session, env, 'call-4', {
    content: ranges.slice(0, 2).map((range) => ({
      startSeq: range.start,
      endSeq: range.end,
      summary: 'Consumed fixture run of filler prose — nothing retained, no decisions, no identifiers.',
    })),
  })
  assert.match(text, /measured from the EARLIEST rewrite point/u, text.slice(0, 600))
  assert.match(text, /add up to MORE than this call pays/u, text.slice(0, 800))
})
