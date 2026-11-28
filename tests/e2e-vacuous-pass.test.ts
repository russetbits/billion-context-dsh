/**
 * E2E-T-2: a wire-level check that had nothing to compare must not print PASS.
 *
 * `npm run test:e2e` prints one `PASS`/`FAIL` row per assertion and exits green when
 * no row is FAIL. That makes an early `return`/fallback branch that pushes a literal
 * `true` a silent hole: the invariant was never exercised, yet the run reports it as
 * satisfied — the same false-green class §4 forbids for host-compat probes ("a probe
 * that returns early because a peer cannot be resolved is a FALSE GREEN"), one level
 * down. an earlier pass found exactly this in the byte-stability check: when the scenario's
 * first request already rewrote the surface, its lead window held one request, and the
 * fallback reported PASS with the detail `no comparable requests before the rewrite`.
 * No scenario hits that branch today, so the hole was invisible; it would have opened
 * the moment someone added a one-request-per-turn scenario.
 *
 * The rule is deliberately narrow: a verdict argument that is the literal `true` is
 * allowed (the persistence codec line earns its `true` after a real decode), but a
 * `true` paired with a detail that admits nothing was checked is refused. So the next
 * vacuous fallback turns this red instead of turning the suite green.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const rel = (p: string) => relative(ROOT, p)

const e2eFiles = (): string[] => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = join(dir, e.name)
      return e.isDirectory() ? walk(full) : /\.(mjs|js|cjs)$/.test(e.name) ? [full] : []
    })
  return walk(join(ROOT, 'scripts/e2e')).map(rel)
}

// A detail that says the assertion had nothing to work with.
const VACUOUS = /nothing to compare|no comparable|nothing to verify|nothing was (?:checked|compared)|not exercised|skipped|could not be (?:compared|verified)/i

test('E2E-T-2: no e2e row prints PASS while admitting nothing was compared', () => {
  const files = e2eFiles()
  assert.ok(files.length >= 3, `expected the e2e runner files, saw ${files.length}`)
  const offenders: string[] = []
  for (const file of files) {
    read(file).split('\n').forEach((line, i) => {
      if (!/list\.push\(/.test(line)) return
      // The verdict is the second array element; only a literal `true` is suspicious.
      if (!/, true[,)]/.test(line)) return
      const match = VACUOUS.exec(line)
      if (match) offenders.push(`${file}:${i + 1} pushes PASS with the detail "${match[0]}"`)
    })
  }
  assert.deepEqual(offenders, [], `vacuous PASS rows in the e2e runner:\n${offenders.join('\n')}`)
})

test('E2E-T-2b: the byte-stability check fails closed when its lead window is empty', () => {
  const text = read('scripts/e2e/run-e2e.mjs')
  const label = 'wire: leading message byte-stable until first surface rewrite'
  const rows = text.split('\n').filter((line) => line.includes(label) && line.includes('list.push('))
  assert.equal(rows.length, 2, `the byte-stability row must have a computed branch and a fail-closed branch, saw ${rows.length}`)
  assert.ok(rows.some((line) => /, leadingDistinct === 1,/.test(line)), 'the comparing branch must still assert byte equality')
  assert.ok(rows.some((line) => /, false,/.test(line)), 'the non-comparing branch must report FAIL, not PASS')
  assert.ok(!rows.some((line) => /, true,/.test(line)), 'no branch of the byte-stability check may hard-code a PASS')
})
