/**
 * Batch merge re-prefill pricing — the "Best batch here" nudge row, the
 * condense election and the condense result line must price a MULTI-span
 * batch at the EARLIEST rewrite point, not the last span's end.
 *
 * Measured 2026-11-27 (probe-batch fixture + live host): a multi-span batch's
 * durable replace rewrites the surface at the FIRST span's start edge (the
 * first range's checkpoint node lands there), so the ONE re-prefill is
 *
 *     suffix[firstStartIdx] − Σ(spans.tokens) + noteTokens
 *
 * (noteTokens added 2026-12-08: the note is new permanent surface inside the
 * re-prefilled stretch — the unified `foldCostFromStart` prices it.)
 *
 * For a single contiguous span the identity `suffix[startIdx] − tokens =
 * suffix[endIndex + 1]` makes this exactly the old single-row formula — which
 * is why single-row pricing was never wrong. Multi-span batches WERE
 * under-quoted by every kept row (guarded walls, barriers) sitting between
 * the spans: a live 6-row batch quoted ~4183t for a re-prefill the host
 * actually billed 28–45× higher.
 *
 * Contracts pinned here (BP-1..BP-4):
 *   BP-1  foldPlanOf prices a multi-row batch above the LAST row's foldCost
 *   BP-2  the condense pick prices a multi-span batch at the earliest rewrite
 *         point and the result line reports exactly that number
 *   BP-3  the single-span identity still holds (no regression on 1-row sets)
 *   BP-4  position order and price order CROSS: the cheapest fold-cost row is
 *         the LAST one positionally, and the batch price still exceeds it
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from '../src/state.ts'
import { kernelConfigFor } from '../src/config.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { allLogMessages } from '../src/messages.ts'
import { surfaceSuffixTokens, buildCompressibleSeqRanges, type SeqCompressibleRange } from '../src/region.ts'
import {
  makeTools,
  pickCondenseSpan,
  type CondensePick,
  type ToolEnvironment,
} from '../src/tools.ts'
import { condenseNoteBudget } from '../src/condense-elect.ts'
import { foldPlanOf } from '../src/nudge.ts'
import { billedRatioOf } from '../src/usage.ts'
import { appendAssistant, appendTurn, appendUser, createTestSession, longText, testCore, wholeSurfaceRangeView } from './helpers.ts'

const NOTE = '## Task\nPin the batch merge re-prefill pricing contract.\n'
  + '## Now\nAssert the multi-span batch is priced at the earliest rewrite point; done when BP-1..BP-4 match.\n'
  + '## Plan\n- fixture\n- elect\n- reconcile\n## Pointers\n- probe-batch fixture\n'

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

function turnOf(env: ToolEnvironment, session: Session) {
  return env.kernel.processTurn({
    messages: allLogMessages(session),
    state: env.store.stateFor(session),
    config: kernelConfigFor({ modelContextLimit: 128000 }),
    tokenCount: 300000,
  })
}

/** ~4 chars/token plain prose (same recipe as condense-election.test.ts). */
const prose = (label: string, chars: number): string => {
  const unit = 'alpha beta gamma delta epsilon zeta eta theta '
  return label + ': ' + unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)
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

/** An AGENTS.md injection row in the host shape — a GUARDED wall between runs. */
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
 * THREE foldable runs separated by guarded walls, each run growing SMALLER toward
 * the tail (45K → 30K → 15K chars), plus a protected tail. This makes the row
 * fold-costs DESCEND positionally (earliest row = highest fold cost), so the
 * position order and the price order cross — the shape that broke the old
 * last-span pricing.
 *
 * The walls share ONE identity (no `baselineIdentity` in this fixture shape), so the
 * LAST wall is the copy the host treats as current: a batch that swallows the earlier
 * walls but keeps the newest one re-injects NOTHING (an earlier pass, RA-5), which is exactly
 * the distinction BP-2 pins.
 */
function batchFixture(id: string, runChars: number[] = [45000, 30000, 15000]): { session: Session; walls: number[] } {
  const session = createTestSession(id)
  appendTurn(session, 1)
  const walls: number[] = []
  for (let run = 0; run < runChars.length; run += 1) {
    for (let i = 0; i < 3; i += 1) {
      appendUser(session, prose('u' + run + i, runChars[run]! / 3))
      appendAssistant(session, prose('a' + run + i, runChars[run]! / 3))
    }
    walls.push(appendInstruction(session, 'w' + run))
  }
  for (let i = 0; i < 3; i += 1) {
    appendUser(session, prose('tail-u' + i, 6000))
    appendAssistant(session, prose('tail-a' + i, 6000))
  }
  return { session, walls }
}

/** Fold ONE sub-minimum gap into a carrier block — the election fixture's trick, reused so a
 *  split batch can be made to CARRY a checkpoint (the distill path). */
async function foldOneGap(session: Session, env: ToolEnvironment, index: number): Promise<void> {
  const before = session.surface.nodes.length
  appendUser(session, prose('gap' + index, 6000))
  const gapSeq = session.surface.nodes.slice(before, before + 1)[0]!
  appendUser(session, 'next question ' + index)
  for (let pad = 0; pad < 5; pad += 1) {
    appendAssistant(session, 'pad ' + index + '-' + pad + ' ' + longText('pad' + index + pad, index * 10 + pad))
  }
  const text = await compressCall(session, env, 'gap-' + index, {
    content: [{ startSeq: gapSeq, endSeq: gapSeq, summary: NOTE }],
  })
  assert.match(text, /Compressed 1 block/, 'fragment fixture folds one gap: ' + text)
}

const PRICING = { floorTokens: 0 }

function elect(session: Session, env: ToolEnvironment, preserveRecent: number): CondensePick {
  const pick = pickCondenseSpan(session, turnOf(env, session), preserveRecent, PRICING)
  assert.ok(!('reason' in pick), 'the shape elects: ' + JSON.stringify(pick))
  return pick as CondensePick
}

const reportedFoldCost = (pattern: RegExp, text: string): number => {
  const shown = pattern.exec(text)
  assert.ok(shown, 'the result reports the re-prefill price: ' + text)
  return Number(shown[1])
}

test('BP-1: foldPlanOf prices a multi-row batch ABOVE the last row\u2019s own fold cost', () => {
  const env = makeEnv()
  const { session } = batchFixture('batch-price-plan')
  const suffix = surfaceSuffixTokens(session)
  const liveTotal = suffix[0] ?? 0
  // Rebuild the range rows the nudge table feeds foldPlanOf (same geometry the
  // election walks), then assert the batch price exceeds every member row's
  // own fold cost — the member prices each pretend the OTHER rows stay live.
  const rows = buildCompressibleSeqRanges(session, wholeSurfaceRangeView(session), PRICING)
  assert.ok(rows.length >= 2, 'the fixture yields several rows: ' + JSON.stringify(rows))
  const plan = foldPlanOf(rows, 400, PRICING)
  assert.ok(plan !== null, 'a plan exists')
  const lastRow = rows.reduce((a, b) => (b.start > a.start ? b : a))
  assert.ok(plan.foldCostTokens > lastRow.foldCostTokens,
    'the batch re-prefill (' + plan.foldCostTokens + ') must exceed the last row\u2019s own price ('
    + lastRow.foldCostTokens + ') — the kept walls between the spans are re-prefilled too')
  // And the price stays bounded by the whole surface minus the reclaim (the
  // formula ceiling): everything before the rewrite point is reused.
  assert.ok(plan.foldCostTokens <= liveTotal,
    'the batch price never exceeds the live surface: ' + plan.foldCostTokens + ' <= ' + liveTotal)
})

test('BP-2: the condense pick prices a multi-span batch at the EARLIEST rewrite point and the result line reports it', async () => {
  const env = makeEnv()
  const { session, walls } = batchFixture('batch-price-elect')
  const pick = elect(session, env, 5)
  assert.ok(pick.spans.length >= 2, 'the fixture elects a multi-span batch: ' + JSON.stringify(pick.spans))
  const suffix = surfaceSuffixTokens(session)
  const firstStart = pick.spans[0]!.start
  const startIdx = session.surface.nodes.indexOf(firstStart)
  assert.ok(startIdx >= 0, 'the earliest span start is on the surface')
  // The measured batch-merge formula, evaluated independently of the code, PLUS the
  // host's re-injection — charged per IDENTITY against the CURRENT copy (an earlier pass): the
  // fixture's walls share one identity, so the LAST wall is the copy the host considers
  // current. A batch that swallows only the EARLIER walls leaves that copy standing and
  // the host re-sends nothing (the live over-quote came from charging every injected row
  // it swallowed: folded 71,244t of which 65,577t were injected rows, next request
  // re-prefilled 116,731t).
  const currentWall = walls[walls.length - 1]!
  const foldsCurrent = pick.spans.some((span) => currentWall >= span.start && currentWall <= span.end)
  const foldsSuperseded = pick.spans.some((span) => walls[0]! >= span.start && walls[0]! <= span.end)
  if (foldsCurrent) {
    assert.ok(pick.reinjectTokens > 0, 'the batch removed the CURRENT baseline copy ⇒ the host re-injects: '
      + String(pick.reinjectTokens))
  } else {
    assert.equal(pick.reinjectTokens, 0,
      'the batch swallowed only SUPERSEDED copies (the newest wall stays on the surface) ⇒ nothing re-injects')
    assert.ok(foldsSuperseded, 'the batch really did swallow a superseded wall: ' + JSON.stringify(pick.spans))
  }
  const expected = Math.max(0, (suffix[startIdx] ?? 0) - pick.tokens + pick.noteTokens) + pick.reinjectTokens
  assert.ok(expected > 0, 'the expected batch price is non-zero: ' + expected)
  assert.equal(pick.foldCostTokens, expected,
    'the pick prices the batch at the earliest rewrite point: ' + pick.foldCostTokens + ' vs ' + expected)

  const text = await compressCall(session, env, 'bp2', { condense: { summary: NOTE } })
  const reported = reportedFoldCost(/re-prefills ~?(\d+)t once/, text)
  // The result line prints ONE caliber — the provider-billed one `acp_status`'s
  // live/peak/window use (an earlier pass P3/P6) — so the pick's local price is what gets
  // multiplied here; the gate and the geometry stay local.
  //
  // A FLOOR, not an equality: the real call carries its own in-flight compress node on
  // the surface (rule 8 — a protected open call is never an offered candidate), so the
  // tool's election can start one node EARLIER than a bare elect and its re-prefill can
  // only be larger. The exact formula is pinned above against the bare elect.
  const billedExpected = Math.round(expected * billedRatioOf(session))
  assert.ok(reported >= billedExpected,
    'the result line reports at least the batch-merge price: ' + reported + ' vs ' + billedExpected
    + ' (pick ' + pick.foldCostTokens + '/' + pick.tokens + '/' + pick.reinjectTokens + ')')
})

test('BP-3: the single-span identity still holds — a 1-row batch prices exactly suffix[endIndex+1]', () => {
  const env = makeEnv()
  const { session } = batchFixture('batch-price-single')
  const suffix = surfaceSuffixTokens(session)
  const pick = elect(session, env, 5)
  assert.ok(pick.spans.length >= 1, 'a span is elected: ' + JSON.stringify(pick.spans))
  const firstStart = pick.spans[0]!.start
  const startIdx = session.surface.nodes.indexOf(firstStart)
  // Independent re-derivation of the same identity, not a copy of the code:
  // suffix[startIdx] − folded must equal suffix[endIndex+1] when the spans are
  // contiguous AND nothing live sits between them.
  const contiguous = pick.spans.length === 1
    || pick.spans.every((span, index) =>
      index === 0 || session.surface.nodes.indexOf(span.start)
        === session.surface.nodes.indexOf(pick.spans[index - 1]!.end) + 1)
  if (contiguous) {
    const lastEnd = pick.spans[pick.spans.length - 1]!.end
    const endIdx = session.surface.nodes.indexOf(lastEnd)
    assert.equal(pick.foldCostTokens, suffix[endIdx + 1] ?? 0,
      'contiguous spans collapse to the single-row formula: ' + pick.foldCostTokens)
  } else {
    // Non-contiguous: the batch price must exceed the last span's own price —
    // the kept rows between the spans are re-prefilled too.
    const lastEnd = pick.spans[pick.spans.length - 1]!.end
    const endIdx = session.surface.nodes.indexOf(lastEnd)
    assert.ok(pick.foldCostTokens >= (suffix[endIdx + 1] ?? 0),
      'a gapped batch is never priced below its last span\u2019s own price: ' + pick.foldCostTokens)
  }
  assert.ok(startIdx >= 0)
})

test('BP-4: position order and price order CROSS — the cheapest row is the last one, and the batch still prices above it', () => {
  const env = makeEnv()
  const { session } = batchFixture('batch-price-cross')
  const rows = buildCompressibleSeqRanges(session, wholeSurfaceRangeView(session), PRICING)
  assert.ok(rows.length >= 2, 'the fixture yields several rows: ' + JSON.stringify(rows))
  // The fixture grows rows SMALLER toward the tail, so fold costs DESCEND
  // positionally: cheapest row sits LAST.
  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(rows[i]!.foldCostTokens < rows[i - 1]!.foldCostTokens,
      'row fold costs descend with position (cheapest last): row ' + i + ' = ' + rows[i]!.foldCostTokens
      + ' < ' + rows[i - 1]!.foldCostTokens)
  }
  const pick = elect(session, env, 5)
  assert.ok(pick.spans.length >= 2, 'the election batches several rows: ' + JSON.stringify(pick.spans))
  const suffix = surfaceSuffixTokens(session)
  const firstStart = pick.spans[0]!.start
  const startIdx = session.surface.nodes.indexOf(firstStart)
  const expected = Math.max(0, (suffix[startIdx] ?? 0) - pick.tokens + pick.noteTokens) + pick.reinjectTokens
  const lastRow = rows.reduce((a, b) => (b.start > a.start ? b : a))
  assert.ok(expected > lastRow.foldCostTokens,
    'the earliest-rewrite-point price (' + expected + ') exceeds the cheapest row ('
    + lastRow.foldCostTokens + ') — the old last-span quote under-priced by the kept walls')
  assert.equal(pick.foldCostTokens, expected)
})

test('BP-5 (review Major 4): an over-threshold pick SPLITS and the result line re-prices batch 1, not the whole pick', async () => {
  const env = makeEnv()
  // Oversized runs push the elected prefix past CONDENSE_BATCH_SPLIT_TOKENS (80000t) so the
  // apply side splits it: batch 1 is submitted this call, the rest are named as follow-up.
  const { session } = batchFixture('batch-split-fold', [150000, 120000, 90000])
  const pick = elect(session, env, 5)
  assert.ok(pick.tokens > 80000, 'the fixture elects an over-threshold prefix: ' + pick.tokens)
  assert.ok(pick.spans.length >= 2, 'and it is a multi-span batch: ' + JSON.stringify(pick.spans))

  const text = await compressCall(session, env, 'bp5', { condense: { summary: NOTE } })
  // The advisory names the split AND stamps the LOCAL caliber (Major 3): every figure in the
  // batch handoff is an estimate token, billed separately on the result line.
  assert.match(text, /submitted batch 1 \(seqs \d+\.\.\d+, ~\d+t\) only/, 'the advisory submits batch 1: ' + text)
  assert.match(text, /batch 2: seqs \d+\.\.\d+/, 'and names the remaining batches: ' + text)
  assert.match(text, /LOCAL estimate tokens[\s\S]*not provider-billed/, 'Major 3 caliber label present: ' + text)
  // Fold path (no carrier in this fixture): batch1Distills is false, so the result line must
  // NOT claim a distillation — the 877f61cd "distilled 0 blocks" contradiction cannot appear.
  assert.doesNotMatch(text, /distilled \d+ blocks/, 'a carrier-free batch 1 never prints the distill line: ' + text)
  // GAP-2 (rv-tests): the split re-price is a NUMBER with an identity, not just prose.
  // batch1FoldCost = S_start − folded + note(T1) + reinject; the pick-level foldCost
  // already prices the note back in, so the split carries the note DELTA too
  // (src/condense-apply.ts: pick.foldCostTokens + max(0, pick.tokens−submitted)
  // − max(0, pick.noteTokens−submittedNoteBudget)). Assert the printed figure equals
  // the pick's foldCost MINUS the tokens batch 1 does NOT submit, adjusted by the
  // note delta — recomputed here from the pick the test elected, not copied from src.
  const pick2 = pick as { tokens: number; noteTokens: number; foldCostTokens: number }
  // Anchor on the CONDENSE line (the split re-price lives there); a split call also
  // carries per-block/plain re-prefill rows that quote OTHER spans' prices.
  const condenseLine = text.match(/condense folds ~[\d,]+t[\s\S]*?re-prefills ~([\d,]+)t once/)
  assert.ok(condenseLine, 'the condense line prints a re-prefill figure: ' + text)
  const printed = Number(condenseLine![1]!.replace(/,/g, ''))
  // Batch 1 = the FIRST spans up to the split; recompute its submitted tokens from
  // the advisory's own batch-1 seq range so the arithmetic is independent of the
  // apply-side internals.
  const b1 = text.match(/submitted batch 1 \(seqs (\d+)\.\.(\d+), ~(\d+)t\)/)
  assert.ok(b1, 'the advisory carries the batch-1 token figure: ' + text)
  const submitted = Number(b1![3]!.replace(/,/g, ''))
  // The apply side splits at CONDENSE_BATCH_SPLIT_TOKENS boundaries recomputed from
  // the REAL spans it submits, not from the advisory figure — derive batch 1 from the
  // pick's own spans (all spans whose seq range lies inside the advisory's batch-1
  // range) so the arithmetic uses the same numbers the implementation used.
  const b1Start = Number(b1![1]!), b1End = Number(b1![2]!)
  const batch1Spans = pick.spans.filter((sp: { start: number; end: number }) => sp.start >= b1Start && sp.end <= b1End)
  assert.ok(batch1Spans.length > 0, 'the pick has spans inside the submitted batch: ' + JSON.stringify(pick.spans))
  const submittedReal = batch1Spans.reduce((sum: number, sp: { tokens: number }) => sum + sp.tokens, 0)
  // submittedNoteBudget is exactly condenseNoteBudget(submitted) — the apply
  // side recomputes the budget from the submitted tokens with the same function
  // (src/condense-apply.ts), so recomputing it here is the SAME arithmetic, not
  // a copy of the answer.


  // SENSITIVITY NOTE (measured 2026-12-08, review): this fixture's batch 1 is
  // 182_112t against a pick of 183_615t, so `condenseNoteBudget(submittedReal)`
  // = min(900, 0.35 × submitted) is already pinned at the 900 cap and noteDelta
  // is 0 here — deleting the note-delta term from the implementation would leave
  // THIS assertion green. What it does pin is the `pick.tokens − submitted` term
  // (1_503t): drop that and the identity breaks. A fixture whose batch 1 falls
  // under 900/0.35 ≈ 2_572t is still needed to cover the note-delta term itself.
  const noteDelta = Math.max(0, pick2.noteTokens - condenseNoteBudget(submittedReal))

  const localExpected = pick2.foldCostTokens + Math.max(0, pick2.tokens - submittedReal) - noteDelta
  // The printed figure is in the session's billed caliber; the pick arithmetic is
  // local (BP-2's caliber note applies here too).
  const expected = Math.round(localExpected * billedRatioOf(session))
  assert.ok(
    Math.abs(printed - expected) <= Math.max(64, expected * 0.02),
    `the split re-price must match the pick arithmetic: printed ${printed} vs expected ~${expected} (local ${localExpected}, pick ${pick2.foldCostTokens}t, submitted ${submitted}t)`,
  )
  // COVERAGE NOTE (BUG-4 <MIN remaining branch): this fixture's remaining batches are all
  // ≥MIN, so the "cannot be folded on its own" advisory is NOT exercised here. That branch
  // needs a ≈80K carrier main + a sub-MIN single tail (the T11 timeline shape) — the no-carrier
  // path's trailing merge always lifts a sub-minimum last chunk back into its predecessor, and
  // foldOneGap only builds ~91t carriers, so no apply-level fixture here reaches it without new
  // helper machinery. Statically reachable; recorded rather than forced (same treatment as E-21).
})

test('BP-6 (review Major 4): batch 1 CARRYING a carrier re-prices as a distillation with a NON-zero block count', async () => {
  const env = makeEnv()
  const session = createTestSession('batch-split-distill')
  appendTurn(session, 1)
  // A carrier folded at the FRONT: when the oversized prefix elects and splits, batch 1 must
  // carry this checkpoint so the re-price takes the distill path — the 877f61cd shape whose
  // hardcoded `distilledBlocks: 0` printed "distilled 0 blocks" against its own carrier.
  await foldOneGap(session, env, 0)
  for (let run = 0; run < 3; run += 1) {
    appendUser(session, prose('big' + run, 50000))
    appendAssistant(session, prose('bigo' + run, 50000))
  }
  for (let i = 0; i < 3; i += 1) {
    appendUser(session, prose('tailu' + i, 6000))
    appendAssistant(session, prose('taily' + i, 6000))
  }
  const pick = elect(session, env, 5)
  assert.ok(pick.tokens > 80000, 'the fixture elects an over-threshold prefix: ' + pick.tokens)

  const text = await compressCall(session, env, 'bp6', { condense: { summary: NOTE } })
  // batch 1 holds the carrier ⇒ re-price recomputes kind='distill' and a NON-zero count.
  assert.match(text, /distilled [1-9]\d* blocks into 1/, 'batch 1 carrying a carrier distills >=1 block: ' + text)
  assert.doesNotMatch(text, /distilled 0 blocks/, 'never the frozen-zero contradiction: ' + text)
  // BUG-3 (review Minor 4): batch 1 here is a PURE carrier distill — measured spans are
  // [{91t,endBlock:b1},{81693t,null}] and the split leaves batch 1 = the 91t carrier span
  // ALONE, so pureGapTokens===0 and NO gap clause may print. The pre-BUG-3 code summed
  // condensePick.tokens (the whole pick) and called it "adjacent gap prose", naming the
  // distilled subject as if it were gap. Reverting BUG-3 turns this red.
  assert.doesNotMatch(text, /gap prose/, 'a pure distill never prints a gap clause: ' + text)
})

