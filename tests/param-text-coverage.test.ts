/**
 * PTEXT-T-1: every declared `tool.param.*` slot must actually reach the tool schema.
 *
 * `DEFAULT_PROMPTS.toolParamTexts` is the id catalogue, and `ableTextIds()` lists every
 * key of it as `tool.param.<id>` — that list is what the host accepts in
 * `config.prompts`, so a user can set the key and get no error. What applies it is the
 * three PATCHES tables in `src/params.ts`: `withParamTexts` walks each path and swaps the
 * `description`. A slot with no row is therefore a knob with no writer — accepted,
 * documented as overridable, and silently dropped at render time, which is exactly the
 * trap rounds 64/68 deleted whole features for (a config surface nobody can reach).
 * an earlier pass found four of them: the batch-handoff note fields (`condense.spans`,
 * `.spans.startSeq`, `.spans.endSeq`, `.spans.note`) landed on the `condense` node after
 * the table was written, and the design doc still said `25 个槽` while the catalogue had
 * grown to 29 — the count drifting was the visible symptom of the four missing rows.
 *
 * Three invariants, all derived from the shipped source, none hand-typed:
 *  ① every catalogue id is referenced by exactly one PATCHES row (coverage);
 *  ② every row's path resolves inside its real sheet to a node whose shipped
 *     description IS that id's default text (a typo'd path matches nothing and drops
 *     the override just as quietly as a missing row does);
 *  ③ the slot count the design doc quotes equals the catalogue (a doc number that
 *     drifts is how the four un-wired slots stayed invisible).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PROMPTS } from '../src/prompts.ts'
import { compressParameters } from '../src/compress-args.ts'
import { recallParameters } from '../src/recall.ts'
import { statusParameters } from '../src/status.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const paramsSrc = readFileSync(join(ROOT, 'src/params.ts'), 'utf8')
const designDoc = readFileSync(join(ROOT, 'docs/configurable-prompts-design.md'), 'utf8')

const SHEETS: Record<string, unknown> = {
  COMPRESS: compressParameters,
  RECALL: recallParameters,
  STATUS: statusParameters,
}

type Row = { table: string; path: readonly (string | number)[]; id: string }

const rows: Row[] = Object.keys(SHEETS).flatMap((table) => {
  const marker = new RegExp(`const ${table}_PARAM_PATCHES: readonly ParamPatch\\[\\] = \\[([\\s\\S]*?)\\n\\]`)
  const block = marker.exec(paramsSrc)
  assert.ok(block, `src/params.ts lost the ${table}_PARAM_PATCHES table — the guard's source anchor moved`)
  return [...block[1].matchAll(/\[\[([^\]]+)\],\s*'([^']+)'\]/g)].map((m) => ({
    table,
    path: m[1].split(',').map((part) => {
      const t = part.trim()
      return /^\d+$/.test(t) ? Number(t) : t.replace(/^'|'$/g, '')
    }),
    id: m[2],
  }))
})

const resolve = (sheet: unknown, path: readonly (string | number)[]): unknown => {
  let node = sheet
  for (const step of path) {
    if (node === undefined || node === null || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[String(step)]
  }
  return node
}

test('PTEXT-T-1: every declared tool.param slot has a row that applies it', () => {
  const ids = Object.keys(DEFAULT_PROMPTS.toolParamTexts)
  assert.ok(ids.length >= 20, `the slot catalogue looks truncated (${ids.length}) — prompts.ts changed shape`)
  const wired = new Map<string, string[]>()
  for (const row of rows) wired.set(row.id, [...(wired.get(row.id) ?? []), row.table])
  const unwired = ids.filter((id) => !wired.has(id))
  assert.deepEqual(unwired, [], `tool.param slots the host accepts but nothing applies: ${unwired.join(', ')} — the override would be dropped at render time`)
  const unknown = [...wired.keys()].filter((id) => !(id in DEFAULT_PROMPTS.toolParamTexts))
  assert.deepEqual(unknown, [], `PATCHES rows naming ids that are not in the catalogue: ${unknown.join(', ')}`)
})

test('PTEXT-T-2: every patch path lands on the node carrying the shipped text of that slot', () => {
  const misses: string[] = []
  for (const row of rows) {
    const node = resolve(SHEETS[row.table], row.path) as { description?: unknown } | undefined
    if (!node || typeof node !== 'object') { misses.push(`${row.table} ${JSON.stringify(row.path)} (${row.id}) → no node`); continue }
    const expected = DEFAULT_PROMPTS.toolParamTexts[row.id]
    if (node.description !== expected) misses.push(`${row.table} ${JSON.stringify(row.path)} (${row.id}) → description is ${JSON.stringify(String(node.description).slice(0, 40))}, not that slot's default`)
  }
  assert.deepEqual(misses, [], `patch rows pointing at the wrong node:\n${misses.join('\n')}`)
})

test('PTEXT-T-3: the design doc quotes the real slot count', () => {
  const count = Object.keys(DEFAULT_PROMPTS.toolParamTexts).length
  // Only the sentence about `tool.param.<arg>` slots — the doc also counts the three
  // nudge slots elsewhere, and those are a different catalogue.
  const quoted = designDoc
    .split('\n')
    .filter((line) => line.includes('tool.param.'))
    .flatMap((line) => [...line.matchAll(/(\d+)\s*个槽/g)].map((m) => Number(m[1])))
  assert.ok(quoted.length > 0, 'docs/configurable-prompts-design.md no longer states the tool.param slot count')
  assert.deepEqual([...new Set(quoted)], [count], `the doc quotes ${quoted.join('/')} slots, the catalogue has ${count}`)
})
