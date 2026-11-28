/**
 * DOC-T-12 / DOC-T-13: the preset table and the release-version mention must match code.
 *
 * DOC-T-12 — the five preset tiers are stated as a table in both READMEs. The engine
 * derives what a preset actually applies from `PRESETS` (`src/presets.ts`); a row whose
 * three numbers drifted teaches the user thresholds that no longer happen, and a renamed
 * or added tier silently leaves a preset they can type but the engine rejects.
 *
 * DOC-T-13 — §5 step 2 of the release workflow says the `vX.Y.Z` mentions in
 * `README.md`, `README.en.md`, `docs/README.md` and `docs/index.md` must be updated with
 * the bump. A forgotten file tells the reader the newest tag is one release old, which is
 * what makes them file "the fix is not released" against a published version.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PRESETS, PRESET_NAMES } from '../src/presets.ts'

const root = fileURLToPath(new URL('../', import.meta.url))

/** The preset table rows: `{ name, min, max, emergency }` from a README. */
function presetTable(rel: string): { name: string; min: number; max: number; emergency: number }[] {
  const lines = readFileSync(`${root}${rel}`, 'utf8').split('\n')
  // The config table also has a `preset` row, so the header must be identified by its
  // column names, not by the word `preset` appearing first.
  const at = lines.findIndex((l) => /^\|\s*`preset`\s*\|\s*(?:min|change floor)\s*\|\s*max\s*\|/i.test(l))
  assert.ok(at >= 0, `${rel} must carry the preset table`)
  const rows: { name: string; min: number; max: number; emergency: number }[] = []
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('|')) break
    if (/^\|\s*[-:| ]+\|/.test(line)) continue
    const cells = line.split('|').map((c) => c.trim())
    const m = /^`([a-z]+)`$/.exec(cells[1] ?? '')
    if (!m) continue
    rows.push({ name: m[1], min: Number(cells[2]), max: Number(cells[3]), emergency: Number(cells[4]) })
  }
  return rows
}

for (const rel of ['README.md', 'README.en.md']) {
  test(`DOC-T-12: the ${rel} preset table matches PRESETS exactly`, () => {
    const rows = presetTable(rel)
    assert.deepEqual(
      rows.map((r) => r.name),
      [...PRESET_NAMES],
      `${rel} lists preset tiers in a different set or order than PRESET_NAMES`,
    )
    for (const row of rows) {
      const preset = PRESETS[row.name as keyof typeof PRESETS]
      assert.equal(row.min, preset.nudgeChangeFloorPct, `${rel}: ${row.name} change floor drifted`)
      assert.equal(row.max, preset.nudgeMaxContextLimitPct, `${rel}: ${row.name} max drifted`)
      assert.equal(row.emergency, preset.nudgeEmergencyThresholdPct, `${rel}: ${row.name} emergency drifted`)
    }
  })
}

test('DOC-T-13: the four release-facing docs name the package version', () => {
  const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version as string
  // Only the release CLAIM counts. Historical version references in the same header zone
  // (a battle report shipped under an old tag) are facts about the past, not claims about
  // what is published now, so the guard keys on the wording and nothing else.
  const claim = /(?:latest released tag|已发布的最新 tag)[^0-9]{0,8}v?(\d+\.\d+\.\d+)/
  for (const rel of ['README.md', 'README.en.md', 'docs/README.md', 'docs/index.md']) {
    const head = readFileSync(`${root}${rel}`, 'utf8').split('\n').slice(0, 15).join('\n')
    const claims = [...head.matchAll(new RegExp(claim.source, 'g'))].map((m) => m[1])
    assert.ok(claims.length > 0, `${rel} makes no "latest released tag" claim in its header`)
    const stale = claims.filter((v) => v !== version)
    assert.deepEqual(stale, [], `${rel} claims the newest tag is ${stale.join(', ')} while package.json is ${version}`)
  }
})
