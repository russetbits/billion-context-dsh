/**
 * DOC-T-21: every repo path quoted in a doc (`src/…`, `tests/…`, `scripts/…`) must
 * still exist — unless the doc says out loud that it is gone, upstream's, or historical.
 *
 * `tests/docs-line-anchors.test.ts` already forbids `path:line` citations in
 * current-behavior docs, because a line number goes stale on every edit. A bare path
 * has the same failure mode and nothing checked it: the kernel internalization moved
 * `report.ts` under `src/kernel/`, and `docs/acp-status-align-design.md` kept telling
 * the reader that `renderOverview` lives in `src/report.ts` — a path that no longer
 * exists, in a doc written as current behavior, which the reader trusts.
 *
 * The original check covered only `` `src/**.ts` `` inside backticks, which leaves the
 * two shapes a rename actually breaks through: a path written bare (in a prose sentence
 * or a table cell, unquoted), and a path under `tests/` or `scripts/`. Both were
 * unchecked while the repo renamed test files for real — `tests/` filenames are cited by
 * the hard-won-rules archive and by AGENTS.md as the guard a rule names, so a rename
 * there silently strands the sentence that points at it. Now every repo-rooted path
 * with any extension, or a directory written with a trailing slash, is resolved.
 *
 * The leading boundary in the pattern is what keeps other repos' paths out of it: a
 * citation like `apps/cli/tests/profiles/headless/tests/harness.ts` (the host repo's own
 * harness) or `packages/core/agent/src/runtime-types.ts` must be matched WHOLE, so it
 * never degrades into a local `tests/…` / `src/…` prefix that exists here by coincidence
 * or fails here by accident.
 *
 * The exclusion list is explicit and reasoned, not pattern-matched on the sentence:
 * some citations are deliberately about a file that does not exist here (AGENTS.md
 * describes a kernel file we deleted; the porting record cites pi's `src/compress-tool.ts`
 * and dsh-compaction's `src/tool-pairing.ts`). Every one of them must be listed here,
 * so a NEW stale path turns this red instead of being waved through — and an entry whose
 * citation disappears also turns it red, which keeps the allow-list from rotting.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

const docs = () =>
  ['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md'].concat(
    readdirSync(fileURLToPath(new URL('../docs', import.meta.url)))
      .filter((f) => f.endsWith('.md'))
      .map((f) => `docs/${f}`),
  )

/** Cited repo paths that are deliberately about a file not in this repo. */
const HISTORICAL: Record<string, string> = {
  'src/kernel/surface-config.ts':
    'AGENTS.md §4b names it as a file we deleted when the kernel was trimmed to the DSH closure — the sentence states the deletion.',
  'src/kernel/compress-tools.ts':
    'AGENTS.md §4b names it as deleted in an earlier pass: after the upstream wire schemas were stripped, what remained was a tool-name registry whose only readers were the absorb/ccr feature files, which went with it.',
  'src/kernel/instance-reid.ts':
    'AGENTS.md §4b names it as deleted in an earlier pass: DSH\'s projection emits only seq-derived ids, so the pass that reconciled content-hash ids could never match anything here.',
  'src/kernel/filter/':
    'AGENTS.md §4b names this directory as deleted in an earlier pass (the upstream per-turn text-rewrite seam): nothing in this engine ever registered a filter, so the pipeline node it fed could never be enabled.',
  'src/compress-tool.ts':
    'docs/dsh-porting-verification.md cites billion-context-pi\'s own tool module as the reference implementation, not a file of this repo.',
  'src/tool-pairing.ts':
    'docs/dsh-porting-verification.md / docs/hard-won-rules.md rule 11 use it as the historical example of a boundary patch that was removed from dsh-compaction.',
}

/**
 * Repo-rooted paths written bare or inside backticks, with any extension, or a
 * directory written with a trailing slash. The negative lookbehind is what keeps a
 * citation inside a LONGER foreign path out of the match: `apps/cli/tests/profiles/…`
 * (the host repo's own harness) and `packages/core/agent/src/runtime-types.ts` must be
 * seen whole, so they never degrade into a local `tests/…` or `src/…` prefix that
 * happens to exist here — a suffix match would report a real stale link as fine, and
 * a foreign path as a violation of ours.
 */
const REPO_PATH = /(?<![A-Za-z0-9_./-])((?:src|tests|scripts)\/[A-Za-z0-9_./@-]+(?:\.[A-Za-z0-9]+|\/))/g

const citedPaths = () => {
  const found = new Set<string>()
  for (const doc of docs()) {
    for (const m of read(doc).matchAll(REPO_PATH)) {
      // Sentences end citations with punctuation the path does not own (`src/x.ts,` /
      // `see scripts/e2e/run-e2e.mjs.`); strip it before resolving.
      found.add(m[1].replace(/[.,;:)]+$/, ''))
    }
  }
  return found
}

test('DOC-T-21: every repo path quoted in the docs resolves, or is declared historical', () => {
  const stale = [...citedPaths()].filter((p) => !existsSync(fileURLToPath(new URL(`../${p}`, import.meta.url))))
  const unexplained = stale.filter((p) => !HISTORICAL[p])
  assert.deepEqual(
    unexplained,
    [],
    `docs cite repo paths that no longer exist: ${unexplained.join(', ')} — either fix the path or add a reasoned entry to HISTORICAL explaining why a missing path is correct there`,
  )
})

test('DOC-T-21: the historical allow-list is still cited and still missing', () => {
  const cited = citedPaths()
  for (const [path, reason] of Object.entries(HISTORICAL)) {
    assert.ok(reason.length > 30, `HISTORICAL["${path}"] needs a real reason, not a stub`)
    assert.ok(cited.has(path), `HISTORICAL["${path}"] is no longer cited anywhere — delete the entry`)
    assert.ok(
      !existsSync(fileURLToPath(new URL(`../${path}`, import.meta.url))),
      `HISTORICAL["${path}"] now exists again — drop the exclusion so the existence check covers it`,
    )
  }
})

test('DOC-T-21: the historical allow-list has no duplicated key', () => {
  // A duplicated key in an object literal is legal JavaScript: the later entry
  // silently wins and the earlier one vanishes, so a reason someone wrote can
  // stop protecting its path without any test noticing. an earlier pass found two
  // entries for `src/kernel/compress-tools.ts` (a kernel file deleted from this repo), written independently.
  const self = read('tests/docs-src-paths.test.ts')
  const block = self.slice(self.indexOf('const HISTORICAL'), self.indexOf('\n}', self.indexOf('const HISTORICAL')))
  const keys = [...block.matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1])
  const dupes = keys.filter((key, index) => keys.indexOf(key) !== index)
  assert.deepEqual(
    [...new Set(dupes)],
    [],
    `HISTORICAL declares these paths twice — only the last entry survives: ${[...new Set(dupes)].join(', ')}`,
  )
})

test('DOC-T-21: the matcher catches bare and tests/scripts citations and ignores foreign prefixes', () => {
  // The existence check is only as wide as the pattern. an earlier pass renamed test files and
  // the sentence naming the guard went stale — nothing checked it, because the pattern
  // demanded a backtick and a `src/` root. This pins the pattern itself so a quiet
  // narrowing back to `src/`-only, or a dropped boundary, fails here rather than making
  // the whole check vacuous.
  const grab = (text: string) => [...text.matchAll(REPO_PATH)].map((m) => m[1])
  assert.deepEqual(grab('see tests/ptc-pair-hiding.test.ts for why'), ['tests/ptc-pair-hiding.test.ts'])
  assert.deepEqual(grab('the harness is scripts/e2e/harness.mjs today'), ['scripts/e2e/harness.mjs'])
  assert.deepEqual(grab('`src/kernel/filter/` was removed'), ['src/kernel/filter/'])
  // A path inside someone else's tree must not degrade into one of ours.
  assert.deepEqual(grab('host recipe apps/cli/tests/profiles/headless/tests/harness.ts'), [])
  assert.deepEqual(grab('host fact packages/core/agent/src/runtime-types.ts:53'), [])
  // And the widening must actually have something to do: the docs really cite test files,
  // so a check that stops seeing them is a regression, not a cleanup.
  const cited = [...citedPaths()]
  assert.ok(
    cited.some((p) => p.startsWith('tests/')),
    'no tests/ path is cited anywhere in the docs — the check has gone vacuous',
  )
  assert.ok(
    cited.some((p) => p.startsWith('scripts/')),
    'no scripts/ path is cited anywhere in the docs — the check has gone vacuous',
  )
})
