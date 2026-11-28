/**
 * COPY-T-2: the distill-budget refusal must name the arithmetic it actually checked,
 * and its stated 300t floor must be the constant the code really uses.
 *
 * The wording this guards against shipped in a live session and cost the model a full
 * rewrite of a note that was fine: the refusal printed a 300t ceiling next to a "~120t
 * minimum a distill needs", which contradicts itself (300 > 120) and describes a number
 * the code never compares. Fixed in commit `a7b7b96` — but only by a code comment. A
 * comment is not a gate: nothing stopped the same sentence family from coming back, and
 * the constant `Math.max(300, …)` can drift away from the "floor 300t" the copy promises
 * the model. So the sentence shape is pinned here, not the narrative.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const APPLY = readFileSync(fileURLToPath(new URL('../src/condense-apply.ts', import.meta.url)), 'utf8')

/** The absolute ceiling floor the code actually applies (`Math.max(<n>, Math.floor(base * ratio))`). */
const codeFloor = Number(APPLY.match(/Math\.max\((\d+),\s*Math\.floor\(base \* ratio\)\)/)?.[1])

/** The rejection line the model sees when the cut left nothing usable (the 700-char window spans its continuation). */
const rejection = APPLY.match(/seqs \$\{item\.startSeq\}\.\.\$\{item\.endSeq\} REJECTED[\s\S]{0,700}/)?.[0]

/** The truncation notice the model sees when a note was cut but still usable. */
const truncationNotice = APPLY.match(/distill note for seqs \$\{item\.startSeq\}\.\.\$\{item\.endSeq\}[\s\S]{0,500}/)?.[0]

test('COPY-T-2: the rejection line states the ceiling, the source sum, the ratio and the surviving size', () => {
  assert.ok(rejection, 'the distill-budget rejection line is gone from condense-apply.ts')
  for (const fragment of [
    '~${ceiling}t',
    'source summaries Σ ~${base}t',
    '× ${ratio}',
    '~${cutTokens}t',
  ]) {
    assert.ok(rejection.includes(fragment), `the rejection copy no longer names ${fragment}`)
  }
  // The two numbers the decision rests on must be distinct roles, not one number twice.
  assert.ok(
    /would leave only ~\$\{cutTokens\}t/.test(rejection),
    'the rejection must say what the cut left behind, not just what the budget was',
  )
})

test('COPY-T-2: the self-contradicting "minimum a distill needs" phrasing stays gone from the model-visible copy', () => {
  const copy = [rejection, truncationNotice].filter(Boolean).join('\n')
  assert.ok(rejection && truncationNotice, 'either distill-budget copy line is gone from condense-apply.ts')
  // Scoped to the two emitted strings on purpose: the comment above them quotes the old
  // sentence to explain why it must not come back, and that citation is the point.
  assert.doesNotMatch(copy, /minimum a distill needs/, 'a refusal may only name arithmetic it checked — this phrase names a 120t minimum the code never compares')
  assert.doesNotMatch(copy, /\b120t\b/, 'the old copy printed a 300t ceiling beside a 120t minimum; 120 is not a number in this code path')
  assert.doesNotMatch(copy, /the distill budget for this span is/, 'the old sentence asserted a budget and a minimum in the same breath without naming the note size')
})

test('COPY-T-2: the copy\'s "floor 300t" is the constant the code actually clamps to', () => {
  assert.ok(Number.isFinite(codeFloor), 'the ceiling clamp lost its absolute floor — the copy can no longer name a number')
  assert.ok(
    APPLY.includes(`floor ${codeFloor}t`),
    `the truncation notice promises "floor 300t" while the code clamps at ${codeFloor} — the model is being quoted a number the gate never enforces`,
  )
})
