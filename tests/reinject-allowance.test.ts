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
 * `reinjectAllowanceOf` therefore charges ONE baseline (max, not sum) plus ONE
 * catalog, priced through the same `nodePriceOf` as the suffix walk.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { foldSpanPricing, reinjectAllowanceOf, surfaceSuffixTokens } from '../src/region.ts'
import { appendTurn, longText } from './helpers.ts'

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
      provider: 'test-provider',
      model: 'test-model',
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
  const session = Session.create(id)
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
test('RA-3: several baseline rows still re-inject ONE copy (max, not sum)', () => {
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
test('RA-4: the floor is judged against the REAL post-fold size, allowance included', () => {
  const { session, instr, catalog } = fixture('ra4-floor')
  const total = surfaceSuffixTokens(session)[0] ?? 0
  const base = foldSpanPricing(session, instr[0]!, catalog[0]!)
  const naiveLive = Math.max(0, total - base.spanTokens)
  assert.ok(base.liveAfterTokens > naiveLive, 'liveAfter carries the allowance: '
    + String(base.liveAfterTokens) + ' > ' + String(naiveLive))
  // A floor the NAIVE number meets must still refuse: the re-injected copy keeps
  // the surface bigger than `total − spanTokens` claims, so the fold that looks
  // safe is the one that strands the working set.
  const flagged = foldSpanPricing(session, instr[0]!, catalog[0]!, { floorTokens: base.liveAfterTokens + 1 })
  assert.equal(flagged.belowFloor, true, 'a floor just above the real post-fold size is a refusal')
  const safe = foldSpanPricing(session, instr[0]!, catalog[0]!, { floorTokens: base.liveAfterTokens })
  assert.equal(safe.belowFloor, false, 'a floor the real post-fold size meets is not a refusal')
})
