/**
 * K-PROT-1: the kernel's always-protected tool list must only name tools this
 * engine actually registers.
 *
 * The list is matched against `msg.toolName` exactly (src/kernel/protected.ts),
 * so an entry naming a tool the engine never registers matches nothing forever:
 * it looks load-bearing while doing nothing, and the next reader trusts it.
 * This is the same rename surface AGENTS §4b documents for `decompress` +
 * `search_context` → `recall`, and this round is where the upstream entry
 * `acp_rule` (the persistent-rule tool, whose module this fork never carried)
 * went. `recall` is deliberately NOT in the list: its dumps are the payload
 * class the recent zone must not lock (see NEVER_PRESERVE_RECENT_TOOLS and
 * tests/never-preserve-recent.test.ts).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

/** Tool names the engine registers — read from the export itself, not from the
 *  source text: `ACP_TOOL_NAMES` is allowed to name the entries through shared
 *  constants, and a text scan would then report a shorter list than reality. */
async function registeredToolNames(): Promise<ReadonlySet<string>> {
  const { ACP_TOOL_NAMES } = await import('../src/registration.ts')
  return new Set(ACP_TOOL_NAMES)
}

/** The kernel's always-protected list, read off the declaration. */
function alwaysProtectedTools(): string[] {
  const src = read('src/kernel/protected.ts')
  const m = src.match(/export const ALWAYS_PROTECTED_TOOLS = \[([^\]]*)\]/)
  assert.ok(m, 'src/kernel/protected.ts must still export ALWAYS_PROTECTED_TOOLS')
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((s) => s[1]!)
}

test('K-PROT-1: every always-protected tool is a tool this engine registers', async () => {
  const registered = await registeredToolNames()
  assert.ok(registered.size >= 3, `expected the three ACP tools, got ${[...registered].join(', ')}`)
  for (const tool of alwaysProtectedTools()) {
    assert.ok(
      registered.has(tool),
      `ALWAYS_PROTECTED_TOOLS names \`${tool}\`, which this engine never registers — the entry can never match a message`,
    )
  }
})

test('K-PROT-1: compress stays always-protected and recall stays out of that list', () => {
  const tools = alwaysProtectedTools()
  assert.ok(tools.includes('compress'), 'compress results carry the summaries recall reads back — they must stay protected')
  assert.ok(
    !tools.includes('recall'),
    'a recall dump inside the recent zone locks itself there and hides the rest of the tail (tests/never-preserve-recent.test.ts)',
  )
})
