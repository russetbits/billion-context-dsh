/**
 * The gate/handler division for `compress` arguments (2026-11-29).
 *
 * `compressParameters` is the sheet the HOST compiles and validates before
 * `execute` runs, so this file pins the boundary from the host's own side: it
 * feeds the declared sheet through `parameterSchemaSpecToJsonSchema` (the same
 * compile step the tool definition goes through) and `validateArgs` (the same
 * gate a live call hits). Two things must hold at once, and neither half is
 * testable through our own handler:
 *
 *  1. every shape `coerceCompressShape` repairs must PASS the gate — otherwise
 *     the repair is dead code, which is exactly how 22 of 742 live calls died
 *     with `"content" must be an array` / `"condense" must be an object`;
 *  2. a shape nobody can repair must still be refused, and the structural
 *     mistakes the gate used to name (`content[0].summary`, `condense.summary`,
 *     `condense.spans[0].note`) must be named by the handler-side validators
 *     instead — a `oneOf` gate cannot name a field at all, it only counts
 *     matching branches.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parameterSchemaSpecToJsonSchema, validateArgs } from '@deepseek-ai/dsh-tools'
import { compressParameters } from '../src/compress-args.ts'

const spec = compressParameters as never
const accepts = (args: unknown): boolean => validateArgs(spec, args).length === 0

test('the declared compress sheet compiles under the host schema compiler', () => {
  const json = parameterSchemaSpecToJsonSchema(spec) as { properties?: Record<string, unknown> }
  assert.ok(json.properties && 'content' in json.properties && 'condense' in json.properties,
    'both fold parameters survive compilation — a rejected sheet would fail tool registration')
})

test('the shapes coerceCompressShape repairs pass the gate', () => {
  assert.ok(accepts({ content: [{ startSeq: 1, endSeq: 2, summary: '## Task\nT' }] }), 'the documented array form')
  assert.ok(accepts({ content: { startSeq: 1, endSeq: 2, summary: 'x' } }), 'one range written without the array wrapper')
  assert.ok(accepts({ content: '[{"startSeq":1,"endSeq":2,"summary":"x"}]' }), 'the range list as JSON text')
  assert.ok(accepts({ condense: { summary: '## Task\nT\n## Now\nN' } }), 'the documented condense object')
  assert.ok(accepts({ condense: '<parameter=summary>\n## Task\nT' }), 'the leaked-markup text that cost 8 live retries')
  assert.ok(accepts({ condense: '{"summary":"## Task\\nT"}' }), 'a stringified condense object')
})

test('a structurally incomplete payload passes the gate so the handler can name the field', () => {
  assert.ok(accepts({ content: [{ startSeq: 1, endSeq: 2 }] }),
    'the gate lets a summary-less range through; validateContentItems names "content[0].summary"')
  assert.ok(accepts({ condense: { topic: 't' } }),
    'the gate lets a note-less condense through; validateCondenseShape names "condense.summary"')
})

test('shapes nobody can repair are still refused', () => {
  assert.ok(!accepts({ content: 42 }), 'a number is not a range list')
  assert.ok(!accepts({ condense: 42 }), 'a number is not a handoff note')
  assert.ok(!accepts({ condense: { summary: 5 } }), 'a non-string note is not repaired')
  assert.ok(!accepts({ condense: { summary: 'x', spans: '[]' } }), 'spans must be an array, not its text')
})

test('the wrapped { arguments } envelope keeps passing, and so do unknown top-level keys', () => {
  assert.ok(accepts({ arguments: { content: [{ startSeq: 1, endSeq: 2, summary: 'x' }] } }),
    'the tolerated envelope is still admitted (it is unwrapped inside the handler)')
  assert.ok(accepts({ content: [{ startSeq: 1, endSeq: 2, summary: 'x' }], summary: 'leaked outside the object' }),
    'an undeclared top-level key is not what rejects the call — the leaked note text must survive to the repair')
})
