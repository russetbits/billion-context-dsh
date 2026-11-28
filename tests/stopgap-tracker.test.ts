import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Rule 11 has a self-referential clause the suite never enforced: "The spec must
 * not claim `none` while the code carries a labeled `STOPGAP:` stopgap." Until now
 * that was only a sentence — a marker could be added anywhere in `src/` and nothing
 * went red, which is exactly the silent-patch gap the rule exists to close.
 *
 * So: every `STOPGAP` marker in the tree must be named in the rule-11 entry of
 * docs/hard-won-rules.md, and that entry must not say the list is empty while a
 * marker exists.
 */
function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

const RULE_LINE = 'Current labeled stopgaps'

// A marker is a line that BEGINS with it (` * STOPGAP:` / ` * STOPGAP (host):`).
// Prose that merely quotes the word — "the former `STOPGAP:` workaround is gone" —
// describes history, not a live workaround, and must not trip the ledger.
const MARKER_AT_LINE_START = /^\s*(?:\*|\/\/)?\s*STOPGAP\s*(?:\([^)]*\))?\s*:/m
const markers = walk('src')
  .map((file) => ({ file: relative(process.cwd(), file), text: readFileSync(file, 'utf8') }))
  .filter((f) => MARKER_AT_LINE_START.test(f.text))

const rules = readFileSync('docs/hard-won-rules.md', 'utf8')
const entryLine = rules.split('\n').find((l) => l.includes(RULE_LINE)) ?? ''

test('every STOPGAP marker in src/ is named in the rule-11 ledger entry', () => {
  const unlisted = markers.filter((m) => !entryLine.includes(m.file))
  assert.deepEqual(
    unlisted.map((m) => m.file),
    [],
    'rule 11 forbids an unlisted STOPGAP marker: name the file (and its removal gate) in docs/hard-won-rules.md',
  )
})

test('the ledger entry does not claim an empty list while the code carries a marker', () => {
  assert.ok(entryLine.length > 0, 'rule-11 entry must carry the "Current labeled stopgaps" sentence')
  if (markers.length === 0) return
  assert.ok(
    !/none live/i.test(entryLine) || /kernel-side|host-side/i.test(entryLine),
    'the entry must say which side is empty instead of claiming "NONE live" for the whole tree',
  )
})
