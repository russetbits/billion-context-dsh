/**
 * Condense thin-batch regression (live session 877f61cd, 2026-12-06).
 *
 * The bug: an oversized tail behind the last carrier was submitted as ONE span.
 * The M-1 batch split then isolated the thin carrier distill as batch 1 — a ~4.3K
 * reclaim that re-prefilled the whole ~190K tail (the next request billed 332,230t
 * uncached). `condenseRangesOf` now chunks the tail at ITEM boundaries into
 * note-sized spans (`chunkItems`), sizes the first chunk to leave room for the
 * distill span WITHOUT stranding a sub-minimum fragment (review counterexample:
 * main=79000, tail=[2000,2000,40000]), and chunks the no-carrier path too so a
 * >80K pure-gap prefix gets honest batches instead of one whole span behind a
 * truncated note.
 *
 * These tests pin `condenseRangesOf` directly — it is the single function that
 * turns an elected timeline into the spans `applyCompression` receives, so its
 * chunking IS the thin-batch fix. `CondenseTimelineItem` is module-private; the
 * test feeds structural literals (tests are outside tsc) and reads only
 * index/start/end/tokens/block.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { condenseRangesOf } from '../src/condense-elect.ts'
import { CONDENSE_BATCH_SPLIT_TOKENS } from '../src/condense-note.ts'

type Item = { index: number; start: number; end: number; tokens: number; block: string | null }
const item = (index: number, start: number, end: number, tokens: number, block: string | null = null): Item =>
  ({ index, start, end, tokens, block })

const totalOf = (spans: ReadonlyArray<{ tokens: number }>): number => spans.reduce((t, s) => t + s.tokens, 0)

test('T1 no carrier under budget collapses to ONE span', () => {
  const spans = condenseRangesOf([item(0, 1, 10, 30000), item(1, 11, 20, 20000)])
  assert.equal(spans.length, 1)
  assert.equal(spans[0].start, 1)
  assert.equal(spans[0].end, 20)
  assert.equal(spans[0].tokens, 50000)
  assert.equal(spans[0].endBlock, null)
  assert.deepEqual(spans[0].carriers, [])
})

test('T2 no carrier over budget chunks at item boundaries, each ≤ split', () => {
  const spans = condenseRangesOf([item(0, 1, 10, 40000), item(1, 11, 20, 40000), item(2, 21, 30, 40000)])
  assert.equal(spans.length, 2)
  assert.equal(spans[0].tokens, 80000) // item0 + item1 fill the first chunk exactly
  assert.equal(spans[1].tokens, 40000) // item2 alone
  for (const s of spans) assert.ok(s.tokens <= CONDENSE_BATCH_SPLIT_TOKENS, 'every chunk stays within the split budget')
  assert.equal(totalOf(spans), 120000) // conserved
})

test('T3 budget counterexample: main=79000 tail=[2000,2000,40000] strands NO fragment', () => {
  const spans = condenseRangesOf([
    item(0, 1, 10, 79000, 'b1'),
    item(1, 11, 20, 2000), item(2, 21, 30, 2000), item(3, 31, 40, 40000),
  ])
  assert.equal(spans.length, 2)
  assert.equal(spans[0].endBlock, 'b1') // the main distill span keeps its block arm
  assert.equal(spans[0].tokens, 79000)
  // remaining = 80000 − 79000 = 1000 < MIN_CONDENSE_SPAN_TOKENS (≈2572), so the
  // first-chunk budget falls back to the FULL split and the whole tail packs into
  // ONE chunk — the old leftover sizing would have isolated a 2000t fragment.
  assert.equal(spans[1].tokens, 44000)
  assert.ok(spans[1].tokens <= CONDENSE_BATCH_SPLIT_TOKENS)
})

test('T3b budget positive: leftover room sizes the first tail chunk', () => {
  const spans = condenseRangesOf([
    item(0, 1, 10, 50000, 'b1'),
    item(1, 11, 20, 10000), item(2, 21, 30, 30000),
  ])
  assert.equal(spans.length, 3) // main + first chunk (sized to remaining) + rest
  assert.equal(spans[0].tokens, 50000)
  // remaining = 30000 ≥ MIN and item1 (10000) fits beside it ⇒ firstBudget=30000,
  // which packs item1 only (adding item2 would overshoot to 40000).
  assert.equal(spans[1].tokens, 10000)
  assert.equal(spans[2].tokens, 30000)
})

test('T4 single oversized item stays whole — no split INSIDE one item', () => {
  const noCarrier = condenseRangesOf([item(0, 1, 10, 100000)])
  assert.equal(noCarrier.length, 1)
  assert.equal(noCarrier[0].tokens, 100000)

  // tail item larger than any budget cannot be split at item boundaries; it stays whole.
  const withCarrier = condenseRangesOf([item(0, 1, 10, 50000, 'b1'), item(1, 11, 20, 90000)])
  assert.equal(withCarrier.length, 2)
  assert.equal(withCarrier[1].tokens, 90000)
})

test('T5 carrier + multi-item tail over budget chunks within split', () => {
  const spans = condenseRangesOf([
    item(0, 1, 10, 30000, 'b1'),
    item(1, 11, 20, 40000), item(2, 21, 30, 40000), item(3, 31, 40, 40000),
  ])
  assert.equal(spans.length, 3)
  assert.equal(spans[0].endBlock, 'b1')
  // remaining = 50000 packs item1 (40000); item2+item3 = 80000 fill chunk 2.
  assert.equal(spans[1].tokens, 40000)
  assert.equal(spans[2].tokens, 80000)
  for (const s of spans.slice(1)) assert.ok(s.tokens <= CONDENSE_BATCH_SPLIT_TOKENS)
  assert.equal(totalOf(spans), 150000) // conserved: main + tail
})

test('T6 (M1 regression) no-carrier sub-minimum first item is absorbed — batch1 clears the kernel floor', () => {
  // [500t, 90000t] pure-gap prefix: naive chunking split into batch1=[500t], which the
  // kernel's minCompressRange pre-check (src/kernel/compress.ts) hard-refuses — a
  // block-boundary-free range under the floor kills the WHOLE compress call. The
  // sub-minimum first chunk must absorb its neighbour even past the budget.
  const spans = condenseRangesOf([item(0, 1, 10, 500), item(1, 11, 20, 90000)])
  assert.equal(spans.length, 1)
  assert.equal(spans[0].tokens, 90500) // the 500t item is absorbed into the 90000t chunk
  assert.ok(spans[0].tokens > CONDENSE_BATCH_SPLIT_TOKENS, 'an absorbed chunk may exceed the split budget — apply batch split submits a single span whole')
})

test('T7 (M2 regression) tiny tail item does not strand a sub-minimum fragment', () => {
  // [main 3000(b1), 100t, 90000t]: the 100t item must not become a lone chunk below
  // MIN_CONDENSE_SPAN_TOKENS — it absorbs its neighbour. The thin-distill batch1 this
  // shape still yields is a pre-existing economic limit of a tiny item sandwiched in a
  // huge tail (NOT a regression: the kernel does not refuse it, batch1 carries b1).
  const spans = condenseRangesOf([item(0, 1, 10, 3000, 'b1'), item(1, 11, 20, 100), item(2, 21, 30, 90000)])
  assert.equal(spans.length, 2)
  assert.equal(spans[0].endBlock, 'b1')
  assert.equal(spans[0].tokens, 3000)
  assert.equal(spans[1].tokens, 90100) // the 100t fragment is gone — absorbed into 90000t
})

test('T8 sub-minimum absorption collapses a small prefix to ONE chunk', () => {
  // total 1200 < MIN: both items absorb together into a single chunk (no spurious split).
  const spans = condenseRangesOf([item(0, 1, 10, 500), item(1, 11, 20, 700)])
  assert.equal(spans.length, 1)
  assert.equal(spans[0].tokens, 1200)
})

test('T9 (review A) no-carrier [80000, tiny] merges the trailing sub-minimum batch — no dead advisory', () => {
  // [80000t, 100t]: without the trailing merge this split into batch2=[100t], a
  // sub-minimum advisory batch the capacity gate would refuse on the next condense —
  // a dead loop. The trailing chunk merges back so ONE oversized span submits whole.
  const spans = condenseRangesOf([item(0, 1, 10, 80000), item(1, 11, 20, 100)])
  assert.equal(spans.length, 1)
  assert.equal(spans[0].tokens, 80100)
})

test('T10 (review M2) firstBudget falls back to full budget when the tail cannot fill a minimum chunk inside remaining', () => {
  // main=77000(b1), remaining=3000. The smallest tail prefix clearing MIN is 2000+5000=7000
  // > remaining, so sizing the first chunk to 3000 would strand a fragment — the MIN-absorbing
  // chunker overshoots to 7000 and apply splits a thin batch2. Falling back to the full budget
  // packs the tail densely: [main(77000), 77000, 4000] — no 7000t sliver.
  const spans = condenseRangesOf([
    item(0, 1, 10, 77000, 'b1'),
    item(1, 11, 20, 2000), item(2, 21, 30, 5000), item(3, 31, 40, 70000), item(4, 41, 50, 4000),
  ])
  assert.equal(spans.length, 3)
  assert.equal(spans[0].endBlock, 'b1')
  assert.equal(spans[0].tokens, 77000)
  assert.equal(spans[1].tokens, 77000) // firstBudget=full: 2000+5000+70000 pack into one chunk
  assert.equal(spans[2].tokens, 4000)
})

test('T11 (review M1.1, KNOWN LIMIT) with-carrier [main80000(b1), tiny tail] strands a sub-minimum batch2 — pre-existing, not a regression', () => {
  // main=80000(b1) is itself a legal batch1; the tail=[100] becomes batch2=[100t], below MIN
  // so the capacity gate would refuse it on the next condense (a dead advisory). PRE-EXISTING:
  // the old code's tail was ONE 100t span with the same dead batch2. The trailing merge only
  // fires INSIDE chunkItems (no-carrier / multi-chunk tails); a single tiny tail item after a
  // carrier cannot merge back (the main span keeps its endBlock). Pinned to record the known
  // limit and catch accidental change — NOT asserting it is correct.
  const spans = condenseRangesOf([item(0, 1, 10, 80000, 'b1'), item(1, 11, 20, 100)])
  assert.equal(spans.length, 2)
  assert.equal(spans[0].endBlock, 'b1')
  assert.equal(spans[0].tokens, 80000)
  assert.equal(spans[1].tokens, 100) // < MIN: dead batch2 (known limit)
  assert.equal(totalOf(spans), 80100) // conserved
})

test('T12 (review M1.2, KNOWN LIMIT) thin main + [tiny, huge] tail — MIN absorption packs the tail but batch1 stays sub-minimum', () => {
  // main=2000(b1) < MIN. The MIN-absorbing chunker folds tail=[2000,90000] into ONE 92000t
  // chunk (no fragment), so apply splits batch1=[main(2000)] / batch2=[92000]. batch1=2000 is
  // below MIN — but this MATCHES the old code (its tail was ONE 92000t span, same batch1). A
  // larger main would let main+chunk clear MIN; with a sub-minimum main there is no legal
  // batch1 without merging the carrier's endBlock away. Pre-existing economic limit, pinned.
  const spans = condenseRangesOf([item(0, 1, 10, 2000, 'b1'), item(1, 11, 20, 2000), item(2, 21, 30, 90000)])
  assert.equal(spans.length, 2)
  assert.equal(spans[0].endBlock, 'b1')
  assert.equal(spans[0].tokens, 2000) // < MIN: thin batch1 (known limit, same as old code)
  assert.equal(spans[1].tokens, 92000) // MIN absorption packed 2000+90000, no fragment
  assert.equal(totalOf(spans), 94000) // conserved
})