/**
 * TEST-T-1: every test file in the repo must be run by `npm test`.
 *
 * The runner script is a glob list:
 *   node --import tsx --test tests/*.test.ts tests/kernel-upstream/*.test.ts
 * Two silent holes follow from that shape:
 *  - a test file in a NEW subdirectory (`tests/integration/foo.test.ts`) matches
 *    neither glob — it never executes, and CI stays green while its assertions run
 *    for nobody;
 *  - someone trims the script (drops the kernel-upstream glob, or switches the path to
 *    a double-star pattern — which `node --test` does not expand) and the vendored
 *    kernel suite stops being run without any failure to look at.
 *
 * This is the same class as E2E-T-1 (scenario files vs the runner's hardcoded list):
 * the file set and the runner's view of it must be checked against each other, not
 * trusted independently.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

/** Relative path of every `*.test.ts` anywhere under `tests/`. */
function testFiles(): string[] {
  return walk(`${root}tests`, []).map((p) => p.slice(root.length)).filter((p) => p.endsWith('.test.ts'))
}

test('TEST-T-1: every test file is inside the glob list `npm test` runs', () => {
  const missed = testFiles().filter((rel) => {
    const parts = rel.split('/')
    const file = parts[parts.length - 1]
    if (!file.endsWith('.test.ts')) return false
    const depth = parts.length - 1
    if (depth === 1 && parts[0] === 'tests') return false // tests/x.test.ts
    if (depth === 2 && parts[0] === 'tests' && parts[1] === 'kernel-upstream') return false
    return true
  })
  assert.deepEqual(
    missed,
    [],
    'these test files live outside the two globs in package.json and are therefore NEVER executed',
  )
})

test('TEST-T-1: the test script runs BOTH the engine suite and the vendored kernel suite', () => {
  const script = (JSON.parse(readFileSync(`${root}package.json`, 'utf8')).scripts as Record<string, string>).test
  assert.ok(script, 'package.json must define a "test" script')
  assert.match(script, /--test/, 'the test script must drive node:test')
  assert.ok(
    /tests\/\*\.test\.ts/.test(script),
    'the script no longer runs the engine suite (tests/*.test.ts)',
  )
  assert.ok(
    /tests\/kernel-upstream\/\*\.test\.ts/.test(script),
    'the script no longer runs tests/kernel-upstream/ — the vendored upstream kernel tests would stop being executed silently',
  )
  assert.ok(
    !/\*\*/.test(script),
    'a `**` glob in the test script is not expanded by node:test — files under new subdirectories would silently stop running',
  )
})
