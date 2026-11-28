/**
 * DOC-T-10: the documented command surface must be the implemented one.
 *
 * Two drift classes this catches:
 *   1. a `/acp-prune` subcommand renamed or dropped in `src/commands.ts` while both
 *      READMEs keep teaching the old word — the user types it and gets
 *      `unknown /acp-prune subcommand`;
 *   2. a tool the engine registers but nobody documents — it simply does not exist for
 *      the reader, which is how a model tool becomes dead weight.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

const READMES = ['README.md', 'README.en.md']

/** The `/acp-prune` subcommand words the command actually dispatches on. */
function implementedSubcommands(): string[] {
  const text = readFileSync(`${root}src/commands.ts`, 'utf8')
  const words = new Set<string>()
  for (const m of text.matchAll(/raw === '([a-z]+)'/g)) words.add(m[1])
  for (const m of text.matchAll(/raw\.startsWith\('([a-z]+)'\)/g)) words.add(m[1])
  return [...words]
}

/** Every `/acp-prune <word>` a document teaches. */
function documentedSubcommands(rel: string): string[] {
  const text = readFileSync(`${root}${rel}`, 'utf8')
  return [...text.matchAll(/\/acp-prune ([a-z]+)/g)].map((m) => m[1])
}

test('DOC-T-10: every documented /acp-prune subcommand is implemented', () => {
  const implemented = new Set(implementedSubcommands())
  assert.ok(implemented.has('status') && implemented.has('compress'), 'the command must dispatch status and compress')
  for (const rel of READMES) {
    const words = new Set(documentedSubcommands(rel))
    // `slash` appears only in the phrase "/acp-prune slash command", never as a subcommand.
    const bogus = [...words].filter((w) => w !== 'slash' && !implemented.has(w))
    assert.deepEqual(bogus, [], `${rel} teaches /acp-prune subcommands the engine does not implement`)
  }
})

test('DOC-T-10: every implemented /acp-prune subcommand is documented', () => {
  for (const rel of READMES) {
    const documented = new Set(documentedSubcommands(rel))
    const missing = implementedSubcommands().filter((w) => !documented.has(w))
    assert.deepEqual(missing, [], `${rel} never documents these /acp-prune subcommands: ${missing.join(', ')}`)
  }
})

/** The tool names the engine registers on `ctx.tools`. A name may be written
 *  through a shared constant (`COMPRESS_TOOL_NAME`), so constants declared in
 *  `src/shared.ts` are resolved before the comparison — otherwise the scan would
 *  report a shorter list than reality the moment the rename surface is honoured. */
function registeredToolNames(): string[] {
  const text = readFileSync(`${root}src/tools.ts`, 'utf8')
  const shared = readFileSync(`${root}src/shared.ts`, 'utf8')
  const constants = new Map<string, string>()
  for (const m of shared.matchAll(/export const ([A-Z][A-Z_]+) = '([a-z_]+)'/g)) constants.set(m[1], m[2])
  return [...text.matchAll(/^\s{6}name: (?:'([a-z_]+)'|([A-Z][A-Z_]+)),/gm)].map((m) => m[1] ?? constants.get(m[2]!) ?? m[2]!)
}

test('DOC-T-10: every registered model tool is documented in both READMEs', () => {
  const names = registeredToolNames()
  assert.deepEqual(names.sort(), ['acp_status', 'compress', 'recall'], 'the engine must expose exactly the three ACP tools')
  for (const rel of READMES) {
    const text = readFileSync(`${root}${rel}`, 'utf8')
    for (const name of names) {
      assert.ok(text.includes(`\`${name}\``), `${rel} never names the \`${name}\` tool the model can call`)
    }
  }
})
