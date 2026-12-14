/**
 * `nativeCompactLanguage` — the host backend's summary prose, rewritten on the
 * `llm/stream` waterfall.
 *
 * `compaction-basic` is deliberately NOT disposed (the preset realm mounts it as its
 * only `compaction` provider and `/compact` waits on it — see
 * tests/disable-basic.test.ts), so every fold it owns writes English prose from
 * `COMPACTION_INSTRUCTION` (`dsh-compaction-basic/lib/index.js:274`), appended as the
 * FINAL user message of the request the host builds for the summary call (`:330-337`).
 *
 * Two contracts this file pins, because both are host facts the engine cannot see at
 * compile time:
 *  1. the MARKER sentence — if the host rewords it, the rewrite silently stops and
 *     summaries go back to English with every unit test green;
 *  2. the cordis waterfall hands every listener the SAME payload slot
 *     (`@deepseek-ai/cordis/lib/index.js:317`: `next()` re-invokes the following
 *     listener with `args` unchanged), so the interception must be an IN-PLACE edit of
 *     `options.messages`, and the host's `deepFreeze` covers only the appended
 *     instruction message (`dsh-compaction-basic/lib/index.js:331`) — never the array.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { AcpCompactionEngine, resolveAcpConfig } from '../src/index.ts'
import {
  NATIVE_COMPACTION_INSTRUCTION_ZH,
  NATIVE_COMPACTION_MARKER,
  applyNativeCompactionLanguage,
  isNativeCompactionInstruction,
  nativeCompactionMessageIndexOf,
} from '../src/native-compact.ts'

/** The text a carrier holds, read the way the engine reads it (string or text blocks). */
const carrierText = (message: { content?: unknown }): string =>
  typeof message.content === 'string'
    ? message.content
    : (message.content as { text?: string }[]).map((b) => b.text ?? '').join('')

/** Mirrors the host carrier exactly: final user message, ONE text block, frozen. */
const HOST_INSTRUCTION = [
  `${NATIVE_COMPACTION_MARKER}. Create a handoff summary for another LLM that will resume the task.`,
  '',
  'Include:',
  '- Current progress and key decisions made',
  '- Important context, constraints, or user preferences',
  '- What remains to be done (clear next steps)',
  '- Any critical data, examples, or references needed to continue',
  '',
  'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
  '',
  '- Output only the checkpoint text: do not call any tool.',
  '- If the conversation contains an earlier summary block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.',
].join('\n')

type WireMessage = { role: string; content: unknown }

function hostRequest(): { provider: string; model: string; messages: WireMessage[]; maxTokens: number } {
  return {
    provider: 'deepseek',
    model: 'deepseek-v4',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
      { role: 'user', content: [{ type: 'text', text: 'do the thing' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'did it' }] },
      // The host deepFreezes this carrier; the rewrite must copy, not mutate it.
      Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: HOST_INSTRUCTION }]) }) as WireMessage,
    ],
    maxTokens: 4096,
  }
}

test('NC-1: the marker still marks the host instruction in the installed backend', async (t) => {
  // Pin the contract against REAL host source, never against a copy we keep. Two places
  // can supply it: the peer resolved from this checkout, or the RUNNING HOST's own tree
  // (`dsh` ships compaction-basic as its dependency) — point the probe at that with
  // `DSH_HOST_MODULES=<host>/node_modules` so a dev checkout that never installs the
  // peer still verifies the host line it is about to run against.
  // No source found is a real SKIP, never a green pass: a silent `return` here is exactly
  // how a host reword would ship unnoticed.
  const require = createRequire(import.meta.url)
  const candidates = [
    '@deepseek-ai/dsh-compaction-basic/lib/index.js',
    process.env.DSH_HOST_MODULES
      ? `${process.env.DSH_HOST_MODULES}/@deepseek-ai/dsh-compaction-basic/lib/index.js`
      : '',
  ].filter(Boolean)
  let source: string | undefined
  for (const candidate of candidates) {
    try {
      source = readFileSync(require.resolve(candidate), 'utf8')
      break
    } catch {
      // this place has no host copy of the backend — try the next
    }
  }
  if (source === undefined) {
    return t.skip(
      `no @deepseek-ai/dsh-compaction-basic source on this machine (looked for: ${candidates.join(', ')}); ` +
        'the marker contract is UNPINNED here — set DSH_HOST_MODULES to the host\'s node_modules directory',
    )
  }
  assert.ok(source.includes(NATIVE_COMPACTION_MARKER),
    `host compaction instruction no longer carries "${NATIVE_COMPACTION_MARKER}" — the rewrite would silently restore English summaries`)
  assert.ok(source.includes('Be concise, structured, and focused'),
    'the English template the rewrite exists to replace has moved — re-check NATIVE_COMPACTION_INSTRUCTION_ZH against the host template')
})

test('NC-2: detection matches the final user carrier and nothing else', () => {
  const request = hostRequest()
  assert.equal(nativeCompactionMessageIndexOf(request.messages), 3)
  assert.equal(carrierText(request.messages[3]!), HOST_INSTRUCTION)
  assert.ok(isNativeCompactionInstruction(HOST_INSTRUCTION))
  assert.ok(!isNativeCompactionInstruction('summarize this please'))
  // An instruction that appears in assistant output (a quoted template) is not a
  // compaction call: only user carriers match, and the LAST one wins.
  const quoted = { messages: [{ role: 'user', content: HOST_INSTRUCTION }, { role: 'assistant', content: HOST_INSTRUCTION }] }
  assert.equal(nativeCompactionMessageIndexOf(quoted.messages), 0)
  assert.equal(carrierText(quoted.messages[0]!), HOST_INSTRUCTION)
})

test('NC-3: a request with no instruction is refused, not rewritten', () => {
  const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
  assert.equal(nativeCompactionMessageIndexOf(plain.messages), null)
  assert.equal(applyNativeCompactionLanguage(plain, NATIVE_COMPACTION_INSTRUCTION_ZH), false)
  assert.deepEqual(plain.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    'an ordinary conversation request must pass through byte-identical')
})

test('NC-4: applyNativeCompactionLanguage edits IN PLACE and leaves everything else alone', () => {
  const request = hostRequest()
  const messages = request.messages
  const history = messages.slice(0, 3)
  const carrier = messages[3]

  assert.equal(applyNativeCompactionLanguage(request, NATIVE_COMPACTION_INSTRUCTION_ZH), true)

  // Same array object — the waterfall's next listener and the adapter both read this one.
  assert.equal(request.messages, messages, 'the messages array must be the same object the host built')
  assert.notEqual(messages[3], carrier, 'the instruction carrier is replaced, never mutated (it is frozen)')
  assert.equal(isNativeCompactionInstruction((carrier.content as { text: string }[])[0].text), true,
    'the frozen original keeps its English text untouched')
  // The whole rest of the request is untouched: route, cap, and the replayed prefix.
  assert.equal(request.provider, 'deepseek')
  assert.equal(request.model, 'deepseek-v4')
  assert.equal(request.maxTokens, 4096)
  assert.deepEqual(messages.slice(0, 3), history, 'the replayed conversation prefix must stay byte-identical (warm cache)')
  assert.ok(!isNativeCompactionInstruction((messages[3].content as { text: string }[])[0].text),
    'the rewrite no longer matches the marker — a replayed request is therefore idempotent')
})

test('NC-5: a multi-block carrier keeps its sibling blocks', () => {
  const request = {
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'a preamble the engine must not touch' },
        { type: 'text', text: HOST_INSTRUCTION },
        { type: 'image', image: 'base64' },
      ],
    }],
  }
  assert.equal(applyNativeCompactionLanguage(request, NATIVE_COMPACTION_INSTRUCTION_ZH), true)
  const blocks = request.messages[0].content as { type: string; text?: string }[]
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].text, 'a preamble the engine must not touch')
  assert.equal(blocks[1].text, NATIVE_COMPACTION_INSTRUCTION_ZH)
  assert.equal(blocks[2].type, 'image')
})

test('NC-6: a string carrier stays a string carrier', () => {
  const request = { messages: [{ role: 'user', content: HOST_INSTRUCTION }] }
  assert.equal(applyNativeCompactionLanguage(request, NATIVE_COMPACTION_INSTRUCTION_ZH), true)
  assert.equal(request.messages[0].content, NATIVE_COMPACTION_INSTRUCTION_ZH)
})

test('NC-7: the rewrite keeps the English headings and the structural contract', () => {
  // The headings are OURS, not the host's: host 0.3.0 asks for free-form "Include:" items
  // and keys its prior-checkpoint merge rule on the summary BLOCK, not on section titles.
  // They stay verbatim English so a host-written checkpoint remains readable to a model
  // that was told nothing about a language switch.
  for (const heading of [
    '## Primary Request and Intent', '## Key Technical Concepts', '## Files and Code',
    '## Errors and Fixes', '## Pending Jobs', '## Current Work', '## Next Step', '## Critical Context',
  ]) {
    assert.ok(NATIVE_COMPACTION_INSTRUCTION_ZH.includes(heading), `heading ${heading} must stay verbatim English`)
  }
  assert.ok(NATIVE_COMPACTION_INSTRUCTION_ZH.includes('你正在生成'), 'the prose itself is Chinese')
  assert.ok(!/Write concise English engineering prose|terse bullets, not prose paragraphs/i.test(NATIVE_COMPACTION_INSTRUCTION_ZH),
    'the English prose rule must not survive the rewrite')
  assert.ok(NATIVE_COMPACTION_INSTRUCTION_ZH.includes('文件路径、函数名、标识符、报错原文、数值与命令保留英文逐字'),
    'paths, identifiers, error strings and values stay verbatim English')
  assert.ok(NATIVE_COMPACTION_INSTRUCTION_ZH.includes('(none)'), 'empty sections stay "(none)"')
})

test('NC-8: the module exports one rewrite path, not a pure twin that can never fire', async () => {
  // A copied request is a value the waterfall's later listeners never read, so a
  // second, non-mutating rewrite function is not an alternative — it is dead code that
  // tests would keep green while the live path did nothing. Pinned so it stays gone.
  const surface = Object.keys(await import('../src/native-compact.ts')).sort()
  assert.deepEqual(surface, [
    'NATIVE_COMPACTION_INSTRUCTION_ZH',
    'NATIVE_COMPACTION_MARKER',
    'applyNativeCompactionLanguage',
    'isNativeCompactionInstruction',
    'nativeCompactionMessageIndexOf',
  ].sort(), 'native-compact must expose exactly the live interception surface')
})

test('NC-9: wiring — the rewrite fires on llm/stream only when the config asks', async () => {
  // The waterfall is the real cordis dispatch, so this proves the in-place edit is
  // what the inner adapter actually receives — the whole feature hangs on that.
  const instructionRequest = (): { provider: string; model: string; messages: WireMessage[] } => ({
    provider: 'deepseek',
    model: 'deepseek-v4',
    messages: [{ role: 'user', content: [{ type: 'text', text: HOST_INSTRUCTION }] }],
  })
  type Waterfall = { events: { waterfall(name: string, payload: unknown, inner: () => void): Promise<void> } }
  const run = (ctx: Context, payload: unknown): Promise<void> =>
    (ctx as never as Waterfall).events.waterfall('llm/stream', payload, () => undefined)
  const firstText = (request: { messages: WireMessage[] }): string =>
    (request.messages[0].content as { text: string }[])[0].text

  const off = new Context()
  new AcpCompactionEngine(off, {})
  assert.equal(resolveAcpConfig({}).nativeCompactLanguage, 'off', 'default is off: no request is touched')
  const untouched = instructionRequest()
  await run(off, untouched)
  assert.ok(isNativeCompactionInstruction(firstText(untouched)), 'config off must leave the host instruction English')

  const zh = new Context()
  new AcpCompactionEngine(zh, { nativeCompactLanguage: 'zh' })
  const rewritten = instructionRequest()
  await run(zh, rewritten)
  assert.equal(firstText(rewritten), NATIVE_COMPACTION_INSTRUCTION_ZH, 'the inner of the waterfall sees the rewrite')

  // An ordinary request on the same mount is untouched.
  const ordinary = { provider: 'deepseek', model: 'deepseek-v4', messages: [{ role: 'user', content: [{ type: 'text', text: 'normal turn' }] }] }
  await run(zh, ordinary)
  assert.equal(firstText(ordinary), 'normal turn')
})
