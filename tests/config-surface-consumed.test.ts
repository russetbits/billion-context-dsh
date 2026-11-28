/**
 * The config surface must be CONSUMED, not just declared and documented.
 *
 * `tests/docs-config-surface.test.ts` (DOC-T-4) proves every `AcpConfig` field
 * appears in both READMEs. It cannot prove the field does anything, and the gap
 * was real: `autoTools` / `autoCommand` have been documented since the first
 * commit as "register the three model tools / the /acp-prune command", but
 * d28e8cc rewrote the two registration blocks to fix a cold-start race and
 * dropped the `if (this.config.autoTools)` guards on the way. Since then the
 * keys were dead constants — an operator writing `autoTools: false` still got
 * the tools, and (worse) the `agent/pre-step` self-heal re-registered them on
 * every step after a realm rebuild.
 *
 * The rule this pins: a documented knob must be READ somewhere in `src/`, and
 * the read has to be a member access (`config.X`, `live.X`, …) rather than a
 * rest-spread, because a spread silently "consumes" a key without ever acting
 * on it. A key that only survives as a declaration + a README row turns red.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

function collectTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectTs(full, out)
    else if (full.endsWith('.ts')) out.push(full)
  }
  return out
}

/** Field names of `export interface AcpConfig` — every key a composition row may carry. */
function acpConfigKeys(): string[] {
  const src = readFileSync(join(SRC, 'index.ts'), 'utf8')
  const start = src.indexOf('export interface AcpConfig')
  assert.ok(start >= 0, 'src/index.ts must still export the AcpConfig interface')
  const body = src.slice(start, src.indexOf('\n}', start))
  const keys = [...body.matchAll(/^ {2}readonly ([A-Za-z0-9_]+)\??\s*:/gm)].map((m) => m[1])
  assert.ok(keys.length >= 15, `expected the whole config surface, got ${keys.length} keys`)
  return keys
}

test('every AcpConfig key is read as a member access somewhere in src/ — no documented knob that does nothing', () => {
  const bodies = collectTs(SRC).map((f) => readFileSync(f, 'utf8'))
  for (const key of acpConfigKeys()) {
    // A member access only: `.key` at a word boundary. `const { key } = config`
    // destructures but still never acts on it, and a rest-spread `{...config}`
    // would match a plain substring — both must stay red.
    const hits = bodies.filter((text) => new RegExp(`\\.${key}\\b`).test(text)).length
    assert.ok(
      hits > 0,
      `\`${key}\` is a documented config field but no code in src/ ever reads it as \`.${key}\` — it is a knob the README promises and the engine ignores`,
    )
  }
})
