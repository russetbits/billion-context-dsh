/**
 * E2E-T-1: the e2e scenario manifest must match what is actually on disk.
 *
 * `scripts/e2e/run-e2e.mjs` runs a HARDCODED list (`scenarioNames`) and dispatches
 * assertions through a hardcoded map (`checksOf`), while the scenarios themselves
 * live as files in `scripts/e2e/scenarios/`. Nothing connects the two, so the two
 * silent failures are always available:
 *  - add `scenarios/foo.json` and forget the list — the file exists, CI stays green,
 *    and its assertions never run (a coverage hole nobody can see);
 *  - delete a scenario or rename it and leave `checksOf` behind — the runner looks
 *    up an entry that has no file and dies on a confusing ENOENT, or runs a scenario
 *    that no one asserts anything about.
 *
 * The scenario files are also plain JSON handed straight to `ctx.plugin(AcpEngine,
 * scenario.engine)`, and a config key the engine does not declare is ignored silently
 * (there is no schema gate on a composition row), so a typo like
 * `nudgeMaxPct` would silently run the scenario with engine defaults. Every engine key
 * is therefore checked against `AcpConfig` — derived from `src/index.ts`, never copied.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')
const SCENARIO_DIR = fileURLToPath(new URL('../scripts/e2e/scenarios', import.meta.url))

/** The hardcoded runner list, parsed out of the source rather than duplicated here. */
function runnerNames(): string[] {
  const src = read('scripts/e2e/run-e2e.mjs')
  const m = src.match(/const scenarioNames = \[([^\]]*)\]/)
  assert.ok(m, 'run-e2e.mjs must still declare const scenarioNames = […]')
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
}

/** The hardcoded assertion map, same reason. */
function checksKeys(): string[] {
  const src = read('scripts/e2e/run-e2e.mjs')
  const m = src.match(/const checksOf = \{([^\}]*)\}/)
  assert.ok(m, 'run-e2e.mjs must still declare const checksOf = {…}')
  return [...m[1].matchAll(/'([^']+)':/g)].map((x) => x[1])
}

/** Field names of `export interface AcpConfig` — the only keys a composition row accepts. */
function acpConfigKeys(): Set<string> {
  const src = read('src/index.ts')
  const start = src.indexOf('export interface AcpConfig')
  assert.ok(start >= 0, 'src/index.ts must still export the AcpConfig interface')
  const body = src.slice(start, src.indexOf('\n}', start))
  const keys = [...body.matchAll(/^ {2}readonly ([A-Za-z0-9_]+)\??\s*:/gm)].map((m) => m[1])
  assert.ok(keys.length >= 15, `expected the whole config surface, got ${keys.length} keys`)
  return new Set(keys)
}

const onDisk = () =>
  readdirSync(SCENARIO_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name.replace(/\.json$/, ''))
    .sort()

const load = (name: string) =>
  JSON.parse(readFileSync(`${SCENARIO_DIR}/${name}.json`, 'utf8')) as {
    name?: unknown
    persona?: unknown
    engine?: Record<string, unknown>
    userTurns?: unknown
    responses?: unknown
  }

test('E2E-T-1: every scenario file on disk is in the runner list, and vice versa', () => {
  // Order in the list is deliberate (it is the execution order), so compare sets.
  assert.deepEqual([...onDisk()].sort(), [...runnerNames()].sort(), 'a scenario file exists but is never run (or the list names a missing file)')
})

test('E2E-T-1: every scenario has an assertion entry and no assertion entry is orphaned', () => {
  const names = new Set(runnerNames())
  const checks = checksKeys()
  const missing = [...names].filter((n) => !checks.includes(n))
  assert.deepEqual(
    missing,
    [],
    'scenario(s) run with NO assertions — the harness executes them and reports success',
  )
  const orphan = checks.filter((n) => !names.has(n))
  assert.deepEqual(orphan, [], 'checksOf has entries for scenarios that no longer exist')
})

test('E2E-T-1: scenario engine keys are real AcpConfig keys', () => {
  const valid = acpConfigKeys()
  for (const name of runnerNames()) {
    const scenario = load(name)
    assert.ok(
      scenario.engine && typeof scenario.engine === 'object',
      `${name}.json must carry an engine object — the harness passes it to ctx.plugin(AcpEngine, …)`,
    )
    for (const key of Object.keys(scenario.engine!)) {
      assert.ok(
        valid.has(key),
        `${name}.json engine key \`${key}\` is not an AcpConfig field — a composition row ignores it silently, so the scenario runs on defaults it believes it changed`,
      )
    }
    const limit = scenario.engine!.modelContextLimit
    assert.ok(
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0,
      `${name}.json must set a numeric engine.modelContextLimit — harness.mjs reads it twice (plugin models + adapter window)`,
    )
  }
})

test('E2E-T-1: scenario identity and scripted turns match the harness contract', () => {
  const TURN_KINDS = new Set(['text', 'tool', 'error'])
  for (const name of runnerNames()) {
    const scenario = load(name)
    assert.equal(scenario.name, name, `${name}.json declares a different session name than its filename (harness uses it as SessionId)`)
    assert.ok(
      typeof scenario.persona === 'string' && scenario.persona.length > 0,
      `${name}.json needs a non-empty persona`,
    )
    assert.ok(Array.isArray(scenario.userTurns) && scenario.userTurns!.length > 0, `${name}.json needs at least one user turn`)
    for (const turn of scenario.userTurns!) {
      const ok =
        typeof turn === 'string' ||
        (typeof turn === 'object' && turn !== null && ('text' in turn || 'filler' in turn))
      assert.ok(ok, `${name}.json user turn is neither a string nor a {text|filler} object`)
    }
    assert.ok(Array.isArray(scenario.responses) && scenario.responses!.length > 0, `${name}.json needs scripted LLM responses`)
    for (const response of scenario.responses!) {
      assert.ok(
        typeof response === 'object' && response !== null && TURN_KINDS.has((response as { kind?: string }).kind ?? ''),
        `${name}.json response must be {kind: text|tool|error}`,
      )
      const entry = response as { kind: string; text?: unknown; filler?: unknown; name?: unknown; argsTemplate?: unknown; status?: unknown }
      if (entry.kind === 'text') {
        assert.ok(typeof entry.text === 'string' || typeof entry.filler === 'object', 'text response needs text or filler')
      }
      if (entry.kind === 'tool') {
        assert.ok(typeof entry.name === 'string' && entry.name.length > 0, 'tool response needs a name')
        assert.ok(
          typeof entry.argsTemplate === 'string',
          `tool response \`${entry.name}\` needs argsTemplate — fake-llm.mjs renders it and throws on undefined`,
        )
        assert.ok(!/\{\{[^}]*$/.test(entry.argsTemplate!), 'unbalanced {{ … }} placeholder in argsTemplate')
      }
      if (entry.kind === 'error') {
        assert.ok(
          entry.status === undefined || (Number.isInteger(entry.status) && entry.status >= 400 && entry.status < 600),
          'error response status must be a 4xx/5xx integer when present',
        )
      }
    }
  }
})
