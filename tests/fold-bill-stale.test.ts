/**
 * A full-miss fold bill (cached === 0) is a fact about the surface AS IT WAS.
 * The next fold rewrites that surface, so the stale sample must stop reading as
 * a live warning about the NEW fold — a live session (2026-12-08) read it as a
 * coin-flip prior and wrote a wrong prediction branch for its own fold.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import type { Session } from '@deepseek-ai/dsh-agent'

import { foldBillPhrase, recordFoldOutcome, recordPendingFoldQuote, setCalibrationRoute } from '../src/usage.ts'

function sessionOf(): Session {
  return { surface: { nodes: [10] }, snapshotEvents: () => [], id: 's-stale' } as unknown as Session
}

test('STALE-1: a fresh full-miss bill reads as a live exclusion fact', () => {
  const session = sessionOf()
  recordPendingFoldQuote(session, 56_135)
  recordFoldOutcome(session, 99, { uncached: 167_185, cached: 0, prompt: 167_185 })
  const phrase = foldBillPhrase(session)
  assert.match(phrase, /The previous fold/)
  assert.match(phrase, /NOTHING reused/)
  assert.doesNotMatch(phrase, /historical note only/)
})

test('STALE-2: the same sample after the NEXT fold quote is demoted to history', () => {
  const session = sessionOf()
  recordPendingFoldQuote(session, 56_135)
  recordFoldOutcome(session, 99, { uncached: 167_185, cached: 0, prompt: 167_185 })
  // A new fold is about to be quoted: the surface it will rewrite is the one the
  // stale bill described, so the sample must not read as a live warning anymore.
  recordPendingFoldQuote(session, 7_758)
  const phrase = foldBillPhrase(session)
  assert.match(phrase, /An earlier fold/)
  assert.match(phrase, /historical note only/)
  assert.match(phrase, /does not predict this fold's price/)
  assert.doesNotMatch(phrase, /^ The previous fold/)
})

test('STALE-3: a healthy (cached > 0) sample is never demoted', () => {
  const session = sessionOf()
  recordPendingFoldQuote(session, 50_000)
  recordFoldOutcome(session, 99, { uncached: 20_000, cached: 100_000, prompt: 120_000 })
  recordPendingFoldQuote(session, 7_758)
  const phrase = foldBillPhrase(session)
  assert.match(phrase, /The previous fold/)
  assert.match(phrase, /reused ~100,000t/)
  assert.doesNotMatch(phrase, /historical note only/)
})

test('STALE-4: the demotion clears once the new fold\u2019s own bill answers', () => {
  const session = sessionOf()
  recordPendingFoldQuote(session, 56_135)
  recordFoldOutcome(session, 99, { uncached: 167_185, cached: 0, prompt: 167_185 })
  recordPendingFoldQuote(session, 7_758)
  recordFoldOutcome(session, 120, { uncached: 100_000, cached: 8_000, prompt: 108_000 })
  // The stale sample was REPLACED by the new bill; the flag must be gone.
  const phrase = foldBillPhrase(session)
  assert.match(phrase, /The previous fold/)
  assert.match(phrase, /reused ~8,000t/)
  assert.doesNotMatch(phrase, /historical note only/)
})

test('STALE-5: a route change clears the stale flag with the sample', () => {
  const session = sessionOf()
  setCalibrationRoute(session, 'route-a')
  recordPendingFoldQuote(session, 56_135)
  recordFoldOutcome(session, 99, { uncached: 167_185, cached: 0, prompt: 167_185 })
  recordPendingFoldQuote(session, 7_758)
  setCalibrationRoute(session, 'route-b')
  assert.equal(foldBillPhrase(session), '')
})

/**
 * The two numbers in this sentence live in TWO calibers, and only one converts.
 *
 * `quote` is recorded from a LOCAL estimate (`recordPendingFoldQuote`), so a caller
 * printing in provider-est must convert it. `billed` arrives as `uncached` — the
 * provider's own charge — and converting it again double-scales the only number in
 * the sentence that was measured. Live evidence: acp_status read
 * `quoted ~2414t, actually billed ~223994t` on a 111,997-token prompt because the
 * handler multiplied a real bill by the ×2.00 display ratio.
 */
test('STALE-6: only the local quote converts; the provider bill prints as charged', () => {
  const session = sessionOf()
  recordPendingFoldQuote(session, 1_207)
  recordFoldOutcome(session, 99, { uncached: 111_997, cached: 0, prompt: 111_997 })
  const plain = foldBillPhrase(session)
  assert.match(plain, /quoted ~1,207t/)
  assert.match(plain, /billed ~111,997t/)
  // A provider-est caller scales the quote to 2,414 — and must leave the bill alone.
  const converted = foldBillPhrase(session, (tokens) => Math.round(tokens * 2))
  assert.match(converted, /quoted ~2,414t/)
  assert.match(converted, /billed ~111,997t/)
  assert.doesNotMatch(converted, /billed ~223,994t/)
})
