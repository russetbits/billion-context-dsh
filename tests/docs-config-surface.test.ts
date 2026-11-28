/**
 * DOC-T-4: the config surface a user can write must be documented, and the git
 * install command must name a tag that exists.
 *
 * Two drifts this pins (both happened for real):
 *  - `emergencyFoldAfterTurns` / `toolResultPruneChars` shipped in code with no
 *    user-facing doc at all, and `countTokens` / `textOverrides` were missing from
 *    both READMEs too — a user reading the config table cannot discover them.
 *  - install commands claimed a published tag that does not exist (`#v0.3.0`),
 *    so a copy-pasted install hard-fails for every user.
 *
 * The knob list is derived from `src/index.ts` (the `AcpConfig` interface), never
 * hardcoded, so adding a config field without documenting it turns this red.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

/** Field names of `export interface AcpConfig` — every key a composition row may carry. */
function acpConfigKeys(): string[] {
  const src = read('src/index.ts')
  const start = src.indexOf('export interface AcpConfig')
  assert.ok(start >= 0, 'src/index.ts must still export the AcpConfig interface')
  const body = src.slice(start, src.indexOf('\n}', start))
  const keys = [...body.matchAll(/^ {2}readonly ([A-Za-z0-9_]+)\??\s*:/gm)].map((m) => m[1])
  assert.ok(keys.length >= 15, `expected the whole config surface, got ${keys.length} keys`)
  return keys
}

const DOCS = ['README.md', 'README.en.md']

test('DOC-T-4: every AcpConfig field is documented in both READMEs', () => {
  for (const doc of DOCS) {
    const text = read(doc)
    for (const key of acpConfigKeys()) {
      assert.ok(
        new RegExp(`\`${key}\``).test(text),
        `${doc} never documents the config field \`${key}\` — a user cannot discover it`,
      )
    }
  }
})

test('DOC-T-4: the documented git-source install tag equals the package version', () => {
  const version = JSON.parse(read('package.json')).version as string
  for (const doc of ['README.md', 'README.en.md', 'docs/INSTALL.md']) {
    const specs = [...read(doc).matchAll(/github:[^`\s]*#(v[\d.]+)/g)].map((m) => m[1])
    for (const spec of specs) {
      assert.equal(
        spec,
        `v${version}`,
        `${doc} installs from #${spec}, but package.json says ${version} — that tag is not what this source is`,
      )
    }
  }
})
