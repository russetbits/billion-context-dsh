/**
 * DOC-T-11: every relative Markdown link in the documentation must resolve to a file.
 *
 * GitHub renders `docs/hard-won-rules.md` from inside `docs/`, so a link written as
 * `(docs/foo.md)` from that file points at `docs/docs/foo.md` and 404s for the reader —
 * exactly the one case this repo already had. Root-relative links are only valid from a
 * file at the repository root, so resolution is per-file, and a link is checked against
 * where it is written rather than against the repo root.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

const scanned: string[] = ['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md']
  .concat(readdirSync(`${root}docs`).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`))

/** `(path.md)` and `(path.md#anchor)` links whose target is relative or root-relative. */
function markdownLinks(rel: string): string[] {
  const text = readFileSync(`${root}${rel}`, 'utf8')
  return [...text.matchAll(/\(([^)\s]+\.md)(?:#[^)]*)?\)/g)]
    .map((m) => m[1])
    .filter((p) => !p.startsWith('http:') && !p.startsWith('https:') && !p.startsWith('mailto:'))
}

test('DOC-T-11: every relative .md link resolves from the file that writes it', () => {
  const broken: string[] = []
  for (const rel of scanned) {
    for (const link of markdownLinks(rel)) {
      const target = link.startsWith('/')
        ? posix.join(root, link.slice(1))
        : posix.join(root, posix.dirname(rel), link)
      if (!existsSync(target)) broken.push(`${rel} -> ${link}`)
    }
  }
  assert.deepEqual(broken, [], 'documentation links pointing at files that do not exist')
})

/**
 * DOC-T-17: a workflow file cited in the docs must exist, or the sentence must say it is gone.
 *
 * `.github/workflows/issue-triage.yml` was deleted, and CONTRIBUTING.md kept describing its
 * jobs in the present tense — a contributor reads "the sync job adds the issue to project #1"
 * and waits for an automation that never runs. Same class of stale claim as a dead link, just
 * pointing at CI instead of at a file: the docs promise machinery that is not there.
 */
test('DOC-T-17: cited workflow files either exist or are described as removed', () => {
  const missing: string[] = []
  for (const rel of scanned) {
    const lines = readFileSync(`${root}${rel}`, 'utf8').split('\n')
    for (const [i, line] of lines.entries()) {
      for (const m of line.matchAll(/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)/g)) {
        if (existsSync(`${root}.github/workflows/${m[1]}`)) continue
        // The removal notice is often on a neighbouring blockquote line, so give the
        // citation a few lines of context rather than demanding it in one sentence.
        const context = lines.slice(Math.max(0, i - 3), i + 3).join('\n')
        if (!/removed|deleted|no longer|does not exist|was dropped|删除|已移除|不再|不存在|已废弃/i.test(context)) {
          missing.push(`${rel}:${i + 1} -> ${m[1]}`)
        }
      }
    }
  }
  assert.deepEqual(missing, [], 'documentation describes GitHub workflows that are not in .github/workflows/')
})

test('DOC-T-11: no file inside docs/ writes a root-relative link', () => {
  const offenders = scanned
    .filter((rel) => rel.startsWith('docs/'))
    .flatMap((rel) => markdownLinks(rel).filter((link) => link.startsWith('docs/')).map((link) => `${rel} -> ${link}`))
  assert.deepEqual(offenders, [], 'a file under docs/ must link its siblings as ./name.md, not docs/name.md')
})
