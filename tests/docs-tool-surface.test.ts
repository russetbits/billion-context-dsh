/**
 * DOC-T-1: the install docs must describe the tool surface the code actually registers.
 *
 * The regression this pins: `decompress` and `search_context` were merged into `recall`,
 * but README.md / README.en.md / docs/INSTALL.md kept saying "four model tools" afterwards
 * — including the install comment a user pastes into their own composition file. A
 * first-time reader then looks for a tool that no longer exists.
 *
 * The guard is derived from the code, never from a hardcoded number: the registered names
 * come from `ACP_TOOL_NAMES`, and the docs must mention each of them and must not carry a
 * retired tool name in a call shape.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ACP_TOOL_NAMES } from '../src/registration.ts'

const DOCS = ['README.md', 'README.en.md', 'docs/INSTALL.md']
const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

test('DOC-T-1: every registered tool is documented in each install doc', () => {
  for (const doc of DOCS) {
    const text = read(doc)
    for (const name of ACP_TOOL_NAMES) {
      assert.ok(new RegExp(`\\b${name}\\b`).test(text), `${doc} never mentions the registered tool "${name}"`)
    }
  }
})

test('DOC-T-1: no install doc presents a retired tool as a callable tool', () => {
  // `/acp-prune decompress <blockId>` is still a real subcommand, so only the CALL shape
  // (the name followed by an argument list) claims the tool itself still exists.
  for (const doc of DOCS) {
    const text = read(doc)
    for (const needle of ['decompress(', 'search_context(']) {
      assert.ok(!text.includes(needle), `${doc} still shows the retired call shape "${needle}"`)
    }
  }
})

test('DOC-T-1: the docs never claim a tool count other than what the code registers', () => {
  const staleCount = /four model tools|the four tools|四个模型工具|这四个工具/i
  for (const doc of DOCS) {
    assert.ok(!staleCount.test(read(doc)), `${doc} states a tool count that is not ACP_TOOL_NAMES.length`)
  }
})
