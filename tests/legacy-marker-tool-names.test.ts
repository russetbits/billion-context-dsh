/**
 * Emergency markers written by an older build still name tools that no longer exist.
 *
 * `search_context` and `decompress` were merged into the single `recall` tool, but
 * the summary text is durable: a session folded by a pre-merge build keeps a row
 * saying "use search_context or decompress (see acp_status)". A resumed model
 * reading that row calls a tool the host does not know — in native mode it gets an
 * `unknown tool` error, and in code mode the host parses the unknown name as
 * assistant TEXT, i.e. a call that never happened and no error to notice (rule 21).
 *
 * Measured in real logs (2026-11-29 scan over 75 local sessions): 13 such rows in
 * one session, all still pointing at the retired names.
 *
 * The rewrite happens at the READ surfaces only (projection and the log-rebuilt
 * ledger) and only for text the engine authored by CONTENT, so the appended bytes
 * stay the append-only record and a model-written note keeps its own wording.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ENGINE_SUMMARY_LEAD, SUMMARY_FRAME_PREFIX, projectEvent, retireToolNamesInEngineText } from '../src/messages.ts'
import { rebuildBlockLedger } from '../src/region.ts'

/** Verbatim marker as an older build wrote it (from the live session log). */
const LEGACY_MARKER =
  `${ENGINE_SUMMARY_LEAD}: 16 surface message(s) hidden because the provider rejected ` +
  'the request as exceeding the context window. The originals are intact in the session log — ' +
  'use search_context or decompress (see acp_status) to read them, or re-run the compress tool ' +
  'over this range to write a proper summary.'

test('the retired names in an engine-written marker are rewritten to recall', () => {
  const out = retireToolNamesInEngineText(LEGACY_MARKER)
  assert.ok(out.includes('recall'), 'the pointer must name the tool that actually exists')
  assert.ok(!/search_context|decompress/.test(out), `retired names survive: ${out}`)
  assert.ok(!/recall\s+or\s+recall/.test(out), 'the "X or Y" pair must collapse to one name, not "recall or recall"')
  assert.ok(out.startsWith(ENGINE_SUMMARY_LEAD), 'the provenance lead survives — the framing exemption keys on it')
})

test('a model-written note that happens to mention the old tool names is left alone', () => {
  // The model's own words are not ours to rewrite: a summary saying "used
  // decompress to inspect the log" is a fact about what it did, and the durable
  // text of a model-written block must equal what the model wrote.
  const modelText = '[Model-written summary — not user words]\n## Task\nUsed decompress({ blockId: "b1" }) to read back the range, then compress again.'
  assert.equal(retireToolNamesInEngineText(modelText), modelText)
})

test('projection shows the live tool name and does not frame the engine marker', () => {
  const compactionId = randomUUID()
  const event = {
    type: 'user/message',
    seq: 42,
    time: 0,
    data: createUserMessage({
      content: [{ type: 'text', text: LEGACY_MARKER }],
      source: compactCheckpointSource(compactionId),
    }),
  } as unknown as SessionEvent
  const projected = projectEvent(event)
  assert.equal(projected.length, 1, 'the checkpoint node projects to one message')
  const text = projected[0]!.text
  assert.ok(text.includes('recall'), 'the model-visible text names recall')
  assert.ok(!/search_context|decompress/.test(text), `retired names reach the model: ${text}`)
  assert.ok(!text.startsWith(SUMMARY_FRAME_PREFIX), 'an engine-written marker must not be framed as model-written')
})

test('the log-rebuilt ledger normalizes the same text, so recall/acp_status cannot quote the dead names', () => {
  const compactionId = randomUUID()
  const events = [
    {
      type: 'compaction/summary',
      seq: 7,
      time: 0,
      data: {
        compactionId,
        summary: [{ type: 'text', text: LEGACY_MARKER }],
        shadowedRange: { start: 1, end: 4 },
        shadowedSeqs: [1, 2, 3, 4],
        shadowedTokenCount: 100,
      },
    },
  ] as unknown as SessionEvent[]
  const ledger = rebuildBlockLedger(events)
  assert.equal(ledger.length, 1)
  const entry = ledger[0]!
  assert.ok(entry.summary.includes('recall'), 'the ledger summary the search corpus and acp_status read names recall')
  assert.ok(!/search_context|decompress/.test(entry.summary), `retired names survive in the ledger: ${entry.summary}`)
})
