/**
 * DOC-T-20: the config table's DEFAULT column must state the value the engine actually
 * applies.
 *
 * DOC-T-4 already checks that every `AcpConfig` field appears somewhere in both READMEs,
 * but appearing somewhere is not the same as being described correctly: a table can name a
 * knob and still print the threshold it shipped two releases ago, or promise a key the
 * interface does not have (the `foldFloorPct` story in README "Fixed issues" is exactly
 * that failure running the other way). The knobs here are the ones an operator types into
 * a composition row, so a stale number is a wrong default they will never get.
 *
 * Every expected value is DERIVED, never hardcoded: `resolveAcpConfig({})` for the engine
 * defaults, the kernel's `defaultConfig()` for the thresholds the engine deliberately does
 * not set, and the floor constants for the 8K–16K clamp. A code change that moves a default
 * without touching the docs turns this red.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveAcpConfig } from '../src/index.ts'
import { defaultConfig } from '../src/kernel/index.ts'
import { DEFAULT_FOLD_FLOOR_PCT, KV_BLOCK_TOKENS } from '../src/region.ts'
import { WORKING_SET_FLOOR_MAX_TOKENS, WORKING_SET_FLOOR_MIN_TOKENS } from '../src/config.ts'
import { DEFAULT_CONTEXT_WINDOW } from '../src/window.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (rel: string) => readFileSync(`${root}${rel}`, 'utf8')
const DOCS = ['README.md', 'README.en.md']

/** Field names of `export interface AcpConfig` — the whole key set a composition row accepts. */
function acpConfigKeys(): string[] {
  const src = read('src/index.ts')
  const start = src.indexOf('export interface AcpConfig')
  assert.ok(start >= 0, 'src/index.ts must still export the AcpConfig interface')
  const body = src.slice(start, src.indexOf('\n}', start))
  return [...body.matchAll(/^ {2}readonly ([A-Za-z0-9_]+)\??\s*:/gm)].map((m) => m[1])
}

/**
 * The config table lives under its own heading; the tool tables above it use the same
 * `` `name` | … `` shape, so scoping by heading is what keeps `compress` from being read
 * as a config key.
 */
function configSection(rel: string): string {
  const lines = read(rel).split('\n')
  const start = lines.findIndex((l) => /^##\s+(配置|Configuration)\s*$/.test(l.trim()))
  assert.ok(start >= 0, `${rel} must carry a 配置/Configuration section`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^##\s+/.test(l))
  return rest.slice(0, end < 0 ? rest.length : end).join('\n')
}

/** `{ key → { def, row } }` for the config table of a README (`def` = the DEFAULT cell). */
function configDefaults(rel: string): Map<string, { def: string; row: string }> {
  const map = new Map<string, { def: string; row: string }>()
  for (const line of configSection(rel).split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|').map((c) => c.trim())
    const key = /^`([A-Za-z][A-Za-z0-9_]*)`$/.exec(cells[1] ?? '')
    if (!key) continue
    map.set(key[1], { def: cells[2] ?? '', row: line })
  }
  assert.ok(map.size >= 15, `${rel} config table looks truncated (${map.size} keys)`)
  return map
}

/**
 * A documented row that is NOT an `AcpConfig` key. `minGrowthFloorWindowRatio` is a kernel
 * knob reached through `coreOverrides.nudge`; it stays in the table because it is the one
 * kernel threshold users are told to tune, but the row must say out loud that the key is not
 * top-level, otherwise a composition row carrying it at the top level is silently ignored.
 */
const NESTED_KEYS = new Set<string>([])

/** True when the cell states `value` — numeric compare is by parsed value, so `0.70` and `0.7` agree. */
function cellNamesValue(cell: string, value: boolean | number | string): boolean {
  if (typeof value === 'boolean') return cell.includes(String(value))
  if (typeof value === 'number') return [...cell.matchAll(/\d+(?:\.\d+)?/g)].some((m) => parseFloat(m[0]) === value)
  return cell.toLowerCase().includes(value.toLowerCase())
}

// Engine defaults as the constructor applies them. Keys with no default (`preset`,
// `coreOverrides`, `countTokens`, `prompts`, `textOverrides`, `modelContextLimit`) carry a
// dash or prose in the table and are checked separately below.
const RESOLVED_DEFAULTS = resolveAcpConfig({}) as unknown as Record<string, boolean | number | string>

/** Thresholds the engine does NOT set, so the README must credit the kernel and quote its value. */
const KERNEL_DEFAULTS: Record<string, number> = (() => {
  const nudge = defaultConfig(128000).nudge
  return {
    nudgeChangeFloorPct: nudge.changeFloorPct,
  }
})()

for (const doc of DOCS) {
  test(`DOC-T-20: ${doc} config table promises no key the interface lacks`, () => {
    const keys = new Set(acpConfigKeys())
    const table = configDefaults(doc)
    const unknown = [...table.keys()].filter((k) => !keys.has(k) && !NESTED_KEYS.has(k))
    assert.deepEqual(
      unknown,
      [],
      `${doc} documents config key(s) that AcpConfig does not accept — a user who types them gets silence`,
    )
    for (const key of NESTED_KEYS) {
      const entry = table.get(key)
      assert.ok(entry !== undefined, `${doc} config table is missing the row for ${key}`)
      assert.ok(/coreOverrides/.test(entry.row), `${doc} ${key} is a kernel knob: its row must route it through coreOverrides`)
      assert.ok(
        /not a top-level key|非顶层键/i.test(entry.row),
        `${doc} ${key} reads like a top-level composition key; the row must say it is not one`,
      )
    }
  })

  test(`DOC-T-20: ${doc} config table documents every engine default`, () => {
    const table = configDefaults(doc)
    for (const key of Object.keys(RESOLVED_DEFAULTS)) {
      const cell = table.get(key)?.def
      assert.ok(cell !== undefined, `${doc} config table is missing the row for ${key}`)
      assert.ok(
        cellNamesValue(cell, RESOLVED_DEFAULTS[key]),
        `${doc} ${key}: default column is "${cell}" but resolveAcpConfig({}) applies ${RESOLVED_DEFAULTS[key]}`,
      )
    }
  })

  test(`DOC-T-20: ${doc} attributes kernel-inherited thresholds to the kernel`, () => {
    const table = configDefaults(doc)
    for (const [key, value] of Object.entries(KERNEL_DEFAULTS)) {
      const cell = table.get(key)?.def
      assert.ok(cell !== undefined, `${doc} config table is missing the row for ${key}`)
      assert.ok(cellNamesValue(cell, value), `${doc} ${key}: kernel default is ${value}, cell says "${cell}"`)
      // The wording matters as much as the number: without the attribution a reader thinks
      // this is the engine's own default and tries to change it by editing the plugin.
      assert.ok(/内核|kernel/i.test(cell), `${doc} ${key}: must name the kernel as the source of this default`)
    }
  })

  test(`DOC-T-20: ${doc} states the fold floor and its 8K–16K clamp exactly`, () => {
    const entry = configDefaults(doc).get('foldFloorPct')
    assert.ok(entry !== undefined, `${doc} config table is missing foldFloorPct`)
    assert.ok(cellNamesValue(entry.def, DEFAULT_FOLD_FLOOR_PCT), `${doc} foldFloorPct default must be ${DEFAULT_FOLD_FLOOR_PCT}, cell says "${entry.def}"`)
    // The clamp is the part operators cannot re-derive: if the constants move and the
    // table keeps the old K-values, the documented refusal boundary is fiction.
    const minK = WORKING_SET_FLOOR_MIN_TOKENS / 1024
    const maxK = WORKING_SET_FLOOR_MAX_TOKENS / 1024
    // Match the clamp RANGE itself, not the bare `16K` the paragraph also uses when it
    // explains why the ceiling is one KV block: a stale ceiling in the clamp phrase must
    // not be rescued by a correct mention elsewhere in the same row.
    const clamp = entry.row.match(/(\d+)K\s*[\u2013-]\s*(\d+)K/)
    assert.ok(clamp, `${doc} foldFloorPct must state the clamp as a K range (e.g. 8K-16K)`)
    assert.equal(Number(clamp[1]), minK, `${doc} foldFloorPct clamp floor: row says ${clamp[1]}K, WORKING_SET_FLOOR_MIN_TOKENS = ${WORKING_SET_FLOOR_MIN_TOKENS}`)
    assert.equal(Number(clamp[2]), maxK, `${doc} foldFloorPct clamp ceiling: row says ${clamp[2]}K, KV_BLOCK_TOKENS = ${KV_BLOCK_TOKENS}`)
    assert.ok(/arXiv\s*2611\.05306/.test(entry.row), `${doc} foldFloorPct must keep the arXiv 2611.05306 citation that justifies the floor`)
  })

  test(`DOC-T-20: ${doc} states the auto-detected window fallback`, () => {
    // `modelContextLimit` has no default in code (omitting it means "detect"), but the
    // table's fallback figure is the number a user reads off `/acp-prune` when detection
    // fails, so it must match the constant the fallback uses.
    const cell = configDefaults(doc).get('modelContextLimit')?.def
    assert.ok(cell !== undefined, `${doc} config table is missing modelContextLimit`)
    assert.ok(cellNamesValue(cell, DEFAULT_CONTEXT_WINDOW), `${doc} modelContextLimit must state the fallback ${DEFAULT_CONTEXT_WINDOW}`)
  })
}
