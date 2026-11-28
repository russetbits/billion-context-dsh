/**
 * K-DEAD: no symbol may stay declared in `src/kernel/` with nothing reading it.
 *
 * The regression this pins: the vendored kernel shipped ~625 lines nobody in this
 * repo ever read — the upstream wire schemas, the text-trigger tags, the prompt
 * builders, a lenient argument parser, `deactivateBlock`, `emptyRefMap`, and orphan
 * interface declarations whose functions were never vendored at all. Dead exports
 * read as API: a reader trusts them, greps for them, and burns a session on a call
 * path that does not exist. They also bloat `dist/index.js`, which every git-source
 * install ships byte for byte.
 *
 * Derived from the tree, never from a curated list. A name counts as READ only when
 * it appears outside its own declaration lines — a comment or a `{@link X}` mention
 * does not count, because that is exactly how dead code keeps looking alive
 * (`buildCompressSystemPrompt` had no caller, only a doc link pointing at it).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', '.git', '.tmp', 'worktrees'].includes(name)) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|mts|mjs|json|md|yml)$/.test(name)) out.push(p)
  }
  return out
}

const corpus: string[] = []
for (const dir of ['src', 'tests', 'scripts', 'docs']) walk(join(repoRoot, dir), corpus)
corpus.push(join(repoRoot, 'README.md'), join(repoRoot, 'README.en.md'), join(repoRoot, 'AGENTS.md'))

const files = corpus.map((p) => ({ rel: p.slice(repoRoot.length), lines: readFileSync(p, 'utf8').split('\n') }))
const kernelFiles = files.filter(({ rel }) => rel.startsWith('src/kernel/'))

const DECL = /^export\s+(?:declare\s+)?(?:const|let|var|function|async\s+function|class|interface|type|enum)\s+([A-Za-z0-9_]+)/
/** Lines that only *talk about* a name (comments, doc links) — not a use. */
const isCommentLine = (line: string) => /^\s*(\*|\/\/|\/\*)/.test(line)

/**
 * Deliberately dormant capability seams, exempt on purpose. Each is wired into the
 * kernel pipeline but has no caller, because DSH does not register the tool or set
 * the config that would activate it. Deleting one would leave half a dormant feature
 * behind — the pipeline node stays while its executor is gone. AGENTS.md §4b names
 * this shape. Every entry needs a reason, never just "unused".
 *
 * Empty as of an earlier pass: the last entry was the message-filter registration seam
 * (`src/kernel/filter/registry.ts`), deleted outright because nothing in the engine
 * ever called `registerMessageFilter` and nothing ever set `Config.messageFilters`,
 * so its pipeline node was permanently disabled — the same trap an earlier pass removed with
 * absorb / crush / ccr (a knob whose writer side does not exist is not a capability).
 */
const DORMANT_SEAMS = new Set<string>([])

test('K-DEAD: every declared kernel symbol has at least one real reader', () => {
  const dead: string[] = []
  for (const { rel, lines } of kernelFiles) {
    const declared = new Set(
      lines.map((l) => DECL.exec(l)?.[1]).filter((n): n is string => Boolean(n)),
    )
    for (const name of declared) {
      const re = new RegExp(`\\b${name}\\b`)
      let uses = 0
      for (const file of files) {
        file.lines.forEach((line) => {
          if (!re.test(line) || isCommentLine(line)) return
          if (file.rel === rel && DECL.exec(line)?.[1] === name) return
          // A barrel re-export that merely lists the name is not a reader either.
          if (/^\s*export\s+(?:type\s+)?\{[^}]*\}\s+from/.test(line)) return
          uses += 1
        })
      }
      const id = `${rel}#${name}`
      if (uses === 0 && !DORMANT_SEAMS.has(id)) dead.push(id)
    }
  }
  assert.deepEqual(dead, [], 'these kernel symbols have no reader anywhere in the repo')
})

/**
 * The exemption list is the one place where this check can quietly go blind, so it is
 * checked the same way every allow-list in this repo is: an entry must still name a
 * symbol that is actually declared there. A symbol that was deleted but left in the
 * list turns the next re-introduction of the same name into a silent pass — the
 * exemption would cover a symbol that has nothing to do with the dormant seam it
 * describes.
 */
test('K-DEAD: every dormant-seam exemption still names a declared symbol', () => {
  for (const id of DORMANT_SEAMS) {
    const [rel, name] = id.split('#')
    const file = kernelFiles.find((f) => f.rel === rel)
    assert.ok(file, `DORMANT_SEAMS names ${rel}, which is no longer a file under src/kernel/`)
    assert.ok(
      file.lines.some((l) => DECL.exec(l)?.[1] === name),
      `DORMANT_SEAMS["${id}"] no longer matches a declaration — delete the exemption, otherwise it hides a future same-named dead export`,
    )
  }
})
