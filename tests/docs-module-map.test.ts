/**
 * DOC-T-14: the AGENTS module map must be the tree.
 *
 * The map is the first thing a new reader (or a reviewing agent) trusts to know where
 * behavior lives. Two drifts hurt in opposite directions: a file that exists but has no
 * row is invisible to everyone, and a row for a file that was deleted or renamed sends
 * the reader looking for something that is gone. Both directions are asserted, for the
 * engine modules, the e2e scenario list, and the npm commands §4 documents.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const agents = readFileSync(`${root}AGENTS.md`, 'utf8')

/** Module-map rows inside the §2 fenced block: `├── name.ts` / `└── name.ts`. */
function mappedFiles(block: RegExp, stopAt: RegExp): string[] {
  const at = agents.search(block)
  assert.ok(at >= 0, 'AGENTS.md must carry the module map block')
  const body = agents.slice(at, agents.indexOf('```', at))
  // Line-anchored stop, whatever flags the caller passed: the section must end at the
  // `scripts/e2e/` sub-block, not at the fence, or the e2e rows get counted as modules.
  const stop = body.search(new RegExp(stopAt.source, 'm'))
  const section = stop >= 0 ? body.slice(0, stop) : body
  return [...section.matchAll(/^[├└]── ([a-z0-9-]+\.[a-z]+)(\s|$)/gm)].map((m) => m[1])
}

test('DOC-T-14: every src/*.ts module has a row in the AGENTS module map, and vice versa', () => {
  const onDisk = readdirSync(`${root}src`).filter((f) => f.endsWith('.ts')).sort()
  const mapped = mappedFiles(/src\/\n├── index\.ts/, /^scripts\//).sort()
  assert.ok(mapped.length >= 20, `the module map must list the engine modules (found ${mapped.length})`)
  assert.deepEqual(mapped.filter((f) => !onDisk.includes(f)), [], 'AGENTS.md maps modules that no longer exist in src/')
  assert.deepEqual(onDisk.filter((f) => !mapped.includes(f)), [], 'src/ modules missing from the AGENTS.md map')
})

test('DOC-T-14: the documented e2e scenarios are the scenarios on disk', () => {
  const line = agents.split('\n').find((l) => /scenarios\/\s+#/.test(l)) ?? ''
  const documented = line
    .split('#')[1]!
    .split('/')
    .map((s) => s.trim().replace(/\s*\(.*?\)\s*$/, ''))
    .filter((s) => s.length > 0)
  const onDisk = readdirSync(`${root}scripts/e2e/scenarios`)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort()
  const known = documented.filter((s) => /^[a-z0-9-]+$/.test(s))
  assert.ok(known.length >= 5, `the scenario row must list the scenarios (found ${known.length})`)
  assert.deepEqual(known.filter((s) => !onDisk.includes(s)), [], 'AGENTS.md names e2e scenarios that do not exist')
  assert.deepEqual(onDisk.filter((s) => !known.includes(s)), [], 'e2e scenarios on disk missing from AGENTS.md')
})

test('DOC-T-14: the npm commands AGENTS documents exist in package.json', () => {
  const scripts = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).scripts as Record<string, string>
  const documented = [...agents.matchAll(/npm run ([a-z0-9:-]+)/g)].map((m) => m[1])
  assert.ok(documented.length > 0, 'AGENTS.md must document the npm commands')
  const missing = [...new Set(documented)].filter((name) => scripts[name] === undefined)
  assert.deepEqual(missing, [], `AGENTS.md tells developers to run scripts that do not exist: ${missing.join(', ')}`)
})
