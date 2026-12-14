/**
 * A fold that removes an injected row does NOT save that row: the host puts it
 * back.
 *
 * Measured live (session d54e3af1, 2026-11-28). A condense batch quoted
 * `re-prefill ~49,341t` and `folded ~71,244t`; the next request billed prompt
 * 135,952 with `cached` 19,221 ⇒ **116,731 tokens re-prefilled**, and the prompt
 * only fell 54,446 instead of the quoted 71,244. The folded span had swallowed
 * five injected rows (4 × `agent-instructions` baseline ≈ 16.2K tokens each +
 * 1 catalog ≈ 676t = 65,577t locally), and the host re-injected the baseline and
 * the catalog straight afterwards (seq 3079 + 3081). Charging those rows to
 * `folded` over-quoted the saving AND under-quoted the cost — the same bytes on
 * both sides of the equation, in opposite directions.
 *
 * The host's triggers, from its own source:
 * - `@deepseek-ai/dsh-agent-instructions/lib/index.js:1322-1328` + `:1369-1390`:
 *   no visible `baseline: true` row matching the workspace identity ⇒ re-inject
 *   the WHOLE baseline. This is NOT our guard's "newest row per scope" rule, so a
 *   fold may legally remove a row the host still treats as the current copy.
 * - `@deepseek-ai/dsh-tool-skill/lib/index.js:956-958`: a visible catalog row's
 *   digest is gone ⇒ re-render the catalog.
 *
 * `reinjectAllowanceOf` / `reinjectWithin` / `reinjectForSpans` therefore charge ONE copy
 * per IDENTITY — the newest row of that identity on the surface, priced through the same
 * `nodePriceOf` as the suffix walk. Two consequences the earlier "max over the span" rule
 * got wrong (a review pass):
 * - folding a SUPERSEDED copy re-injects nothing, so charging it penalized both sides.
 * - two DIFFERENT scopes are two identities: a fold that removes both re-injects BOTH,
 *   and a `Math.max` over the span charged only the larger one (under-quoted the cost).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { foldSpanPricing, reinjectAllowanceOf, reinjectForSpans, reinjectWithin, surfaceSuffixTokens } from '../src/region.ts'
import { appendTurn, createTestSession, longText } from './helpers.ts'

/** The helpers append and return nothing, so the seqs come from the append result. */
function appendUserSeq(session: Session, text: string): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' }).seq
}

function appendAssistantSeq(session: Session, text: string, step: number): number {
  return session.append('assistant/message', {
    turn: 1,
    step,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' }).seq
}

/** One AGENTS.md injection row exactly as the host writes it. */
function appendInstruction(session: Session, marker: string, baseline = true): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: longText(`workspace instructions ${marker}`, 1) }],
    source: { kind: 'agent-instructions', form: 'instructions', ...(baseline ? { baseline: true } : {}), changes: [] },
  }), { surfaceOp: 'append' }).seq
}

/** One skill-catalog injection row. */
function appendCatalog(session: Session): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: longText('<available_skills> catalog', 1) }],
    source: { kind: 'skill-catalog', form: 'catalog' },
  }), { surfaceOp: 'append' }).seq
}

function fixture(id: string): { session: Session; instr: number[]; catalog: number[]; plain: number[] } {
  const session = createTestSession(id)
  appendTurn(session, 1)
  const instr: number[] = []
  const catalog: number[] = []
  const plain: number[] = []
  for (let index = 0; index < 6; index += 1) {
    if (index % 2 === 0) plain.push(appendUserSeq(session, longText('work', index)))
    else plain.push(appendAssistantSeq(session, longText('reply', index), index))
  }
  instr.push(appendInstruction(session, 'copy-A'))
  plain.push(appendUserSeq(session, longText('after-A', 7)))
  instr.push(appendInstruction(session, 'copy-B'))
  catalog.push(appendCatalog(session))
  plain.push(appendUserSeq(session, longText('after-B', 8)))
  plain.push(appendAssistantSeq(session, longText('reply-tail', 9), 9))
  return { session, instr, catalog, plain }
}

// ---------------------------------------------------------------- RA-1
test('RA-1: an injected baseline + catalog inside the span is charged, not saved', () => {
  const { session, instr, catalog } = fixture('ra1-charge')
  const nodes = session.surface.nodes as readonly number[]
  const from = nodes.indexOf(instr[0]!)
  const to = nodes.indexOf(catalog[0]!)
  assert.ok(from >= 0 && to > from, 'both injected rows sit inside the span')
  const suffix = surfaceSuffixTokens(session)
  const pricing = foldSpanPricing(session, instr[0]!, catalog[0]!)
  const rowPrice = (seq: number): number => (suffix[nodes.indexOf(seq)] ?? 0) - (suffix[nodes.indexOf(seq) + 1] ?? 0)

  assert.ok(pricing.reinjectTokens > 0, 'the allowance is non-zero: ' + String(pricing.reinjectTokens))
  assert.equal(pricing.reinjectTokens, rowPrice(instr[1]!) + rowPrice(catalog[0]!),
    'one baseline copy (the newest row, priced) plus one catalog — not a sum of every injected row')
  assert.equal(pricing.foldCostTokens, (suffix[to + 1] ?? 0) + pricing.reinjectTokens,
    'the re-injected bytes sit after the rewrite point, so they belong in the re-prefill')
})

// ---------------------------------------------------------------- RA-2
test('RA-2: a span with no injected row charges nothing (control)', () => {
  const { session, plain } = fixture('ra2-control')
  const pricing = foldSpanPricing(session, plain[0]!, plain[1]!)
  assert.equal(pricing.reinjectTokens, 0, 'ordinary prose carries no re-injection')
  const nodes = session.surface.nodes as readonly number[]
  const suffix = surfaceSuffixTokens(session)
  assert.equal(pricing.foldCostTokens, suffix[nodes.indexOf(plain[1]!) + 1] ?? 0, 'the price is the plain suffix')
})

// ---------------------------------------------------------------- RA-3
test('RA-3: several copies of ONE scope re-inject ONE copy (the newest, not a sum)', () => {
  const { session, instr } = fixture('ra3-one-copy')
  const allowance = reinjectAllowanceOf(session, instr)
  const nodes = session.surface.nodes as readonly number[]
  const suffix = surfaceSuffixTokens(session)
  const priceOf = (seq: number): number => (suffix[nodes.indexOf(seq)] ?? 0) - (suffix[nodes.indexOf(seq) + 1] ?? 0)
  const sum = instr.reduce((total, seq) => total + priceOf(seq), 0)
  assert.ok(allowance < sum, 'not summed: ' + String(allowance) + ' vs ' + String(sum))
  assert.equal(allowance, Math.max(...instr.map(priceOf)), 'one baseline copy, the largest of them')
})

// ---------------------------------------------------------------- RA-4
test('RA-4: capacity carries the allowance; the FLOOR judges REAL rows only (a review pass)', () => {
  const { session, instr, catalog, plain } = fixture('ra4-floor')
  // instr[1] and catalog[0] are ADJACENT injected rows with no real row between them,
  // so the span strips nothing from the working set.
  const base = foldSpanPricing(session, instr[1]!, catalog[0]!)
  // A fold of injected rows touches no working memory. Under the old single-caliber
  // rule the re-injected copy inflated the "kept" figure and could hold the floor up
  // (or down) for a fold that removed nothing real; the capacity figure still counts
  // those bytes — they occupy every later request — but the floor does not.
  assert.equal(base.workingSetTokens, base.workingSetTotal, 'an injected-only fold removes no working memory')
  assert.ok(base.reinjectTokens > 0, 'the allowance is still charged into capacity/cost')
  assert.equal(base.belowFloor, false, 'a floor at the surviving real rows does not refuse an injected-only fold')
  // A real-row fold that pushes the working set under the floor is refused even when
  // the capacity figure looks generous (injected rows are still resident).
  const real = foldSpanPricing(session, plain[0]!, plain[5]!, { floorTokens: base.workingSetTotal - 1 })
  assert.ok(real.spanTokens > 0, 'the span covers real rows')
  assert.ok(real.liveAfterTokens > real.workingSetTokens, 'capacity counts rows the floor ignores')
  assert.equal(real.belowFloor, true, 'a floor the surviving REAL rows miss is a refusal')
})

// ---------------------------------------------------------------- RA-5..RA-7 (an earlier pass)
/** An instruction row carrying the host's OWN dedup identity, at an exact byte size. */
function appendScopedInstruction(session: Session, identity: string, chars: number): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'x'.repeat(chars) }],
    source: {
      kind: 'agent-instructions', form: 'instructions', baseline: true,
      baselineIdentity: identity, changes: [],
    },
  }), { surfaceOp: 'append' }).seq
}

function priceOfSeq(session: Session, seq: number): number {
  const nodes = session.surface.nodes as readonly number[]
  const suffix = surfaceSuffixTokens(session)
  const index = nodes.indexOf(seq)
  return (suffix[index] ?? 0) - (suffix[index + 1] ?? 0)
}

function indexAt(session: Session, seq: number): number {
  return (session.surface.nodes as readonly number[]).indexOf(seq)
}

function scopedFixture(id: string) {
  const session = createTestSession(id)
  appendTurn(session, 1)
  appendUserSeq(session, longText('work 0', 0))
  const copyA = appendScopedInstruction(session, 'scope-A', 4000) // SUPERSEDED copy, larger
  appendUserSeq(session, longText('mid 1', 1))
  const copyB = appendScopedInstruction(session, 'scope-A', 2000) // the CURRENT copy of scope-A
  appendUserSeq(session, longText('mid 2', 2))
  const other = appendScopedInstruction(session, 'scope-B', 3000) // a different scope
  const tail = appendUserSeq(session, longText('tail 3', 3))
  return { session, copyA, copyB, other, tail }
}

test('RA-5: folding a SUPERSEDED copy re-injects nothing; folding the CURRENT copy charges one', () => {
  const { session, copyA, copyB } = scopedFixture('ra5-superseded')
  assert.equal(reinjectAllowanceOf(session, [copyA]), 0,
    'the newest copy of that scope is still on the surface, so the host re-sends nothing')
  assert.equal(reinjectAllowanceOf(session, [copyB]), priceOfSeq(session, copyB),
    'removing the CURRENT copy charges that copy, once')
  assert.equal(reinjectWithin(session, indexAt(session, copyA), indexAt(session, copyB)),
    priceOfSeq(session, copyB), 'the index form reads the same current row (not the larger stale one)')
})

test('RA-6: two different scopes charge BOTH copies (no Math.max collapse)', () => {
  const { session, copyB, other } = scopedFixture('ra6-two-scopes')
  const allowance = reinjectAllowanceOf(session, [copyB, other])
  assert.equal(allowance, priceOfSeq(session, copyB) + priceOfSeq(session, other),
    'each identity re-injects its own copy, so both are charged')
  assert.ok(allowance > Math.max(priceOfSeq(session, copyB), priceOfSeq(session, other)),
    'the old span-wide max under-quoted the cost by one full copy')
})

test('RA-7: a batch charges each identity ONCE and ignores a current row sitting in the gap', () => {
  const { session, copyA, copyB, other, tail } = scopedFixture('ra7-batch')
  const sameScopeTwice = reinjectForSpans(session, [
    { fromIndex: indexAt(session, copyA), toIndex: indexAt(session, copyA) },
    { fromIndex: indexAt(session, copyB), toIndex: indexAt(session, copyB) },
  ])
  assert.equal(sameScopeTwice, priceOfSeq(session, copyB),
    'two spans of one identity re-inject ONE copy, and it is the current one — not the larger stale copy')
  const gapKeepsCurrent = reinjectForSpans(session, [
    { fromIndex: indexAt(session, copyA), toIndex: indexAt(session, copyA) },
    { fromIndex: indexAt(session, tail), toIndex: indexAt(session, tail) },
  ])
  assert.equal(gapKeepsCurrent, 0,
    'the current copy sits in the UNFOLDED gap between the spans, so nothing is re-sent')
  assert.equal(reinjectForSpans(session, [
    { fromIndex: indexAt(session, copyB), toIndex: indexAt(session, copyB) },
    { fromIndex: indexAt(session, other), toIndex: indexAt(session, other) },
  ]), priceOfSeq(session, copyB) + priceOfSeq(session, other),
    'spans that each remove a different identity charge both, once per identity')
})
