/**
 * RANGE-QUOTE-1..6 — a quote the range table PRINTS must be recoverable at fold time and a
 * stale one named in the result; a table that prints no cost must remember none.
 *
 * Why this exists: the range table is rendered ONCE per user turn and then sits on the
 * surface unchanged. Its `fold ~N` is priced against the surface at turn start. The model
 * then makes tool calls, all of which land AFTER the rewrite point it is about to fold,
 * and `compress` prices against the CURRENT surface at write time. Measured 2026-11-29 on
 * the live host: the same span was advertised as ~6,608t and paid ~51,102t inside one
 * turn — a payback the table sold as ~2 requests cost ~6. Both numbers come from one
 * pricing implementation, so this is not a unit split; it is a stale snapshot presented as
 * a current cost, and the engine has always known better at write time.
 *
 * The fix is information, not a gate (the an earlier pass verdict ruled a payback-shaped
 * threshold a mis-scaled proxy off by 50–500x, so this must not smuggle a decision rule
 * back in). These tests pin the three things that could silently break it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Session } from '@deepseek-ai/dsh-session'
import {
  quoteForFold,
  quoteStalenessNote,
  rememberRangeQuotes,
  STALENESS_MIN_PAID_TOKENS,
  STALENESS_MIN_RATIO,
} from '../src/range-quote.ts'
import { rangeTable } from '../src/nudge.ts'
import { buildTextSession, wholeSurfaceRangeView } from './helpers.ts'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')
const billed = (n: number) => n

test('RANGE-QUOTE-1: an exact row match is what the model acted on', () => {
  const session = Session.create('rq-1')
  rememberRangeQuotes(session, [
    { start: 100, end: 140, foldCostTokens: 6608 },
    { start: 200, end: 240, foldCostTokens: 36868 },
  ], 300)
  assert.deepEqual(quoteForFold(session, 100, 140), { start: 100, end: 140, foldCostTokens: 6608 })
  assert.equal(quoteForFold(session, 50, 60), undefined, 'a span outside every row borrows nothing')
  assert.equal(quoteForFold(session, 141, 199), undefined, 'a span sitting in the GAP between two rows borrows neither')
  assert.equal(quoteForFold(Session.create('never-rendered'), 1, 2), undefined, 'no table rendered → no quote, never a guess')
})

test('RANGE-QUOTE-2: a span the rows did not name still matches the row that contains it', () => {
  // `content` boundaries are written by the model (it rounds seqs) and a `condense`
  // election folds a prefix that spans several rows. Falling back to the containing row
  // prices the drift against the rewrite point the model actually read.
  const session = Session.create('rq-2')
  rememberRangeQuotes(session, [{ start: 100, end: 200, foldCostTokens: 5000 }], 400)
  assert.deepEqual(quoteForFold(session, 120, 180), { start: 100, end: 200, foldCostTokens: 5000 })
})

test('RANGE-QUOTE-3: re-rendering replaces the quotes; an empty render clears them', () => {
  // The failure this guards: a stamp that survives into the next turn would let a fold
  // "match" a row the model never saw this turn — a confidently wrong staleness number.
  const session = Session.create('rq-3')
  rememberRangeQuotes(session, [{ start: 10, end: 20, foldCostTokens: 900 }], 50)
  assert.ok(quoteForFold(session, 10, 20))
  rememberRangeQuotes(session, [{ start: 90, end: 99, foldCostTokens: 100 }], 80)
  assert.equal(quoteForFold(session, 10, 20), undefined, 'the latest table render wins')
  rememberRangeQuotes(session, [], 90)
  assert.equal(quoteForFold(session, 90, 99), undefined, 'an empty table leaves no stale row behind')
})

test('RANGE-QUOTE-4: the note fires only on drift that is both proportionally and absolutely significant', () => {
  const quote = { start: 1, end: 2, foldCostTokens: 6608 }
  assert.equal(quoteStalenessNote(quote, 7000, billed), null, 'under the absolute floor: noise, not news')
  assert.equal(quoteStalenessNote(quote, 12000, billed), null, `${STALENESS_MIN_RATIO}× not crossed yet`)
  assert.equal(quoteStalenessNote(quote, 6000, billed), null, 'paid BELOW the quote is not staleness')
  assert.equal(quoteStalenessNote(undefined, 99999, billed), null, 'no quote → no claim')
  const line = quoteStalenessNote(quote, 51102, billed)
  assert.ok(line !== null, 'a 7.7× drift must be reported')
  assert.ok(line.includes('6,608') && line.includes('51,102'), 'the line must name both numbers verbatim')
  assert.ok(line.includes('turn start'), 'and say why they differ')
  assert.ok(!/\brefus|reject|cannot\b/i.test(line), 'it states a number; it must not decide or refuse')
})

test('RANGE-QUOTE-5: the wiring is real, not a module nothing calls', () => {
  // Same class as the param-text guard: a helper nobody imports is a clean typecheck and
  // a feature that does not exist. If either half is deleted, the drift becomes invisible
  // again while every test in this file stays green.
  const nudge = read('src/nudge.ts')
  const apply = read('src/condense-apply.ts')
  assert.ok(nudge.includes('rememberRangeQuotes('), 'the table must stamp what it printed')
  assert.ok(apply.includes('quoteForFold('), 'the fold result must read the stamp back')
  // TWO call sites, not one: `content` and `condense` build their result lines
  // separately, so a wiring that covers only one of them still leaves the other path
  // quoting a stale turn-start figure. A bare `includes(...)` passed while the whole
  // `content` path was stubbed out in mutation testing — hence the count.
  const callSites = (apply.match(/quoteStalenessNote\(/g) ?? []).length
  assert.ok(callSites >= 2, `both fold paths must name the drift; found ${callSites} call site(s)`)
})

test('RANGE-QUOTE-6: a table that prints no cost remembers no quote', () => {
  // an earlier pass deleted the `fold ~` / `payback` columns from the DEFAULT template. If the
  // table kept stamping, the fold result would compare the real cost against a price that
  // was never shown to anyone — strictly worse than printing nothing, because it looks like
  // evidence. The stamp must therefore follow the print, not the computation.
  const session = buildTextSession(12)
  const table = rangeTable(session, wholeSurfaceRangeView(session))
  assert.doesNotMatch(table, /fold ~/, 'the default row prints no cost column')
  assert.equal(quoteForFold(session, 1, 7), undefined,
    'nothing was printed, so nothing may be quoted back at the fold')
})
