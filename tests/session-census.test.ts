/**
 * CENSUS-1..4 — the session census CLI: classification, and the privacy boundary.
 *
 * Why each side is pinned:
 *  * Classification drives a real build decision (is a kernel-side call-dialect port worth
 *    building, and can it hide whole call/result pairs or only stub arguments?). A
 *    miscount here is not a typo — it is "we deleted the wrong thing" or "we did not build
 *    the thing that would have reclaimed 300K characters".
 *  * The privacy rule is the reason this tool can live in a public repo at all: it reads
 *    real session logs, so the contract is that NOTHING user-authored ever reaches stdout.
 *    A fixture carries a sentinel inside every body it reads; if the sentinel or the
 *    fixture path shows up in the output, a future view that prints an excerpt turns this
 *    red before it ships.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const CLI = fileURLToPath(new URL('../scripts/session-census.mjs', import.meta.url))
const FILE_NAME = 'session.v4.jsonl.zstd'
const SENTINEL = 'SENTINEL-BODY-DO-NOT-PRINT'

/**
 * One zstd frame per event batch, concatenated — the layout the persistence backend
 * actually writes. Encoding the whole corpus as a single frame would pass a naive decoder
 * and prove nothing about the multi-frame path.
 */
const writeSession = (dir, events) => {
  mkdirSync(dir, { recursive: true })
  const frames = events.map((event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  writeFileSync(join(dir, FILE_NAME), Buffer.concat(frames))
}

const call = (name, args) => ({ type: 'tool/call', data: { name, arguments: args } })

/**
 * Two profiles, two sessions. Contents:
 *  - an exclusive wrapped call (the summary body carries the sentinel);
 *  - a mixed wrapped call (sibling read_file) — must stay visible, so it is counted but
 *    never reclaimed;
 *  - a comment decoy: the sibling lives inside a `//` comment, so the regex-based view
 *    classifies it as mixed. That is the SAFE direction (under-reclaim rather than
 *    over-reclaim), and it is pinned so nobody "optimizes" it into the dangerous one;
 *  - an alias call (`const t = tools; t.compress(…)`) — deliberately NOT matched. It must
 *    not appear in any count, so the census under-counts instead of guessing;
 *  - one failing and one successful tool/result row (an error is a harness fact, not
 *    content).
 */
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-census-'))
  writeSession(join(root, 'profileA', 'session1'), [
    call('run_code', `const r = await tools.compress({summary: "${SENTINEL} repeated findings across the audit", topic: "audit"})`),
    call('read_file', { path: '/secret/inside/path.ts' }),
    { type: 'tool/result', data: { message: { toolCallId: 'x1', content: [{ type: 'text', text: SENTINEL }] } } },
    { type: 'tool/result', data: { message: { toolCallId: 'x2', isError: true, content: [{ type: 'text', text: 'boom' }] } } },
  ])
  writeSession(join(root, 'profileB', 'session2'), [
    call('run_code', `await tools.read_file({path: "a.ts"}); await tools.compress({summary: '${SENTINEL} mixed block summary'})`),
    call('run_code', `// await tools.read_file({path: "not-a-call-comment"})\nawait tools.compress({summary: "comment decoy block"})`),
    call('run_code', `const t = tools; t.compress({summary: "${SENTINEL} alias path, must not be counted"})`),
    call('bash', { command: 'ls' }),
  ])
  return root
}

const runCli = (root, extra = []) => {
  const result = spawnSync(process.execPath, [CLI, '--root', root, '--json', ...extra], { encoding: 'utf8' })
  assert.equal(result.status, 0, `census CLI failed: ${result.stderr}`)
  return result.stdout
}

test('CENSUS-1: exclusive vs mixed wrapped compress calls are classified in the safe direction', () => {
  const stdout = runCli(fixture())
  const ptc = JSON.parse(stdout).ptc
  assert.equal(ptc.blocks, 3, `the alias call must not be counted: ${stdout}`)
  assert.equal(ptc.exclusive, 1, 'only the compress-only block is hideable')
  assert.equal(ptc.mixed, 2, 'a real sibling and a comment decoy both count as mixed (safe over-report)')
  assert.ok(ptc.exclusiveChars > 0 && ptc.exclusiveChars < ptc.mixedChars,
    'reclaimable chars must be a real subset, not the whole corpus')
})

test('CENSUS-2: the summary literal detector counts blocks it can actually target', () => {
  const ptc = JSON.parse(runCli(fixture())).ptc
  // All three write the summary as a plain literal; the point of this number is that a
  // stub could shrink it — anything else (a variable, a template, a nested call) must be
  // reported as NOT locatable rather than silently counted.
  assert.equal(ptc.literalSummary, 3)
})

test('CENSUS-3: the tool census counts harness facts, never payload', () => {
  const stdout = runCli(fixture(), ['--view', 'tools'])
  const tools = JSON.parse(stdout).tools
  assert.equal(tools.calls.run_code, 4)
  assert.equal(tools.calls.read_file, 1)
  assert.equal(tools.calls.bash, 1)
  assert.equal(tools.results, 2)
  assert.equal(tools.errors, 1)
})

test('CENSUS-4: no user text and no path ever reaches stdout', () => {
  const root = fixture()
  const stdout = runCli(root)
  assert.ok(!stdout.includes(SENTINEL), 'a fixture body leaked into the output')
  assert.ok(!stdout.includes(root), 'the fixture path leaked into the output')
  assert.ok(!stdout.includes('/secret/inside/'), 'a path from inside an event leaked')
  assert.ok(!stdout.includes('profileA') && !stdout.includes('profileB'), 'session directory names leaked')
})
