/**
 * DOC-T-7: the README configuration tables must list exactly the keys `AcpConfig` has.
 *
 * The regression this pins: a config key added or renamed in `src/index.ts` stays
 * invisible in the README (the user cannot discover it) or keeps a row after it is gone
 * (the user writes a key the engine ignores, silently). Both READMEs are checked against
 * the interface AND against each other, because a one-language update is the usual way
 * this drifts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

/** Every `readonly key?:` name declared on `export interface AcpConfig`. */
function acpConfigKeys(): string[] {
  const text = readFileSync(`${root}src/index.ts`, 'utf8')
  const start = text.indexOf('export interface AcpConfig')
  assert.ok(start >= 0, 'src/index.ts must declare AcpConfig')
  const body = text.slice(start, text.indexOf('\n}', start))
  return [...body.matchAll(/^\s*readonly ([A-Za-z][A-Za-z0-9]*)(\??):/gm)].map((m) => m[1])
}

/**
 * Read the config table (header row starting with `键` / `Key`) out of a README:
 * the first backtick-wrapped cell of every row under that header.
 */
function readmeConfigKeys(rel: string, header: RegExp): string[] {
  const text = readFileSync(`${root}${rel}`, 'utf8')
  const lines = text.split('\n')
  const at = lines.findIndex((l) => header.test(l))
  assert.ok(at >= 0, `${rel} must carry a config table headed by ${header}`)
  const keys: string[] = []
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('|')) break
    if (/^\|\s*[-:| ]+\|/.test(line)) continue // the |---|---|---| separator
    const m = /^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*|/.exec(line)
    if (m) keys.push(m[1])
  }
  return keys
}

/**
 * Every property name declared on a kernel `*Config` interface — the names a user can
 * reach through `coreOverrides`, which the README tables document alongside the engine
 * keys (the English table merges them into one table, the Chinese one splits them out).
 * Derived from the source so the table cannot drift onto a key the kernel deleted.
 */
function kernelConfigKeys(): string[] {
  const text = readFileSync(`${root}src/kernel/types.ts`, 'utf8')
  const keys = new Set<string>()
  for (const m of text.matchAll(/interface \w*Config\s*\{([\s\S]*?)\n\}/g)) {
    for (const p of m[1].matchAll(/^[ \t]+([a-zA-Z][A-Za-z0-9]*)(\??):/gm)) keys.add(p[1])
  }
  return [...keys]
}

const configKeys = acpConfigKeys()
const overrideKeys = kernelConfigKeys()
const documentable = new Set([...configKeys, ...overrideKeys])

/** Rows that name a key neither AcpConfig nor any kernel `*Config` declares. */
function bogusRows(table: string[]): string[] {
  return table.filter((k) => !documentable.has(k))
}

test('DOC-T-7: the Chinese README config table lists exactly the AcpConfig keys', () => {
  const table = readmeConfigKeys('README.md', /^\|\s*键\s*\|/)
  assert.ok(configKeys.length >= 15, `AcpConfig must declare its keys (found ${configKeys.length})`)
  assert.deepEqual(bogusRows(table), [], 'README.md documents config keys that exist in neither AcpConfig nor the kernel Config')
  assert.deepEqual(configKeys.filter((k) => !table.includes(k)), [], 'AcpConfig keys missing from README.md')
})

test('DOC-T-7: the English README config table lists exactly the AcpConfig keys', () => {
  const table = readmeConfigKeys('README.en.md', /^\|\s*Key\s*\|/)
  assert.deepEqual(bogusRows(table), [], 'README.en.md documents config keys that exist in neither AcpConfig nor the kernel Config')
  assert.deepEqual(configKeys.filter((k) => !table.includes(k)), [], 'AcpConfig keys missing from README.en.md')
})

test('DOC-T-7: both READMEs list the same config keys (language parity)', () => {
  const zh = new Set(readmeConfigKeys('README.md', /^\|\s*键\s*\|/))
  const en = new Set(readmeConfigKeys('README.en.md', /^\|\s*Key\s*\|/))
  assert.deepEqual([...zh].filter((k) => !en.has(k)), [], 'keys documented only in README.md')
  assert.deepEqual([...en].filter((k) => !zh.has(k)), [], 'keys documented only in README.en.md')
})

/**
 * Rows of the config table as `{ key, defaultCell }` — the second cell of every row,
 * which is where README states the default the engine applies.
 */
function readmeConfigRows(rel: string, header: RegExp): { key: string; defaultCell: string }[] {
  const text = readFileSync(`${root}${rel}`, 'utf8')
  const lines = text.split('\n')
  const at = lines.findIndex((l) => header.test(l))
  assert.ok(at >= 0, `${rel} must carry a config table headed by ${header}`)
  const rows: { key: string; defaultCell: string }[] = []
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('|')) break
    if (/^\|\s*[-:| ]+\|/.test(line)) continue
    const cells = line.split('|').map((c) => c.trim())
    const m = /^`([A-Za-z][A-Za-z0-9]*)`$/.exec(cells[1] ?? '')
    if (m) rows.push({ key: m[1], defaultCell: cells[2] ?? '' })
  }
  return rows
}

/**
 * The scalar README claims as a default, or undefined when the cell describes prose
 * ("未设置 ⇒ 自动检测"), a range, or several values. Only an unambiguous scalar is
 * comparable, because a wrong prose default is worth a human's eye, not a test.
 */
function scalarDefault(cell: string): string | number | boolean | undefined {
  const m = /^`([^`]+)`$/.exec(cell.trim())
  if (!m) return undefined
  // README writes enum defaults both as `off` and as `'off'`; the quotes are Markdown
  // decoration, not part of the value, and a row that reads as prose here would drop
  // out of the comparison silently.
  const v = m[1].replace(/^'(.*)'$/, '$1')
  if (v === 'true' || v === 'false') return v === 'true'
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  return /^[a-z][a-zA-Z0-9-]*$/.test(v) ? v : undefined
}

/**
 * DOC-T-8: every scalar default README states must be what the engine actually resolves.
 *
 * A key whose documented default has drifted is worse than a missing row: the operator
 * reads `0.70`, believes the tool fires there, and plans around a number the code never
 * uses. Rows whose default is prose (auto-detected window, preset names, enum wording)
 * are skipped on purpose — this checks the arithmetic, not the style.
 */
test('DOC-T-8: README scalar defaults match what the engine resolves', async () => {
  const { resolveAcpConfig } = await import('../src/index.ts')
  const resolved = resolveAcpConfig({})
  for (const [rel, header] of [['README.md', /^\|\s*键\s*\|/], ['README.en.md', /^\|\s*Key\s*\|/]] as const) {
    for (const { key, defaultCell } of readmeConfigRows(rel, header)) {
      const documented = scalarDefault(defaultCell)
      if (documented === undefined) continue
      const actual = (resolved as Record<string, unknown>)[key]
      if (typeof actual !== 'number' && typeof actual !== 'boolean' && typeof actual !== 'string') continue
      assert.equal(
        String(documented) === String(actual) || Number(documented) === actual,
        true,
        `${rel} documents \`${key}\` default as \`${defaultCell}\` but the engine resolves ${String(actual)}`,
      )
    }
  }
})

/**
 * DOC-T-9: the defaults README attributes to the ENGINE or to the KERNEL must be the
 * values those layers actually carry.
 *
 * Three of these rows describe a value the operator can never read out of
 * `resolveAcpConfig({})` — the fold floor is applied inside `foldPricingFor`, and the
 * two nudge tiers are stated as "kernel default X, engine default Y" because the engine
 * deliberately overrides two of them (0.70 / 0.85) so the forced nudge fires before the
 * host's compaction-basic 80% line. A default that drifted on either side would send the
 * user's threshold plan against the wrong number, so both sides are read from source
 * here rather than from prose.
 */
test('DOC-T-9: README defaults attributed to the engine or the kernel match both layers', async () => {
  const { kernelConfigFor } = await import('../src/config.ts')
  const { DEFAULT_FOLD_FLOOR_PCT } = await import('../src/region.ts')
  const { defaultConfig } = await import('../src/kernel/index.ts')
  const kernelDefaults = defaultConfig(128000)
  const { resolveAcpConfig } = await import('../src/index.ts')
  const effective = kernelConfigFor(resolveAcpConfig({}))

  for (const [rel, header] of [['README.md', /^\|\s*键\s*\|/], ['README.en.md', /^\|\s*Key\s*\|/]] as const) {
    const cell = (key: string) => readmeConfigRows(rel, header).find((r) => r.key === key)?.defaultCell ?? ''
    assert.match(cell('foldFloorPct'), new RegExp(`\`?${DEFAULT_FOLD_FLOOR_PCT}\``), `${rel} states a fold-floor default that is not the shipped one`)
    assert.match(cell('nudgeChangeFloorPct'), new RegExp(String(kernelDefaults.nudge.changeFloorPct)), `${rel} misstates the kernel's changeFloorPct`)
    assert.match(cell('nudgeEmergencyThresholdPct'), new RegExp(String(kernelDefaults.nudge.emergencyThresholdPct)), `${rel} misstates the kernel's emergency threshold`)
    assert.match(cell('nudgeMaxContextLimitPct'), new RegExp(String(kernelDefaults.nudge.maxContextLimitPct)), `${rel} misstates the kernel's maxContextLimitPct`)
  }

  // The engine side: the overrides README promises really reach the kernel config.
  assert.equal(effective.nudge.maxContextLimitPct, 0.7, 'the engine must ship max 0.70 (below basic\'s 0.8 line)')
  assert.equal(effective.nudge.emergencyThresholdPct, 0.85, 'the engine must ship emergency 0.85')
  assert.equal(effective.nudge.changeFloorPct, kernelDefaults.nudge.changeFloorPct, 'the engine must NOT override the kernel change floor')
})

/**
 * DOC-T-15: the hot-editable settings surface is ONE set of keys, everywhere.
 *
 * `SETTINGS_KEYS` (`src/settings.ts`) is the list the engine re-reads every step, and
 * `AcpPluginConfigSchema` is what the host's settings form renders as editable rows. When
 * the two drift, the failure is silent in both directions: a key editable in the UI but
 * absent from the list writes into a reference nobody re-reads (the value looks applied,
 * is not), and a key in the list but not in the schema is unreachable from the form. The
 * READMEs name this set in prose and state its count, so a rename has to land in three
 * places — checked here instead of left to memory.
 */
const NUMERAL: Record<string, number> = {
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
}

for (const rel of ['README.md', 'README.en.md']) {
  test(`DOC-T-15: the ${rel} hot-editable sentence names exactly SETTINGS_KEYS`, async () => {
    const { SETTINGS_KEYS } = await import('../src/settings.ts')
    const line = readFileSync(`${root}${rel}`, 'utf8')
      .split('\n')
      .find((l) => l.includes('modelContextLimit') && l.includes('nudgeEmergencyThresholdPct') && /标量键|scalar keys/i.test(l))
    assert.ok(line, `${rel} must name the hot-editable scalar keys in one sentence`)
    const named = [...line.matchAll(/`([A-Za-z][A-Za-z0-9]+)`/g)].map((m) => m[1])
    assert.deepEqual([...named].sort(), [...SETTINGS_KEYS].sort(), `${rel} names a different hot-editable set than SETTINGS_KEYS`)
    const spelled = /((?:六|七|八|九|十)|six|seven|eight|nine|ten)\s*(?:个标量键|scalar keys)/i.exec(line)
    assert.ok(spelled, `${rel} must state how many hot-editable keys there are`)
    assert.equal(
      NUMERAL[spelled[1]!.toLowerCase()],
      SETTINGS_KEYS.length,
      `${rel} states a key count that does not match SETTINGS_KEYS (${SETTINGS_KEYS.length})`,
    )
  })
}

test('DOC-T-15: the settings key list, the settings schema and the plugin config schema share one set', async () => {
  const { SETTINGS_KEYS, AcpSettingsSchema, AcpPluginConfigSchema } = await import('../src/settings.ts')
  // schemastery keeps its field map on `.dict`; `.shape` is the zod spelling. Read whichever
  // the export actually carries so the guard does not pass on an undefined shape.
  const schemaKeys = (s: { dict?: Record<string, unknown>; shape?: Record<string, unknown> }) => {
    const fields = s.dict ?? s.shape
    assert.ok(fields, 'the schema must expose a field map (dict/shape) — an empty read would pass vacuously')
    return Object.keys(fields).sort()
  }
  assert.deepEqual(schemaKeys(AcpSettingsSchema), [...SETTINGS_KEYS].sort(), 'AcpSettingsSchema must carry exactly the hot-editable keys')
  assert.deepEqual(
    schemaKeys(AcpPluginConfigSchema),
    [...SETTINGS_KEYS].sort(),
    'AcpPluginConfigSchema must expose exactly the hot-editable keys (a UI row for a key nobody re-reads is inert)',
  )
})

/**
 * DOC-T-23: sentences that COUNT the hot-editable settings keys must state the real
 * number, derived from `SETTINGS_KEYS` rather than from a remembered word.
 *
 * The drift this pins: the key count is written as prose ("六个标量键" / "the six
 * scalar knobs") in several places across README, docs and AGENTS. When a seventh hot
 * key is admitted, the schema and `SETTINGS_KEYS` move together (DOC-T-15 already
 * guards the key NAMES), but every prose sentence keeps saying "six" — a reader takes
 * the count as the contract. Names are guarded; the COUNT was not.
 *
 * Matching is deliberately narrow so unrelated counts ("three nudge thresholds",
 * "four plain-text keys", "one never-set key") are not dragged in: a phrase counts only
 * when it names the settings layer in its own words (hot-editable / scalar / settings /
 * 标量 / 热调 / 热键, or "the N keys" on a line that is about the settings layer). The
 * test also asserts at least two phrases exist, so the check cannot rot into a vacuous
 * pass by drifting every sentence away from the pattern.
 */
test('DOC-T-23: every prose count of the hot settings keys equals SETTINGS_KEYS.length', async () => {
  const { SETTINGS_KEYS } = await import('../src/settings.ts')
  const n = SETTINGS_KEYS.length
  const EN_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
  const ZH_WORDS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
  const expectedEn = EN_WORDS[n - 1]
  const expectedZh = ZH_WORDS[n - 1]
  assert.ok(expectedEn && expectedZh, `SETTINGS_KEYS.length=${n} is outside the guarded count range 1..10`)

  const docs = readdirSync(`${root}docs`)
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`)
    .concat(['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md'])

  // "the six scalar knobs" / "six hot-editable scalars" — the qualifier must be inside the phrase.
  // The qualifier must follow the number immediately — "one of the six hot settings
  // keys" must not register as a count of one.
  const SELF_NAMING = new RegExp(
    `\\b(${EN_WORDS.join('|')})\\s+((?:[\\w-]*(?:hot|scalar|settings)[\\w-]*\\s+){1,3}(?:keys?|knobs?|scalars?))`,
    'gi',
  )
  // "the six keys" — definite article plus a settings-layer line carries the reference.
  const DEFINITE = new RegExp(`\\bthe\\s+(${EN_WORDS.join('|')})\\s+keys?\\b`, 'gi')
  const SETTINGS_LINE = /settings|hot-editable|\.volatile|config/i
  // 六个标量键 / 六个可热调标量 / 六个热键
  const ZH = new RegExp(`(${ZH_WORDS.join('|')})个\\s*(?:[\\u4e00-\\u9fff]{0,4})?(?:标量|热调|热键)`, 'g')

  const wrong: string[] = []
  let checked = 0
  for (const rel of docs) {
    readFileSync(`${root}${rel}`, 'utf8')
      .split('\n')
      .forEach((line, idx) => {
        for (const m of line.matchAll(SELF_NAMING)) {
          checked += 1
          if (m[1].toLowerCase() !== expectedEn) wrong.push(`${rel}:${idx + 1} says "${m[0]}" — expected "${expectedEn}" for ${n} keys`)
        }
        if (SETTINGS_LINE.test(line)) {
          for (const m of line.matchAll(DEFINITE)) {
            checked += 1
            if (m[1].toLowerCase() !== expectedEn) wrong.push(`${rel}:${idx + 1} says "${m[0]}" — expected "${expectedEn}" for ${n} keys`)
          }
        }
        for (const m of line.matchAll(ZH)) {
          checked += 1
          if (m[1] !== expectedZh) wrong.push(`${rel}:${idx + 1} says "${m[0]}" — expected "${expectedZh}" for ${n} keys`)
        }
      })
  }
  assert.ok(checked >= 2, `the count guard matched only ${checked} phrase(s) — the docs drifted away from the pattern and the check is now vacuous`)
  assert.deepEqual(wrong, [], 'a prose count of the hot settings keys no longer matches SETTINGS_KEYS — update the sentence (or the key list)')
})
