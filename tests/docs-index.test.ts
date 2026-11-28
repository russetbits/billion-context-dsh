/**
 * DOC-T-5: the documentation index must be a complete and truthful table of contents.
 *
 * The regression this pins: `docs/README.md` listed 11 documents while `docs/` held 20,
 * so `summary-layer-reclaim-design.md`, `output-reservation-design.md`,
 * `git-source-install-design.md`, `hard-won-rules.md`, `upstream-tracker.md` and the two
 * older design docs were invisible to anyone navigating the Pages site — and a reader has
 * no way to notice the omission, because the index looks authoritative.
 *
 * Both directions are derived from the filesystem: every `.md` in `docs/` must be linked
 * from the index, and every link the index makes must resolve to a file that exists.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const docsDir = fileURLToPath(new URL('../docs/', import.meta.url))
const indexText = readFileSync(`${docsDir}README.md`, 'utf8')

/** Links the index makes that point at a markdown file (repo-root paths included). */
function indexedTargets(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\]\((\.\/[^)\s]+\.md|\.\.\/[^)\s]+\.md|[^)\s/]+\.md)\)/g)) {
    const raw = m[1]
    const repoRoot = fileURLToPath(new URL('../', import.meta.url))
    const abs = raw.startsWith('../')
      ? `${repoRoot}${raw.slice(3)}`
      : `${docsDir}${raw.replace(/^\.\//, '')}`
    out.push(abs)
  }
  return out
}

test('DOC-T-5: every document in docs/ is linked from the index', () => {
  const linked = new Set(indexedTargets(indexText))
  const onDisk = readdirSync(docsDir)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .map((f) => `${docsDir}${f}`)
  const missing = onDisk.filter((p) => !linked.has(p))
  assert.deepEqual(
    missing.map((p) => p.replace(docsDir, '')),
    [],
    'these docs exist but the index in docs/README.md does not link them',
  )
})

test('DOC-T-5: every markdown link in the index resolves to a real file', () => {
  const broken = indexedTargets(indexText).filter((p) => !existsSync(p) || !statSync(p).isFile())
  assert.deepEqual(
    broken.map((p) => p.replace(docsDir, '')),
    [],
    'docs/README.md links documents that do not exist',
  )
})

/** Relative `.md` links in a given file, resolved against that file's own directory. */
function relativeMdLinks(rel: string): { target: string; exists: boolean }[] {
  const file = fileURLToPath(new URL(`../${rel}`, import.meta.url))
  const dir = file.slice(0, file.lastIndexOf('/') + 1)
  const text = readFileSync(file, 'utf8')
  return [...text.matchAll(/\]\((?!https?:\/\/)([^)\s]+\.md)(?:#[^)\s]*)?\)/g)].map((m) => ({
    target: m[1],
    exists: existsSync(`${dir}${m[1]}`),
  }))
}

test('DOC-T-5: no relative markdown link in the entry documents points at a missing file', () => {
  for (const doc of ['README.md', 'README.en.md', 'docs/README.md', 'docs/index.md']) {
    const dead = relativeMdLinks(doc).filter((l) => !l.exists)
    assert.deepEqual(
      dead.map((l) => l.target),
      [],
      `${doc} links markdown files that do not exist`,
    )
  }
})

/**
 * DOC-T-6: the AGENTS §3 index must mirror docs/hard-won-rules.md in BOTH directions.
 *
 * The regression this pins: a ruling was added to the archive and never indexed, so the
 * index claimed a count the archive does not contain — and the index is the only entry
 * point ("find an entry by its bolded name"), so a missing bullet makes that rule
 * undiscoverable. Titles are compared verbatim (modulo trailing punctuation) because an
 * index that renames a rule silently breaks that search.
 */
const agentsText = readFileSync(fileURLToPath(new URL('../AGENTS.md', import.meta.url)), 'utf8')
const archiveText = readFileSync(`${docsDir}hard-won-rules.md`, 'utf8')

/** Compare entry titles without trailing punctuation/whitespace differences. */
const normalizeTitle = (s: string): string => s.replace(/[\s.。]+$/g, '').replace(/\s+/g, ' ').trim()

/**
 * An index entry may stop at a parenthetical the archive heading carries (the archive's
 * bolded name often appends the round/user ruling in parentheses), so an index title is
 * accepted as either verbatim or the archive title's leading segment. Anything else — a
 * renamed rule, a paraphrase — is a miss, because the index is searched by this name.
 */
const titleMatches = (indexed: string, archived: string): boolean =>
  archived === indexed || archived.startsWith(`${indexed} (`)

function boldTitles(lines: string[], pattern: RegExp): string[] {
  const out: string[] = []
  for (const line of lines) {
    const m = pattern.exec(line)
    if (m) out.push(normalizeTitle(m[1]))
  }
  return out
}

/**
 * The archive's numbered rules are one increasing run. A ruling that carries its own
 * numbered sub-list restarts at 1, so only lines continuing the sequence are rules —
 * otherwise this archive would report 25 rules for a 22-rule archive.
 */
function archiveNumberedRules(text: string): string[] {
  const out: string[] = []
  let last = 0
  for (const line of text.split('\n')) {
    const m = /^\d+\. \*\*(.+?)\*\*/.exec(line)
    if (!m) continue
    const num = Number(line.slice(0, line.indexOf('.')))
    if (num !== last + 1) continue
    last = num
    out.push(normalizeTitle(m[1]))
  }
  return out
}

const agentsIndex = agentsText.slice(agentsText.indexOf('Numbered rules:'))
const indexSection = agentsIndex.slice(0, agentsIndex.indexOf('Named rulings in the same archive'))
// Stop at the next section — §4 also bolds its bullets, and those are not archive entries.
const rulingSection = agentsIndex.slice(
  agentsIndex.indexOf('Named rulings in the same archive'),
  agentsIndex.indexOf('## 4. Development standards'),
)

test('DOC-T-6: every rule named in the AGENTS index exists verbatim in the archive, and vice versa', () => {
  const indexed = boldTitles(indexSection.split('\n'), /^\d+\. \*\*(.+?)\*\*/)
  const archived = archiveNumberedRules(archiveText)
  assert.ok(indexed.length >= 20, `the index section must list numbered rules (found ${indexed.length})`)
  assert.deepEqual(
    archived.filter((a) => !indexed.some((t) => titleMatches(t, a))),
    [],
    'archive rules missing from the AGENTS §3 index',
  )
  assert.deepEqual(
    indexed.filter((t) => !archived.some((a) => titleMatches(t, a))),
    [],
    'AGENTS §3 index lists rules that are not in docs/hard-won-rules.md',
  )
})

test('DOC-T-6: every named ruling in the archive is indexed, and the stated counts are real', () => {
  const indexed = boldTitles(rulingSection.split('\n'), /^- \*\*(.+?)\*\*/)
  const archived = boldTitles(archiveText.split('\n'), /^\*\*(.+?)\*\*/)
  assert.ok(indexed.length >= 10, `the index must list named rulings (found ${indexed.length})`)
  assert.deepEqual(
    archived.filter((a) => !indexed.some((t) => titleMatches(t, a))),
    [],
    'archive rulings missing from the AGENTS §3 index',
  )
  assert.deepEqual(
    indexed.filter((t) => !archived.some((a) => titleMatches(t, a))),
    [],
    'AGENTS §3 index lists rulings that are not in docs/hard-won-rules.md',
  )
  // The count sentence is what a reader quotes; it must equal what is actually listed.
  const stated = /^(\d+) rules and (\d+) named rulings indexed/m.exec(agentsText)
  assert.ok(stated, 'AGENTS.md must state how many rules and rulings the index carries')
  assert.equal(Number(stated[1]), boldTitles(indexSection.split('\n'), /^\d+\. \*\*(.+?)\*\*/).length)
  assert.equal(Number(stated[2]), indexed.length)
})
