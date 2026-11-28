/**
 * DOC-T-18: the counts AGENTS quotes about this repo must be the counts of this repo.
 *
 * AGENTS.md states several numbers a developer is meant to trust: how many host packages
 * are pinned, how many vendored kernel tests exist, how many of the suite cover PTC copy.
 * Each is a count of files or declarations that can be recounted statically, so an edit
 * that adds a devDep or splits a test file without updating the prose leaves the spec
 * lying — and AGENTS.md is the highest-priority document in this repo.
 *
 * The total suite size is deliberately NOT asserted here: it grows through dynamically
 * generated tests (loops over presets, per-README loops), so no static count reproduces it.
 * That number is dated in AGENTS.md and meant to be recounted by `npm test`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const agents = readFileSync(`${root}AGENTS.md`, 'utf8')

const countTests = (files: string[]): number =>
  files.reduce((n, f) => n + [...readFileSync(f, 'utf8').matchAll(/^test\(/gm)].length, 0)

test('DOC-T-18: the pinned host-devDep count in AGENTS matches package.json', () => {
  const pkg = JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as { devDependencies: Record<string, string> }
  const actual = Object.keys(pkg.devDependencies).filter((k) => k.startsWith('@deepseek-ai/')).length
  const claimed = Number(/(\d+) `@deepseek-ai\/\*` devDeps/i.exec(agents)?.[1])
  assert.ok(claimed, 'AGENTS.md must state the host devDep count in the shape "N `@deepseek-ai/*` devDeps"')
  assert.equal(claimed, actual, `AGENTS.md quotes ${claimed} host devDeps; package.json pins ${actual}`)
})

test('DOC-T-18: the vendored kernel-upstream test count in AGENTS matches the files', () => {
  const dir = `${root}tests/kernel-upstream`
  const actual = countTests(readdirSync(dir).filter((f) => f.endsWith('.test.ts')).map((f) => `${dir}/${f}`))
  const claimed = Number(/(\d+) vendored upstream acp-kernel search tests/i.exec(agents)?.[1])
  assert.ok(claimed, 'AGENTS.md must state the vendored kernel-upstream test count')
  assert.equal(claimed, actual, `AGENTS.md quotes ${claimed} vendored tests; the directory declares ${actual}`)
})

test('DOC-T-18: the PTC copy test count in AGENTS matches the PTC suite', () => {
  const actual = countTests([`${root}tests/prompts-ptc.test.ts`])
  const claimed = Number(/(\d+) of them for the PTC\/code-mode copy/i.exec(agents)?.[1])
  assert.ok(claimed, 'AGENTS.md must state how many tests cover the PTC/code-mode copy')
  assert.equal(claimed, actual, `AGENTS.md quotes ${claimed} PTC tests; prompts-ptc.test.ts declares ${actual}`)
})
