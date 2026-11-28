/**
 * DOC-T-16: every key a documented YAML example writes must be a key the engine reads.
 *
 * A copy-paste example is the fastest path a user takes to configure the plugin, and a
 * wrong key on that path is invisible: the loader accepts unknown keys, the engine ignores
 * them, and the user believes the setting is in force. This reads the YAML blocks out of
 * the install docs and checks each written key against the real key sets — the composition
 * `config` keys (`AcpConfig` + `preset`), the settings-namespace keys (`SETTINGS_KEYS`),
 * and the prompt ids (`DEFAULT_PROMPTS`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

// Hyphenated keys are YAML-normal (`compaction-acp:` is the settings namespace), so the
// character class has to carry the dash — dropping it makes the namespace line invisible.
const KEY_LINE = /^( *)([A-Za-z][A-Za-z0-9_-]*):/

interface YamlKey {
  /** Which fenced block this key came from — examples are shown one row per block. */
  block: number
  indent: number
  key: string
  /** True when this key belongs to a composition row (or block) that names our plugin. */
  acp: boolean
}

const ACP_ROW = /^\s*-?\s*(?:id|name):\s*'?(?:billion-context-dsh|compaction-acp)\b/
const NEW_ROW = /^\s*-?\s*(?:id|name):/
const BLOCK_OPEN = /^```(yaml|yml|json)\s*$/

/**
 * Every YAML key line in fenced blocks, tagged with the block it came from and whether it
 * belongs to an ACP row. A block with no `id:`/`name:` line of its own — the docs show an
 * `config:` continuation fragment when only the config object matters — counts as ACP when
 * the block text names the plugin, so those documented keys are checked too.
 */
/** Fenced yaml/yml/json blocks in a markdown file, in order. */
function fencedBlocks(rel: string): string[][] {
  const lines = readFileSync(`${root}${rel}`, 'utf8').split('\n')
  const blocks: string[][] = []
  let current: string[] | null = null
  for (const line of lines) {
    if (BLOCK_OPEN.test(line)) {
      current = []
      continue
    }
    if (/^```/.test(line)) {
      if (current) blocks.push(current)
      current = null
      continue
    }
    if (current) current.push(line)
  }
  return blocks
}

function yamlKeys(rel: string): YamlKey[] {
  const out: YamlKey[] = []
  fencedBlocks(rel).forEach((block, index) => {
    // A block with no `id:`/`name:` of its own is a continuation fragment of the ACP row the
    // prose around it just described, so its keys belong to us unless the block names a row.
    const blockHasAcp = block.some((l) => ACP_ROW.test(l)) || !block.some((l) => NEW_ROW.test(l))
    let rowAcp = false
    let rowSeen = false
    for (const line of block) {
      if (line.trimStart().startsWith('#')) continue
      if (NEW_ROW.test(line)) {
        rowSeen = true
        rowAcp = ACP_ROW.test(line)
      }
      const m = KEY_LINE.exec(line)
      if (!m) continue
      out.push({ block: index, indent: m[1]!.length, key: m[2]!, acp: rowSeen ? rowAcp : blockHasAcp })
    }
  })
  return out
}

/** Keys written under an ACP `config:` block, plus everything nested under `config.prompts:`. */
function configKeys(rel: string): { top: string[]; promptKeys: string[] } {
  const keys = yamlKeys(rel)
  const top: string[] = []
  const promptKeys: string[] = []
  for (let i = 0; i < keys.length; i++) {
    const at = keys[i]!
    if (at.key !== 'config' || !at.acp) continue
    const base = at.indent
    for (let j = i + 1; j < keys.length; j++) {
      const k = keys[j]!
      if (k.block !== at.block || k.indent <= base || !k.acp) break
      if (k.key === 'prompts' && k.indent === base + 2) {
        // Walk the whole prompts subtree, then resume the outer loop past it — otherwise its
        // children (`nudge`, `normal`, …) fall through and get read as top-level config keys.
        let p = j + 1
        while (p < keys.length && keys[p]!.block === at.block && keys[p]!.indent > k.indent && keys[p]!.acp) {
          promptKeys.push(keys[p]!.key)
          p++
        }
        j = p - 1
        continue
      }
      top.push(k.key)
    }
  }
  return { top, promptKeys }
}

/** Keys written directly under a root-level `compaction-acp:` settings namespace. */
function settingsKeys(rel: string): string[] {
  const keys = yamlKeys(rel)
  const out: string[] = []
  for (let i = 0; i < keys.length; i++) {
    const at = keys[i]!
    if (at.key !== 'compaction-acp' || at.indent !== 0) continue
    for (let j = i + 1; j < keys.length; j++) {
      const k = keys[j]!
      if (k.block !== at.block || k.indent <= 0) break
      out.push(k.key)
    }
  }
  return out
}

/** Every `readonly key?:` name declared on `export interface AcpConfig`. */
function acpConfigKeys(): string[] {
  const text = readFileSync(`${root}src/index.ts`, 'utf8')
  const start = text.indexOf('export interface AcpConfig')
  assert.ok(start >= 0, 'src/index.ts must declare AcpConfig')
  const body = text.slice(start, text.indexOf('\n}', start))
  return [...body.matchAll(/^\s*readonly ([A-Za-z][A-Za-z0-9]*)(\??):/gm)].map((m) => m[1])
}

for (const rel of ['README.md', 'README.en.md', 'docs/INSTALL.md']) {
  test(`DOC-T-16: ${rel} YAML examples write only keys the engine reads`, async () => {
    const { SETTINGS_KEYS } = await import('../src/settings.ts')
    const { DEFAULT_PROMPTS } = await import('../src/prompts.ts')
    // `resolveAcpConfig({})` omits keys whose default is undefined, so the interface is the
    // key source — a resolved-object check would reject the documented `modelContextLimit`.
    const acpKeys = new Set(acpConfigKeys())
    const { top, promptKeys } = configKeys(rel)
    assert.ok(top.length > 0, `${rel} must carry at least one compaction-acp config example`)
    const bogus = [...new Set(top)].filter((k) => !acpKeys.has(k))
    assert.deepEqual(bogus, [], `${rel} examples write config keys the engine ignores: ${bogus.join(', ')}`)
    if (promptKeys.length > 0) {
      // Prompt ids are addressable at two depths: the template slot itself (`philosophy`) and
      // a per-variant id inside an object slot (`nudge.normal`, `tools.acpStatus`).
      const allowed = new Set(Object.keys(DEFAULT_PROMPTS))
      for (const value of Object.values(DEFAULT_PROMPTS)) {
        if (value && typeof value === 'object') for (const id of Object.keys(value)) allowed.add(id)
      }
      const bad = [...new Set(promptKeys)].filter((k) => !allowed.has(k))
      assert.deepEqual(bad, [], `${rel} examples write a prompt id that does not exist: ${bad.join(', ')}`)
    }
    const settings = settingsKeys(rel)
    if (settings.length > 0) {
      const bad = [...new Set(settings)].filter((k) => !SETTINGS_KEYS.includes(k as never))
      assert.deepEqual(bad, [], `${rel} settings.yaml example writes ${bad.join(', ')} — not a hot-editable settings key`)
    }
  })
}
