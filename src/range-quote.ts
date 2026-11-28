/**
 * The range table's printed fold quotes, kept so a landed fold can tell the model
 * how far reality drifted from the number it acted on.
 *
 * WHY THIS EXISTS (live session 2026-11-29, host 0.2.3): the nudge's range table is
 * rendered ONCE per user turn and then sits on the surface unchanged. Its `fold ~N`
 * is `everything after that row's rewrite point`, priced against the surface as it
 * was at turn start. The model then does its work — tool calls, results, edits — and
 * all of that lands AFTER the rewrite point it is about to fold. When it finally
 * calls `compress`, the engine prices the same span against the CURRENT surface and
 * gets a much larger number: measured 6,608t quoted vs 51,102t paid for the same
 * `seq 42138..42177` inside one turn, i.e. a payback the table advertised as ~2
 * requests cost ~6. Both numbers come from the same pricing implementation (rule 3),
 * so this is not a caliber split — it is a stale snapshot presented as a current cost.
 *
 * The engine already KNOWS the true cost at write time (`foldSpanPricing` in
 * condense-apply.ts); it just did not say it. Storing the quote here lets the result
 * line name both numbers. It adds no gate and changes no price: a fold the floor
 * allows still lands, and the model is told what it actually paid for.
 * @module billion-context-dsh/range-quote
 */
import type { Session } from '@deepseek-ai/dsh-session'

/** One row the range table printed, as the model saw it. */
export interface RangeQuote {
  readonly start: number
  readonly end: number
  /** Stored in the LOCAL count caliber. The table row prints `billed()` of this same
   *  value, and the staleness note applies `billed()` again at read time — so the note
   *  and the row the model read are the same number by construction, and a caliber
   *  change in one place cannot split them (rule 12: one printed caliber). */
  readonly foldCostTokens: number
}

interface QuoteSnapshot {
  readonly atSeq: number
  readonly quotes: readonly RangeQuote[]
}

const lastTableQuotes = new WeakMap<Session, QuoteSnapshot>()

/**
 * Stamp the rows a table render just printed. Called from `rangeTable` so there is
 * exactly one producer; an empty render clears the table (a surface with no offered
 * row must not leave stale quotes behind for the next fold to "match").
 */
export function rememberRangeQuotes(session: Session, quotes: readonly RangeQuote[], atSeq: number): void {
  if (quotes.length === 0) {
    lastTableQuotes.delete(session)
    return
  }
  lastTableQuotes.set(session, { atSeq, quotes })
}

/** The printed quote for the span the model actually folded, or `undefined`. */
export function quoteForFold(session: Session, start: number, end: number): RangeQuote | undefined {
  const snapshot = lastTableQuotes.get(session)
  if (snapshot === undefined) return undefined
  const exact = snapshot.quotes.find((q) => q.start === start && q.end === end)
  if (exact !== undefined) return exact
  // A content call may name boundaries the row did not (a model rounding a seq, or a
  // condense election folding a prefix that spans several rows). Fall back to the row
  // that CONTAINS the folded span — its rewrite point is the closest one the model read.
  // Nothing looser: a span outside every row must report no quote rather than borrow the
  // nearest one, or the staleness line would state a number nobody was shown.
  return snapshot.quotes.find((q) => q.start <= start && q.end >= end)
}

/**
 * When the fold paid materially more than the row advertised, name both numbers.
 *
 * Two guards keep this from becoming noise. A fixed multiple alone would fire on a
 * row quoted at a few hundred tokens (2× of 300 is nothing), so the absolute floor
 * is what makes the line mean "this was expensive", not "the ratio moved". And the
 * line only ever STATES numbers — it does not gate, does not re-decide, and does not
 * restate advice: the an earlier pass verdict already ruled that a payback-shaped threshold
 * is a mis-scaled proxy, so correcting a stale quote must not smuggle a new gate in.
 */
export function quoteStalenessNote(
  quote: RangeQuote | undefined,
  paidFoldCostTokens: number,
  billed: (tokens: number) => number,
): string | null {
  if (quote === undefined || quote.foldCostTokens <= 0) return null
  const quoted = billed(quote.foldCostTokens)
  if (quoted >= paidFoldCostTokens) return null
  if (paidFoldCostTokens < STALENESS_MIN_PAID_TOKENS) return null
  if (paidFoldCostTokens < quoted * STALENESS_MIN_RATIO) return null
  return `\n  Quote staleness: the range table you read this turn from advertised ~${quoted.toLocaleString('en-US')}t for this span; folding it now re-read ~${paidFoldCostTokens.toLocaleString('en-US')}t, because everything you did AFTER that table was rendered sits past the rewrite point and is re-read by this fold. The table is priced at turn start and does not update mid-turn.`
}

/** Absolute floor below which a drift is not worth a line (noise suppression). */
export const STALENESS_MIN_PAID_TOKENS = 8000
/** Multiple of the printed quote required before the line appears. */
export const STALENESS_MIN_RATIO = 2
