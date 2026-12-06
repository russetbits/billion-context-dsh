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

test('T13 (review Major 1) no-carrier [small>=MIN, oversized>budget] merges into ONE whole span — no thin batch1 cold re-read', () => {
  // The pre-fix chunker cut [3000, 90000] into [{3000},{90000}]: apply's batch split then
  // submitted batch1=[3000] (a ~3K reclaim) and left the 90000t item for batch2, cold-re-reading
  // it on the next request — the 877f61cd shape RE-CREATED on the no-carrier path. An item that
  // ALONE exceeds the budget is submitted whole by apply anyway (currentTokens === 0 skips the
  // cut), so chunkItems now absorbs it into the current chunk instead of stranding a thin batch.
  // Restores the pre-chunking atomic behavior for this shape; T2 [40000x3] still chunks (no single
  // item > budget) and every tail test is unaffected (no tail item exceeds the budget).
  const spans = condenseRangesOf([item(0, 1, 10, 3000), item(1, 11, 20, 90000)])
  assert.equal(spans.length, 1) // merged whole — NOT [{3000},{90000}]
  assert.equal(spans[0].tokens, 93000)
  assert.equal(spans[0].endBlock, null)
  assert.deepEqual(spans[0].carriers, [])
  assert.equal(totalOf(spans), 93000) // conserved
  // multi-segment: [3000,90000,3000,90000] collapses to two whole 93000t spans (each submitted
  // whole by apply), not four batches with thin batch1s
  const multi = condenseRangesOf([item(0, 1, 10, 3000), item(1, 11, 20, 90000), item(2, 21, 30, 3000), item(3, 31, 40, 90000)])
  assert.equal(multi.length, 2)
  assert.equal(multi[0].tokens, 93000)
  assert.equal(multi[1].tokens, 93000)
  assert.equal(totalOf(multi), 186000) // conserved
})

// T14–T19: Gemini adversarial review (2026-12-06). The FIRST form of the oversized-item
// absorption was unconditional (`items[chunkTo].tokens > budget`), which broke three shapes
// it was never meant for — a tail's leftover firstBudget swallowed every later item above
// it, consecutive oversized items merged without limit, and a FULL chunk kept absorbing.
// The narrow rule (full split budget AND thin current chunk AND next item over the split cap)
// fixes all of them while T13's single-oversized merge still fires. Each test below is a
// counterexample that was MEASURED broken under the unconditional form.

test('T14 (Gemini Critical) tail firstBudget<split never absorbs — [4300(b1),3000,78000,78000] stays chunked', () => {
  // The old rule absorbed every tail item above the leftover firstBudget=75700: this shape
  // became ONE 159000t span, apply split it back into a thin batch1=[4300] AND the fix was
  // inert (the pre-chunking 877f61cd shape). The narrow rule (full split budget only) leaves
  // the tail chunked, so apply packs batch1=[4300+3000]=7300 and the 78K items stay honest.
  const spans = condenseRangesOf([
    item(0, 1, 10, 4300, 'b1'), item(1, 11, 20, 3000), item(2, 21, 30, 78000), item(3, 31, 40, 78000),
  ])
  assert.equal(spans.length, 4)
  assert.equal(spans[0].endBlock, 'b1')
  assert.deepEqual(spans.map((s) => s.tokens), [4300, 3000, 78000, 78000])
  assert.ok(spans.every((s) => s.tokens <= CONDENSE_BATCH_SPLIT_TOKENS), 'no monster span')
  assert.equal(totalOf(spans), 163300) // conserved
})

test('T15 (Gemini Critical) tail [50000(b1),10000,40000x4] — batch1 keeps its neighbour, no 170K span', () => {
  // remaining=30000: the old rule absorbed every 40000 item (>30000) into ONE 170000t span
  // and stranded batch1=[50000]. The narrow rule leaves firstBudget packing alone:
  // [50000(b1), 10000, 80000, 80000] — apply packs batch1=[50000+10000]=60000.
  const spans = condenseRangesOf([
    item(0, 1, 10, 50000, 'b1'), item(1, 11, 20, 10000),
    item(2, 21, 30, 40000), item(3, 31, 40, 40000), item(4, 41, 50, 40000), item(5, 51, 60, 40000),
  ])
  assert.deepEqual(spans.map((s) => s.tokens), [50000, 10000, 80000, 80000])
  assert.equal(spans[0].endBlock, 'b1')
  assert.ok(spans.every((s) => s.tokens <= CONDENSE_BATCH_SPLIT_TOKENS), 'no monster span')
  assert.equal(totalOf(spans), 220000) // conserved: 50000+10000+4×40000
})

test('T16 (Gemini Critical) no-carrier [90000,90000] stays TWO spans — oversized items are not merged', () => {
  // Two items that EACH exceed the split budget are submitted whole by apply anyway; merging
  // them into ONE 180000t span undid the honest chunking this function exists for (one
  // truncated note over 180K instead of two note-sized batches). The thin-chunk guard blocks
  // the second absorption: after the first 90000 the chunk is ≥90K, far above split/4.
  const spans = condenseRangesOf([item(0, 1, 10, 90000), item(1, 11, 20, 90000)])
  assert.deepEqual(spans.map((s) => s.tokens), [90000, 90000])
  assert.equal(totalOf(spans), 180000) // conserved
})

test('T17 (Gemini Critical) no-carrier [40000,40000,90000] — a FULL chunk never absorbs', () => {
  // The old rule absorbed the 90000 even at chunkTokens===80000 (full): [170000]. The narrow
  // rule needs BOTH a thin chunk (<split/4) AND an item over the split cap, so the full 80000
  // chunk stops and the 90000 stays its own whole span: [80000, 90000].
  const spans = condenseRangesOf([item(0, 1, 10, 40000), item(1, 11, 20, 40000), item(2, 21, 30, 90000)])
  assert.deepEqual(spans.map((s) => s.tokens), [80000, 90000])
  assert.equal(totalOf(spans), 170000) // conserved
})

test('T18 (Gemini Critical) no-carrier [70000,90000] — a near-full chunk never absorbs', () => {
  // 70000 is already close to the split; absorbing the 90000 would make ONE 160000t span.
  // The thin-chunk guard (70000 ≥ split/4) blocks it: [70000, 90000].
  const spans = condenseRangesOf([item(0, 1, 10, 70000), item(1, 11, 20, 90000)])
  assert.deepEqual(spans.map((s) => s.tokens), [70000, 90000])
  assert.equal(totalOf(spans), 160000) // conserved
})

test('T19 (Gemini Critical) no-carrier [3000,90000,90000] — ONE absorption, then stop', () => {
  // The thin first chunk (3000 < split/4) absorbs the first oversized item → [93000], but
  // 93000 ≥ split/4 blocks the second: [93000, 90000], NOT the old rule's [183000]. T13's
  // merge still fires for the single-oversized shape; only the SECOND absorption is stopped.
  const spans = condenseRangesOf([item(0, 1, 10, 3000), item(1, 11, 20, 90000), item(2, 21, 30, 90000)])
  assert.deepEqual(spans.map((s) => s.tokens), [93000, 90000])
  assert.equal(totalOf(spans), 183000) // conserved
})

test('T20 (n1 review) no-carrier [oversized predecessor, normal tail] merges — one submission, not two batches', () => {
  // The oversized predecessor is submitted WHOLE by apply anyway (currentTokens===0 skips
  // the cut), so a normal-sized trailing chunk rides along for free: [90000,3000] → ONE
  // 93000t span instead of batch1=[90000] + batch2=[3000] each paying their own re-prefill.
  // Symmetric to T13 (thin predecessor absorbs an oversized successor). The `last < split/4`
  // guard keeps T16's [90000,90000] apart (two whole spans) and T18's [70000,90000] apart.
  const spans = condenseRangesOf([item(0, 1, 10, 90000), item(1, 11, 20, 3000)])
  assert.equal(spans.length, 1)
  assert.equal(spans[0].tokens, 93000)
  assert.equal(totalOf(spans), 93000) // conserved
})

// T21–T22: Gemini round-2 adversarial review (2026-12-06). The FIRST n1 form (`last < split`)
// merged a near-full tail onto an oversized predecessor, and stacked on BUG-1's absorption it
// reached 2.6× the note ceiling. Both thresholds are now split/4 — only a genuinely thin chunk
// ever rides along. Each test below is a counterexample MEASURED broken under the first form.

test('T21 (Gemini round-2 Critical) n1 never merges a HEALTHY tail — [90000,79000] stays two batches', () => {
  // The first n1 form merged the 79000t tail onto the oversized predecessor: ONE 169000t span
  // (2.11× the note ceiling), with a 1-token cliff — [90000,80000] stayed two batches but
  // [90000,79999] collapsed to 169999. The `last < split/4` guard keeps only a genuinely thin
  // tail riding along; a healthy 40K–79K tail stays its own batch. Reverting to `< split` turns this red.
  const spans = condenseRangesOf([item(0, 1, 10, 90000), item(1, 11, 20, 79000)])
  assert.deepEqual(spans.map((s) => s.tokens), [90000, 79000])
  assert.equal(totalOf(spans), 169000) // conserved
  // cliff: 79999 (one under the split) must behave like 80000 — two batches, no collapse
  const cliff = condenseRangesOf([item(0, 1, 10, 90000), item(1, 11, 20, 79999)])
  assert.deepEqual(cliff.map((s) => s.tokens), [90000, 79999])
})

test('T22 (Gemini round-2 Critical) BUG-1 absorption + n1 never STACK — [39999,90000,79000] stays three honest batches', () => {
  // The first form stacked: BUG-1 absorbed the >80K item into a <40000 predecessor (129999),
  // then n1 merged the 79000 tail onto it → ONE 208999t span (2.61×). Both thresholds are now
  // split/4: BUG-1 needs a <20000 predecessor (39999 fails → no absorption), n1 needs a <20000
  // tail (79000 fails → no merge). Three honest batches. Reverting either threshold turns this
  // red. T13's [3000,90000]→[93000] still fires (3000 < 20000); T20's [90000,3000]→[93000] too.
  const spans = condenseRangesOf([item(0, 1, 10, 39999), item(1, 11, 20, 90000), item(2, 21, 30, 79000)])
  assert.deepEqual(spans.map((s) => s.tokens), [39999, 90000, 79000])
  assert.equal(totalOf(spans), 208999) // conserved
})

test('T23 (SPLIT/4 cliff) BUG-1 absorption boundary — 19999 absorbs an oversized item, 20000 does not', () => {
  // The thin-chunk guard is `chunkTokens < SPLIT/4` (20000), NOT `<=`. One token under the
  // quarter-split absorbs a >80K successor (T13's pattern); one token AT it stays its own
  // batch. A future `<` → `<=` slip turns the second assertion red — measured 2026-12-06.
  const absorbed = condenseRangesOf([item(0, 1, 10, 19999), item(1, 11, 20, 90000)])
  assert.deepEqual(absorbed.map((s) => s.tokens), [109999]) // 19999 < 20000 → rides the 90000 up
  assert.equal(totalOf(absorbed), 109999)
  const apart = condenseRangesOf([item(0, 1, 10, 20000), item(1, 11, 20, 90000)])
  assert.deepEqual(apart.map((s) => s.tokens), [20000, 90000]) // 20000 is NOT < 20000 → stays apart
  assert.equal(totalOf(apart), 110000)
})

test('T24 (SPLIT/4 cliff) n1 merge boundary + the locked maximum stacked span', () => {
  // The n1 guard is `last < SPLIT/4` (20000), NOT `<=`. A thin tail rides an oversized
  // predecessor; a tail AT the quarter-split stays its own batch. Measured 2026-12-06.
  const merged = condenseRangesOf([item(0, 1, 10, 90000), item(1, 11, 20, 19999)])
  assert.deepEqual(merged.map((s) => s.tokens), [109999]) // 19999 < 20000 → rides along
  assert.equal(totalOf(merged), 109999)
  const apart = condenseRangesOf([item(0, 1, 10, 90000), item(1, 11, 20, 20000)])
  assert.deepEqual(apart.map((s) => s.tokens), [90000, 20000]) // 20000 is NOT < 20000 → separate
  assert.equal(totalOf(apart), 110000)
  // Maximum STACKED span from the BUG-1 absorption + n1 merge path on minimal oversized items:
  // a <SPLIT/4 predecessor absorbs a just-over-split item (80001), then n1 merges a <SPLIT/4
  // tail — locked at 19999 + 80001 + 19999 = 119999. Loosening either threshold past a
  // quarter-split lets a healthy item ride along and pushes this over; red then.
  const stacked = condenseRangesOf([item(0, 1, 10, 19999), item(1, 11, 20, 80001), item(2, 21, 30, 19999)])
  assert.deepEqual(stacked.map((s) => s.tokens), [119999])
  assert.equal(totalOf(stacked), 119999)
})
