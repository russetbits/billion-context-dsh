/**
 * DOC-T-22: the docs that state a released version must name the version this source
 * is, and the docs index must be able to reach every doc file.
 *
 * Both are release-process promises that nothing enforced:
 *  - AGENTS.md §5 step 2 says the `vX.Y.Z` references in README.md / README.en.md /
 *    docs/README.md / docs/index.md are part of the release commit. When they drift,
 *    the page tells the reader a tag that does not exist, while the install command
 *    (already pinned by `tests/docs-config-surface.test.ts`) can be right — so the two
 *    halves of the same sentence disagree and only one of them is checked.
 *  - `docs/README.md` is the documentation index. A design doc added there but not
 *    linked from it is a dead document: `tests/docs-links.test.ts` proves every link
 *    resolves, but it can say nothing about a doc nothing links to.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')
const version = (JSON.parse(read('package.json')) as { version: string }).version

const CLAIMS = [
  { doc: 'README.md', pattern: /已发布的最新 tag 是 \*\*v([0-9.]+)\*\*/ },
  { doc: 'README.en.md', pattern: /latest released tag: \*\*v([0-9.]+)\*\*/ },
  { doc: 'docs/README.md', pattern: /latest released tag: v([0-9.]+)/ },
  { doc: 'docs/index.md', pattern: /latest released tag: v([0-9.]+)/ },
]

test('DOC-T-22: every "latest released tag" claim equals this package version', () => {
  for (const { doc, pattern } of CLAIMS) {
    const text = read(doc)
    const m = text.match(pattern)
    assert.ok(m, `${doc} must still state the latest released tag (${pattern.source}) — AGENTS.md §5 step 2 requires this line to be updated at release`)
    assert.equal(
      m[1],
      version,
      `${doc} claims the latest released tag is v${m[1]}, but package.json is ${version} — either the docs missed the release bump, or the version was bumped without a tag`,
    )
  }
})

test('DOC-T-22: docs/README.md links every doc file in docs/', () => {
  const index = read('docs/README.md')
  const files = readdirSync(fileURLToPath(new URL('../docs', import.meta.url))).filter((f) => f.endsWith('.md') && f !== 'index.md')
  const unlinked = files.filter((f) => !index.includes(f))
  assert.deepEqual(
    unlinked,
    [],
    `${unlinked.join(', ')} exist in docs/ but nothing in the documentation index names them — a doc nobody can reach is a dead doc`,
  )
})
