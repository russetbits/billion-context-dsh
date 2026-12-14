/**
 * injection-governance.test — B1 summary source framing (PR #132).
 *
 * A compaction summary is MODEL-WRITTEN text injected as a user message with
 * the same standing as real input. Without a marker, obligation sentences
 * inside summaries read as user directives and the model's own guesses read as
 * user commitments. SUMMARY_FRAME_PREFIX fixes both: applied at creation to
 * BOTH durable writes (compaction/summary event AND the checkpoint node, so
 * log readers and context never diverge) and again at projection as an
 * idempotent safety net for legacy blocks. Real user frames are never touched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SUMMARY_FRAME_PREFIX,
  extractText,
  isCheckpointNode,
  isEngineAuthoredSummary,
  projectEvent,
  withSummaryFramePrefix,
} from '../src/messages.ts'
import { readCompactionSummary, runCompactionTransaction } from '../src/region.ts'
import { eventAtOf, sessionEventsOf } from '../src/session-events.ts'
import { appendUser, buildTextSession, createTestSession } from './helpers.ts'

const ACP_EXTENSION_FIELDS = [
  'tier',
  'kernelBlockId',
  'topic',
  'parentBlockIds',
  'directMessageIds',
  'effectiveMessageIds',
  'verifiedReadings',
] as const

test('B1-1 prefix constant and idempotency', () => {
  // Assert the CONTRACT, not the wording: a test that pins the full sentence has to be
  // edited every time the frame is reworded, which pushes maintainers to skip the edit.
  // What the contract actually requires is that a reader with NO memory of the fold can
  // still tell a human-issued fold from a host-backend auto-fold — live session
  // 2026-11-29, where a frame that only said "model-written summary" was read as the
  // host backend having compacted on its own.
  assert.ok(SUMMARY_FRAME_PREFIX.startsWith('['), 'the frame is a bracketed header line')
  assert.ok(
    /auto|automatic/i.test(SUMMARY_FRAME_PREFIX),
    'the frame must say the fold was NOT automatic — that is the guess that went wrong',
  )
  assert.ok(SUMMARY_FRAME_PREFIX.toLowerCase().includes('not user words'), 'it must deny user provenance')
  assert.ok(/obligations/i.test(SUMMARY_FRAME_PREFIX), 'obligation-like sentences must be flagged for verification')
  assert.ok(SUMMARY_FRAME_PREFIX.includes('recall'), 'the frame must say the originals survive')
  // A second-person author claim is banned outright, not merely discouraged. Two
  // independent reasons from the a review pass: a reader with no memory cannot verify
  // "you wrote this" and fills the gap with a fabricated memory or with trust in the
  // content (the opposite of the "verify obligations" clause), and the claim is FALSE for
  // every block `/acp-prune compress` wrote — those summaries are typed by the operator
  // and go through the same write path.
  assert.doesNotMatch(
    SUMMARY_FRAME_PREFIX,
    /you wrote yourself|you compressed this|your own compress|wrote this yourself/i,
    'the frame must not assert the reader wrote it — false for operator-issued folds, unverifiable for everyone',
  )
  assert.ok(/model or operator|model, operator|by a model|by the operator/i.test(SUMMARY_FRAME_PREFIX),
    'it must name the writer as a category that covers both writers')
  const once = withSummaryFramePrefix('## User goal (verbatim)…')
  assert.ok(once.startsWith(SUMMARY_FRAME_PREFIX))
  assert.ok(once.includes('## User goal'))
  assert.equal(withSummaryFramePrefix(once), once, 'already framed → untouched')
})

test('B1-2 creation-time framing: event and checkpoint node carry the SAME framed text', () => {
  const session = buildTextSession(6)
  const { seqs } = runCompactionTransaction(session, {
    start: 1,
    end: 4,
    shadowedSeqs: [1, 2, 3, 4],
    summary: [{ type: 'text', text: 'Auth system summary with enough detail.' }],
    shadowedTokenCount: 100,
    provider: 'p',
    model: 'm',
  })
  // seqs order: compaction/start, compaction/summary, user/message (node), compaction/end
  const summaryEvent = eventAtOf(session, seqs[1]!)
  assert.equal(summaryEvent.type, 'compaction/summary')
  const eventText = extractText(readCompactionSummary(summaryEvent).summary)
  assert.ok(eventText.startsWith(SUMMARY_FRAME_PREFIX), 'durable event carries the frame')
  assert.match(eventText, /Auth system summary/)
  for (const field of ACP_EXTENSION_FIELDS) {
    assert.ok(!(field in summaryEvent.data), `no top-level ACP member "${field}" (#141 discipline: rawOutput only)`)
  }

  const nodeEvent = eventAtOf(session, seqs[2]!)
  assert.equal(nodeEvent.type, 'user/message')
  const nodeText = extractText((nodeEvent.data as { content?: unknown }).content)
  assert.equal(nodeText, eventText, 'event and node carry IDENTICAL framed text (no prefix/raw split)')
})

test('B1-3 projection-time framing covers legacy checkpoints (unprefixed nodes)', () => {
  // A legacy block written before the feature: plain-text checkpoint node, no frame.
  const session: Session = createTestSession('legacy-session')
  session.append('turn/start', { turn: 1 })
  const event = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Legacy summary without prefix.' }],
    source: { kind: 'plugin', plugin: 'compact' },
  }), { surfaceOp: 'append' })
  assert.equal(isCheckpointNode(event), true, 'classified via the ONE shared predicate (source.plugin=compact)')
  const projected = projectEvent(event)
  assert.equal(projected.length, 1)
  const text = String(projected[0]!.text)
  assert.ok(text.startsWith(SUMMARY_FRAME_PREFIX), 'projection frames legacy blocks too')
  assert.equal(text.split(SUMMARY_FRAME_PREFIX).length - 1, 1, 'exactly one frame')
})

test('B1-4 real user frames are never framed', () => {
  const session = buildTextSession(2)
  appendUser(session, 'This is the user speaking verbatim')
  // sessionEventsOf returns the FROZEN seam snapshot — copy before reversing.
  const human = [...sessionEventsOf(session)].reverse().find((e) => e.type === 'user/message' && (e.data as { source?: { kind?: string } }).source?.kind === 'user')!
  assert.equal(isCheckpointNode(human), false)
  assert.equal(projectEvent(human)[0]!.text, 'This is the user speaking verbatim', 'user words stay verbatim')
})

test('B1-5 rewording the frame must not stack a second header onto an old block', () => {
  // Rewording SUMMARY_FRAME_PREFIX is a DURABLE-FORMAT change: blocks already on disk
  // keep whatever frame they were created with. If the superseded wording is not still
  // recognized, the projection net treats such a block as UNFRAMED and prepends the new
  // header on top of the old one — the stored-vs-projected split rule 18 forbids, and the
  // reader would see two provenance claims naming two different authors. Every frame this
  // engine has ever emitted is listed here, so a future reword that forgets the legacy
  // list turns red instead of quietly re-framing live sessions.
  const superseded = [
    '[Model-written summary — not user words; verify obligations before relying on them. Compressed \u2014 originals via recall.]\n## Task\na block written under that frame',
    '[Model-written summary \u2014 not user words; re-verify any obligations before relying on them]\n## Task\nan even older block',
  ]
  for (const stored of superseded) {
    assert.equal(
      withSummaryFramePrefix(stored),
      stored,
      'a block created under an older frame must project byte-identical, not re-framed',
    )
    // The block ledger keys its `bN` namespace on this predicate; an old block that stops
    // being recognized as ours would fall out of the namespace and be treated as a
    // foreign backend's summary.
    assert.ok(
      isEngineAuthoredSummary(stored),
      'superseded frames must still count as engine-authored so their blocks keep their bN ids',
    )
  }
})
