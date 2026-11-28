/**
 * CI-T-1: the CI configuration must describe work that exists and fire where AGENTS.md says it fires.
 *
 * What this is guarding, from what actually happened in this repo:
 *   * the dist-drift step used to run on `github.actor == 'github-actions[bot]'` — an actor that
 *     only the deleted dist-bot workflow ever pushed as — and used to tell a red CI to "check the
 *     dist-bot workflow runs". The same step's own comment said that workflow was deleted, and
 *     AGENTS.md §5 says the check runs on a daily schedule AND on direct pushes to main, which that
 *     condition did not implement.
 *   * `.github/dependabot.yml` carried an `ignore` entry for `acp-kernel`, a package this repo has
 *     had no dependency on since the kernel became vendored source (AGENTS.md rule 5 forbids adding
 *     it back), and a comment pinning the "0.1.0-rc.6" host line — the band is 0.2.x now, owned by
 *     AGENTS.md §4 and tests/peer-range.test.ts.
 *
 * Nothing here needs the actions runtime: these are pure text invariants over the shipped config,
 * which is exactly the class of drift a CI file accumulates silently — a workflow can stay green
 * while its comments and conditions point at things that no longer exist.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const workflowDir = join(repoRoot, '.github/workflows')
const workflowFiles = readdirSync(workflowDir).filter((f) => f.endsWith('.yml'))
const workflows = workflowFiles.map((f) => ({ name: f, text: readFileSync(join(workflowDir, f), 'utf8') }))
const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/**
 * Minimal evaluator for the subset of GitHub Actions expressions these files actually use:
 * clauses of `A == 'B'` joined by `&&` and `||`. Implemented on purpose rather than pattern-matched,
 * so the assertions below ask "does this fire for a direct push to main?" instead of "does this file
 * contain the right string".
 */
function evaluateCondition(expression: string, ctx: Record<string, string>): boolean {
  return expression.split('||').some((clause) =>
    clause.split('&&').every((atom) => {
      const match = /([A-Za-z_.]+)\s*==\s*'([^']*)'/.exec(atom.trim())
      assert.ok(match, `unsupported condition atom: ${atom.trim()} — extend evaluateCondition or simplify the condition`)
      return ctx[match[1]!] === match[2]
    }),
  )
}

function findStepIf(text: string, stepName: string): string {
  const lines = text.split('\n')
  const at = lines.findIndex((line) => line.trim() === `- name: ${stepName}`)
  assert.ok(at >= 0, `no step named "${stepName}" — a renamed step would silently drop its guard`)
  const ifLine = lines.slice(at + 1, at + 6).find((line) => /^\s*if:/.test(line))
  assert.ok(ifLine, `step "${stepName}" has no if: condition`)
  return ifLine.replace(/^\s*if:\s*/, '').trim()
}

test('CI-T-1: the dist-drift check fires on the schedule and on direct pushes to main, never on PRs', () => {
  const ci = workflows.find((w) => w.name === 'ci.yml')
  assert.ok(ci, 'ci.yml missing')
  const condition = findStepIf(ci.text, 'Check committed dist matches the source')
  assert.ok(
    evaluateCondition(condition, { 'github.event_name': 'schedule', 'github.ref': 'refs/heads/main', 'github.actor': 'github-actions[bot]' }),
    'the daily backstop must still fire',
  )
  assert.ok(
    evaluateCondition(condition, { 'github.event_name': 'push', 'github.ref': 'refs/heads/main', 'github.actor': 'matrikslee' }),
    'AGENTS.md §5 says a direct push to main runs this check — a maintainer push must not slip past it',
  )
  assert.equal(
    evaluateCondition(condition, { 'github.event_name': 'pull_request', 'github.ref': 'refs/pull/9/merge', 'github.actor': 'someone' }),
    false,
    'PR branches intentionally carry whatever dist main last had — the check must not gate them',
  )
  assert.ok(
    !/github-actions\[bot\]/.test(condition),
    'the bot actor is a leftover of the deleted dist-bot workflow; gating on it means nobody refreshes dist on a source-only main push',
  )
})

test('CI-T-1: every script and npm script the workflows invoke exists in this repo', () => {
  const problems: string[] = []
  for (const wf of workflows) {
    for (const m of wf.text.matchAll(/node\s+(scripts\/[A-Za-z0-9_./-]+)/g)) {
      if (!existsSync(join(repoRoot, m[1]!))) problems.push(`${wf.name} runs ${m[1]}, which does not exist`)
    }
    for (const m of wf.text.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)) {
      if (!(m[1]! in (manifest.scripts ?? {}))) problems.push(`${wf.name} runs "npm run ${m[1]}", which package.json does not define`)
    }
  }
  assert.deepEqual(problems, [], 'CI references work that is not here')
})

test('CI-T-1: dependabot may not ignore or pin a package this repo no longer has', () => {
  const file = join(repoRoot, '.github/dependabot.yml')
  assert.ok(existsSync(file), '.github/dependabot.yml missing')
  const text = readFileSync(file, 'utf8')
  const known = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ])
  const stale: string[] = []
  for (const m of text.matchAll(/dependency-name:\s*["']([^"']+)["']/g)) {
    const name = m[1]!
    if (name.includes('*')) continue
    if (!known.has(name)) stale.push(`${name} is ignored by dependabot but is not a dependency of this package`)
  }
  assert.deepEqual(stale, [], 'a dead ignore entry reads as "this package is ours" — AGENTS.md rule 5 forbids a kernel dependency at all')
  // Version lines drift and dependabot comments cannot be re-verified; AGENTS.md §4 and
  // tests/peer-range.test.ts own the verified host band, so the config must not restate it.
  const pinnedVersion = /(?<![\w.])\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?(?![\w.])/
  const offending = text.split('\n').filter((line) => /^\s*#/.test(line) && pinnedVersion.test(line))
  assert.deepEqual(offending, [], 'a hardcoded version line in dependabot.yml goes stale silently; name AGENTS.md §4 instead')
})

test('CI-T-1: a deleted workflow may only be mentioned as deleted', () => {
  const live = new Set(workflowFiles)
  const goneNames = ['dist-bot', 'issue-triage']
  const corpus: string[] = ['.github/dependabot.yml']
  for (const f of workflowFiles) corpus.push(`.github/workflows/${f}`)
  for (const f of readdirSync(join(repoRoot, 'docs')).filter((n) => n.endsWith('.md'))) corpus.push(`docs/${f}`)
  for (const f of ['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md']) corpus.push(f)
  const goneWindow = /removed|deleted|was\b|no longer|已删除|删除|不再/i
  const offending: string[] = []
  for (const rel of corpus) {
    const lines = readFileSync(join(repoRoot, rel), 'utf8').split('\n')
    lines.forEach((line, i) => {
      for (const gone of goneNames) {
        if (!line.includes(gone)) continue
        const neighbors = lines.slice(Math.max(0, i - 1), i + 2).join('\n')
        if (goneWindow.test(neighbors)) continue
        offending.push(`${rel}:${i + 1} mentions "${gone}" without saying it is gone`)
      }
    })
  }
  assert.deepEqual(offending, [], 'a reader of CI or docs is being sent to a workflow that does not exist')
  for (const name of goneNames) {
    assert.ok(!live.has(`${name}.yml`), `${name}.yml came back — every mention of it needs its removal marker reviewed`)
  }
})
