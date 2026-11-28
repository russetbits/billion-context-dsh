import { test } from "node:test"
import assert from "node:assert/strict"
import type { Session } from "@deepseek-ai/dsh-session"
import { lastFoldBillOf, lastRequestBreakdown, recordFoldOutcome, recordPendingFoldQuote, setCalibrationRoute } from "../src/usage.ts"

/**
 * The fold-bill loop is deliberately dumb — one quote, one answer, both stored raw.
 * What the fixture must exercise is the JOIN, because that is where a wrong pairing
 * would quietly poison the printed figure: which usage row is allowed to answer a quote.
 */
function makeSession(rows: Array<{ seq: number; input: number; cache: number }>) {
  const events = new Map<number, unknown>()
  for (const r of rows) {
    events.set(r.seq, {
      seq: r.seq,
      type: "assistant/message",
      data: { usage: { inputTokens: r.input, cacheReadTokens: r.cache } },
    })
  }
  const session = {
    surface: { nodes: rows.map(r => r.seq) },
    eventAt: (seq: number) => events.get(seq),
    snapshotEvents: () => [...events.values()],
    addRow: (seq: number, input: number, cache: number) => {
      events.set(seq, { seq, type: "assistant/message", data: { usage: { inputTokens: input, cacheReadTokens: cache } } })
      ;(session.surface as unknown as { nodes: number[] }).nodes = [...events.keys()]
    },
  } as unknown as Session & { addRow: (seq: number, input: number, cache: number) => void }
  return session
}

test("the breakdown splits the billed prompt the way the usage panel does", () => {
  const session = makeSession([{ seq: 10, input: 5_000, cache: 90_000 }, { seq: 12, input: 6_000, cache: 95_000 }])
  const b = lastRequestBreakdown(session)
  assert.deepEqual(b, { uncached: 6_000, cached: 95_000, prompt: 101_000, seq: 12 })
})

test("a fold quote is answered by the first billed row AFTER it, and only once", () => {
  const session = makeSession([{ seq: 10, input: 5_000, cache: 90_000 }, { seq: 12, input: 6_000, cache: 95_000 }])
  recordPendingFoldQuote(session, 40_000)

  // The newest existing row is at/before the fold's seq: it belongs to an earlier
  // request. Answering the quote with it would bill a fold that had not happened yet
  // (the an earlier pass/13 forgery class, applied to the fold side).
  recordFoldOutcome(session, 12, { uncached: 6_000, cached: 95_000, prompt: 101_000 })
  assert.equal(lastFoldBillOf(session), undefined)

  session.addRow(14, 11_000, 40_000)
  recordFoldOutcome(session, 14, { uncached: 11_000, cached: 40_000, prompt: 51_000 })
  const bill = lastFoldBillOf(session)
  assert.ok(bill !== undefined)
  assert.deepEqual(bill, { quote: 40_000, billed: 11_000, cached: 40_000, prompt: 51_000 })

  // The quote is consumed: a second fold before any request cannot stack onto this bill,
  // and a later row without a new quote answers nothing.
  session.addRow(16, 900, 52_000)
  recordFoldOutcome(session, 16, { uncached: 900, cached: 52_000, prompt: 52_900 })
  assert.equal(lastFoldBillOf(session)?.billed, 11_000)

  // A fresh fold stamps a fresh quote, and the newest bill is the one displayed.
  recordPendingFoldQuote(session, 25_000)
  session.addRow(18, 25_000, 0)
  recordFoldOutcome(session, 18, { uncached: 25_000, cached: 0, prompt: 25_000 })
  assert.deepEqual(lastFoldBillOf(session), { quote: 25_000, billed: 25_000, cached: 0, prompt: 25_000 })
})

test("a quote of zero is not stamped, so a free rewrite never answers with a bogus pair", () => {
  const session = makeSession([{ seq: 10, input: 1_000, cache: 20_000 }])
  recordPendingFoldQuote(session, 0)
  session.addRow(12, 3_000, 20_000)
  recordFoldOutcome(session, 12, { uncached: 3_000, cached: 20_000, prompt: 23_000 })
  assert.equal(lastFoldBillOf(session), undefined)
})

test("a provider switch drops the fold bill — the cache behavior was the previous route's", () => {
  const session = makeSession([{ seq: 10, input: 1_000, cache: 20_000 }])
  setCalibrationRoute(session, "openai/first")
  recordPendingFoldQuote(session, 30_000)
  session.addRow(12, 12_000, 30_000)
  recordFoldOutcome(session, 12, { uncached: 12_000, cached: 30_000, prompt: 42_000 })
  assert.equal(lastFoldBillOf(session)?.billed, 12_000)
  setCalibrationRoute(session, "openai/second")
  assert.equal(lastFoldBillOf(session), undefined)
})
