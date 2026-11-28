/**
 * SCRIPT-T-1: every file under `scripts/` must be reachable from something that actually
 * runs it, and every name it imports must still exist.
 *
 * `scripts/` sits outside BOTH gates: `tsconfig.json` includes only `src/`, and the
 * `npm test` script globs only `tests/`. So a rename or deletion inside `src/` breaks a
 * dev tool without failing anything — the session-forensics CLI used to import
 * `blockRegistry` from `src/region.ts`, and after ~70 cleanup rounds every one of those
 * import edges is one rename away from throwing at the next `node --import tsx` run,
 * invisibly to CI. an earlier pass found two files under `scripts/lib/` that nothing runs and
 * nothing documents (`replay-session.mjs` and its `session-snapshot.mjs` helper): they
 * still worked when executed by hand, but no gate or doc named them, which is exactly
 * how a script becomes a fossil.
 *
 * Two invariants, no fuzzy heuristics:
 *  ① every relative import in a script resolves to a file that exists, and every named
 *     binding it pulls is actually exported there (`export const/function/class/let/var/
 *     type/interface/enum`, a trailing `export { … }` list with `as` aliases, or `export *`);
 *  ② a script is WIRED if its name appears in an entrypoint (a `package.json` script value,
 *     a GitHub workflow, a test file, or a doc), or is imported — transitively — by a wired
 *     script. Anything else must be listed in `ORPHANS` with a written reason, so a new
 *     orphan turns this red instead of quietly accumulating, and an entry whose file has
 *     since been deleted also turns it red (the same anti-rot rule `tests/docs-src-paths.test.ts`
 *     applies to its allow-list).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/** Everything under scripts/ (the scenarios are JSON, handled by tests/e2e-scenario-manifest.test.ts). */
const scriptFiles = (): string[] => {
  const walk = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = `${dir}/${e.name}`
      return e.isDirectory() ? walk(rel) : /\.(mjs|js|cjs)$/.test(e.name) ? [rel] : []
    })
  return walk('scripts').sort()
}

/** This guard's own source: it names the scripts it is complaining about, so counting it as an entrypoint would wire every orphan it finds. */
const SELF = 'tests/scripts-contract.test.ts'

/** The names a script's entrypoints are allowed to run it from: package.json scripts, workflows, tests, docs. */
const entrypointTexts = (): Array<{ from: string; text: string }> => {
  const out: Array<{ from: string; text: string }> = []
  const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> }
  for (const [name, value] of Object.entries(pkg.scripts ?? {})) out.push({ from: `package.json:${name}`, text: value })
  for (const f of readdirSync(join(ROOT, '.github/workflows'))) out.push({ from: `workflow:${f}`, text: read(`.github/workflows/${f}`) })
  for (const dir of ['tests', 'tests/kernel-upstream']) {
    if (!existsSync(join(ROOT, dir))) continue
    for (const f of readdirSync(join(ROOT, dir))) {
      if (f.endsWith('.test.ts') && `${dir}/${f}` !== SELF) out.push({ from: `test:${dir}/${f}`, text: read(`${dir}/${f}`) })
    }
  }
  for (const f of ['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md']) if (existsSync(join(ROOT, f))) out.push({ from: f, text: read(f) })
  for (const f of readdirSync(join(ROOT, 'docs'))) if (f.endsWith('.md')) out.push({ from: `docs/${f}`, text: read(`docs/${f}`) })
  return out
}

/** Relative import specifiers → the repo-relative target file (resolved, normalized). */
const relativeImports = (rel: string): string[] =>
  [...read(rel).matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((m) => relative(ROOT, resolve(dirname(join(ROOT, rel)), m[1])))

/** Names a module exposes, in any of the three export shapes a script can hit. */
const exportsNames = (rel: string): Set<string> => {
  const text = read(rel)
  const names = new Set<string>()
  for (const m of text.matchAll(/export\s+(?:declare\s+)?(?:const|let|var|function|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1])
  }
  for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const item of m[1].split(',')) {
      const trimmed = item.trim()
      if (!trimmed) continue
      const alias = trimmed.split(/\s+as\s+/)
      names.add(alias.length > 1 ? alias[1].trim() : alias[0].trim())
    }
  }
  return names
}

/** Deliberately unreferenced scripts, each with the reason it survives. Adding an entry here is a decision, not a workaround. */
const ORPHANS: Record<string, string> = {}

test('SCRIPT-T-1: relative imports in scripts/ resolve to real exports', () => {
  const missing: string[] = []
  const unresolved: string[] = []
  for (const rel of scriptFiles()) {
    for (const target of relativeImports(rel)) {
      if (!existsSync(join(ROOT, target))) {
        missing.push(`${rel} imports ${target}, which does not exist`)
        continue
      }
      const exported = exportsNames(target)
      for (const m of read(rel).matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
        if (relative(ROOT, resolve(dirname(join(ROOT, rel)), m[2])) !== target) continue
        const star = /export\s*\*/.test(read(target))
        for (const raw of m[1].split(',')) {
          const name = raw.trim().split(/\s+as\s+/)[0].trim()
          if (!name) continue
          if (!star && !exported.has(name)) unresolved.push(`${rel} imports '${name}' from ${target}, which does not export it`)
        }
      }
    }
  }
  assert.deepEqual(missing, [], 'a script imports a module that is not in the repo')
  assert.deepEqual(unresolved, [], 'a script imports a name its module does not export')
})

test('SCRIPT-T-1: no script under scripts/ is orphaned (unreferenced by any runner or doc)', () => {
  const files = scriptFiles()
  const entries = entrypointTexts()
  const wired = new Set(files.filter((rel) => entries.some((e) => e.text.includes(rel) || e.text.includes(rel.split('/').pop() ?? ''))))
  // Transitive closure along the dependency arrow: a helper a wired script imports is wired too.
  // (The opposite direction would mark a dead script wired because it happens to import a live
  // helper — which is precisely the fossil shape this check exists to catch.)
  const importsOf = new Map(files.map((rel) => [rel, relativeImports(rel)]))
  for (let grew = true; grew; ) {
    grew = false
    for (const rel of wired) {
      for (const target of importsOf.get(rel) ?? []) {
        if (!wired.has(target)) {
          wired.add(target)
          grew = true
        }
      }
    }
  }
  const orphans = files.filter((rel) => !wired.has(rel) && !ORPHANS[rel])
  assert.deepEqual(
    orphans,
    [],
    `these scripts are run by nothing and named by nothing: ${orphans.join(', ')} — delete them, or wire one (a package.json script, a workflow, a doc that a human follows)`,
  )
  for (const rel of Object.keys(ORPHANS)) {
    assert.ok(existsSync(join(ROOT, rel)), `ORPHANS names ${rel} with a reason, but the file is gone — drop the stale allow-list entry`)
  }
})
