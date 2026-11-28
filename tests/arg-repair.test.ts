/**
 * Unit coverage for the argument-shape layer (an earlier pass R2).
 *
 * These shapes are deliberately tested as FUNCTIONS, not through the tool call.
 * The division changed on 2026-11-29: the host validates BEFORE `execute`, so a
 * shape its schema rejects can never reach the repair — which made the repairs
 * below dead for the DIRECT form and left 22 of 742 live `compress` calls to die
 * at the gate with `"content" must be an array` / `"condense" must be an object`.
 * `compressParameters` now DECLARES those shapes (a `oneOf` node per parameter),
 * so the repair is reachable, and the field-level messages the gate used to give
 * (`missing required property "content[0].summary"`) are produced by
 * `validateContentItems` / `validateCondenseShape` on the repaired value instead —
 * `tests/compress-shape-gate.test.ts` pins that both halves hold.
 *
 * Live counts (689 calls, 75 sessions): 126 wrapped (18.3%), depth histogram
 * {3:116, 4:10} with JSON strings at each level; 9 bare-object `content`; 5
 * non-object `condense`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { coerceCompressShape, peelEnvelopeLayers, unwrapCompressArgs, validateCondenseShape, type CompressArgs } from '../src/compress-args.ts'

test('peelEnvelopeLayers unwraps a THREE-deep envelope with JSON strings at every level', () => {
  const payload = { content: [{ startSeq: 1, endSeq: 2, summary: 'x' }] }
  const wrapped = { arguments: JSON.stringify({ arguments: JSON.stringify(payload) }) }
  const peeled = peelEnvelopeLayers(wrapped) as { content?: unknown }
  assert.ok(Array.isArray(peeled.content), 'the content array must survive three layers of wrapping')
  assert.deepEqual(peeled.content, payload.content)
})

test('peelEnvelopeLayers stops at the declared depth and never loops on self-reference', () => {
  const self: { arguments?: unknown } = {}
  self.arguments = self
  const peeled = peelEnvelopeLayers(self, 4)
  assert.ok(typeof peeled === 'object', 'a self-referential payload returns an object, it does not hang')
})

test('peelEnvelopeLayers leaves an unwrapped payload untouched', () => {
  const payload = { content: [{ startSeq: 1, endSeq: 2, summary: 'x' }] }
  assert.equal(peelEnvelopeLayers(payload), payload)
})

test('unwrapCompressArgs reaches content through a stringified double envelope', () => {
  const unwrapped = unwrapCompressArgs({
    arguments: JSON.stringify({ arguments: '{"content":[{"startSeq":1,"endSeq":2,"summary":"x"}]}' }),
  } as never)
  assert.ok(unwrapped !== null && Array.isArray(unwrapped.content), 'the wrapped form is recovered')
})

test('unwrapCompressArgs returns null for an unparseable payload', () => {
  assert.equal(unwrapCompressArgs({ arguments: 'not even json' } as never), null)
})

// Live 2026-11-29 (display-toolkit session 91e6f3ee): a model wrote the range list as
// `{"arguments": [ { startSeq, endSeq, topic, summary } ]}` — the array lost its
// `content` key. The envelope peel stops at arrays, so the payload reached the handler
// as "no fold payload" (refusal, then a retry), or — when a `condense` key rode along —
// its span was dropped while the engine elected a DIFFERENT span to fold.
test('unwrapCompressArgs reads a range list that arrived as the arguments ARRAY', () => {
  const unwrapped = unwrapCompressArgs({
    arguments: [{ startSeq: 719, endSeq: 857, topic: 'x', summary: 'note' }],
  } as never)
  assert.ok(unwrapped !== null && Array.isArray(unwrapped.content), 'the array is recovered as content')
  assert.equal((unwrapped!.content as unknown as unknown[]).length, 1)
  assert.equal((unwrapped!.content as unknown as Array<{ startSeq: number }>)[0]!.startSeq, 719)
})

test('an arguments array alongside condense surfaces BOTH so the handler names the conflict', () => {
  const unwrapped = unwrapCompressArgs({
    arguments: [{ startSeq: 719, endSeq: 857, summary: 'note' }],
    condense: { summary: '## Task\n…' },
  } as never)
  assert.ok(unwrapped!.content !== undefined && unwrapped!.condense !== undefined,
    'nothing is silently dropped — condense-AND-content is refused with a named reason, not a silent re-election')
})

test('an arguments array of non-range values still yields no payload', () => {
  assert.equal(unwrapCompressArgs({ arguments: ['just', 'text'] } as never), null)
})

test('coerceCompressShape wraps a bare content OBJECT in a one-element array', () => {
  const { args, repairs } = coerceCompressShape({
    content: { startSeq: 1, endSeq: 2, summary: 'x' } as never,
  } as CompressArgs)
  assert.ok(Array.isArray(args.content), 'the object becomes a one-element array')
  assert.equal((args.content as unknown as unknown[]).length, 1)
  assert.match(repairs.join(';'), /single object/u, 'the repair is reported, not silent')
})

test('coerceCompressShape parses a JSON-string content payload', () => {
  const { args } = coerceCompressShape({ content: '[{"startSeq":1,"endSeq":2,"summary":"x"}]' } as never)
  assert.ok(Array.isArray(args.content))
})

test('coerceCompressShape parses a JSON-string condense and accepts a truthy flag', () => {
  const parsed = coerceCompressShape({ condense: '{"summary":"## Task\\nT\\n## Now\\nN"}' } as never)
  assert.equal(typeof parsed.args.condense, 'object', 'a stringified condense becomes the object form')
  const flag = coerceCompressShape({ condense: true } as never)
  assert.deepEqual(flag.args.condense, {}, 'condense: true asks for an election with an empty payload')
})

test('coerceCompressShape never invents intent: junk stays junk', () => {
  const junk = coerceCompressShape({ content: 'not json at all' } as never)
  assert.equal(typeof junk.args.content, 'string', 'an unparseable string is left for `validateContentItems` to refuse by name')
  assert.equal(coerceCompressShape({ condense: false } as never).args.condense, false, 'a false flag is not an election request')
  assert.equal(coerceCompressShape({ content: { irrelevant: 1 } } as never).repairs.length, 0, 'an object with no recognizable keys is not a range')
})

const NOTE_BODY = '## Task\n\u7ee7\u7eed\u5ba1\u8ba1\n## Now\n\u5199\u6d4b\u8bd5'

test('a condense carrying leaked `<parameter=…>` markup is read back into its fields', () => {
  const closed = coerceCompressShape({ condense: `<parameter=summary>\n${NOTE_BODY}\n</parameter>` } as never)
  assert.equal(closed.args.condense?.summary, NOTE_BODY, 'the note body survives the leaked tag')
  assert.ok(closed.repairs.some((r) => r.includes('parameter')), 'the repair is reported to the caller, never silent')
  const open = coerceCompressShape({ condense: `<parameter=summary>\n${NOTE_BODY}` } as never)
  assert.equal(open.args.condense?.summary, NOTE_BODY, 'a tag the harness never closed still yields the note')
})

test('the live leak shape — topic tag in condense, note text left outside it — rebuilds one call', () => {
  // session-d54e3af1 sent exactly this: {"condense":"<parameter=topic>…","summary":"## Task…"}
  const repaired = coerceCompressShape({ condense: '<parameter=topic>an earlier pass', summary: NOTE_BODY } as never)
  assert.equal(repaired.args.condense?.topic, 'an earlier pass')
  assert.equal(repaired.args.condense?.summary, NOTE_BODY, 'the note that landed in a top-level key becomes the condense note')
})

test('plain text in condense becomes the note body; an empty string is not invented into a note', () => {
  assert.equal(coerceCompressShape({ condense: 'just the note text' } as never).args.condense?.summary, 'just the note text')
  assert.equal(coerceCompressShape({ condense: '   ' } as never).repairs.length, 0, 'whitespace is not a note')
})

test('validateCondenseShape names the field the oneOf gate can no longer name', () => {
  assert.throws(() => validateCondenseShape({ topic: 't' }), /missing required property "condense\.summary"/)
  assert.throws(() => validateCondenseShape({ summary: NOTE_BODY, spans: [{ startSeq: 1, endSeq: 2 }] }), /condense\.spans\[0\]\.note/)
  assert.throws(() => validateCondenseShape({ summary: NOTE_BODY, bogus: 1 }), /"condense\.bogus" is not a declared property/)
  assert.throws(() => validateCondenseShape('text that never became a note'), /"condense" must be an object/)
  validateCondenseShape({ summary: NOTE_BODY, spans: [{ startSeq: 'm1', endSeq: 'm2', note: '' }] })
})
