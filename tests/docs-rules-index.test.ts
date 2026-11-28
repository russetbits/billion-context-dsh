import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * DOC-T-19: the AGENTS rule INDEX must point at entries the archive actually has.
 *
 * AGENTS.md §3 is only an index — the full text lives in docs/hard-won-rules.md.
 * Two ways it lies, both invisible to the compiler and both costing a reader a
 * wrong decision: an index entry whose bolded lead no longer exists in the archive
 * (renamed or deleted ruling — the reader greps for a heading that is not there),
 * and the closing sentence "N rules and M named rulings indexed" drifting from the
 * number of bullets actually printed above it.
 */
const root = fileURLToPath(new URL('../', import.meta.url))
const agents = readFileSync(`${root}AGENTS.md`, 'utf8')
const archive = readFileSync(`${root}docs/hard-won-rules.md`, 'utf8')

/** The §3 section, nothing else. */
function indexSection(text: string): string {
  const at = text.indexOf('## 3. Hard-won rules')
  const next = text.indexOf('## 4.', at)
  assert.ok(at >= 0 && next > at, 'AGENTS.md must carry a §3 Hard-won rules section')
  return text.slice(at, next)
}

const indexedRules = new Map<number, string>()
for (const line of indexSection(agents).split('\n')) {
  const m = /^(\d+)\.\s+\*\*(.+?)\*\*/.exec(line)
  if (m) indexedRules.set(Number(m[1]), m[2])
}
const indexedRulings = [...indexSection(agents).matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1])

// Archive numbered rules: nested ordered lists inside a rule body reuse `1.`/`2.`/`3.`,
// so only a strictly ascending run counts as the rule list.
const archiveRules = new Map<number, string>()
let lastNumber = 0
for (const line of archive.split('\n')) {
  const m = /^(\d+)\.\s+\*\*(.+?)\*\*/.exec(line)
  if (!m) continue
  const n = Number(m[1])
  if (n !== lastNumber + 1) continue
  lastNumber = n
  archiveRules.set(n, m[2])
}
const archiveRulings = [...archive.matchAll(/^\*\*(.+?)\*\*/gm)].map((m) => m[1])

test('DOC-T-19a: every indexed rule number exists in the archive with the same lead', () => {
  const missing: string[] = []
  for (const [n, lead] of indexedRules) {
    const inArchive = archiveRules.get(n)
    if (inArchive === undefined) missing.push(`rule ${n} ("${lead}") has no numbered entry in the archive`)
    else if (inArchive !== lead) missing.push(`rule ${n}: index says "${lead}", archive says "${inArchive}"`)
  }
  assert.deepEqual(missing, [], 'AGENTS §3 index no longer matches docs/hard-won-rules.md:\n' + missing.join('\n'))
})

test('DOC-T-19b: every indexed named ruling is grep-able in the archive', () => {
  // The archive's bold spans are not uniform (some rulings run on for several
  // lines and close their `**` far from the start), so the invariant is the one
  // that matters to a reader: the exact phrase the index hands them must appear
  // in the archive, with trailing punctuation ignored.
  const missing = indexedRulings
    .map((lead) => lead.replace(/[.\s]+$/, ''))
    .filter((lead) => !archive.includes(lead))
  assert.deepEqual(
    missing,
    [],
    `named rulings indexed in AGENTS §3 whose text does not appear in docs/hard-won-rules.md:\n${missing.join('\n')}`,
  )
})

test('DOC-T-19c: the closing count sentence equals the printed index', () => {
  const sentence = indexSection(agents).match(/(\d+) rules and (\d+) named rulings indexed/)
  assert.ok(sentence, 'AGENTS §3 must close with a "<N> rules and <M> named rulings indexed" sentence')
  assert.equal(Number(sentence[1]), indexedRules.size, 'the rule count in the closing sentence is wrong')
  assert.equal(Number(sentence[2]), indexedRulings.length, 'the named-ruling count in the closing sentence is wrong')
})
