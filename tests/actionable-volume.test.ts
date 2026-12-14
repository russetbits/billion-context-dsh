/**
 * Actionable fold volume (an earlier pass G8).
 *
 * The kernel `ready` figure sums pending tokens across EVERY compressible
 * fragment. On a barrier-rich live session it printed `ready: T1 816957` over a
 * 98K-token surface — a number no single compliant fold could ever reclaim,
 * because the instruction walls and checkpoint carriers split the stretch into
 * runs under the election minimum and the widest candidate strands the
 * working-set floor. `acp_status` therefore reports the figure a fold could
 * ACTUALLY take, through the same gates.
 *
 * Contracts pinned here (AV-1..AV-5):
 *   AV-1  a barrier-rich surface reports a far smaller actionable number than the
 *         foldable volume summed across all runs (the lie this closes)
 *   AV-2  a clean unguarded run reports its own volume, one run, one candidate
 *   AV-3  a checkpoint carrier splits a run instead of being folded into it
 *   AV-4  when the working-set floor refuses every run the figure is 0 while the
 *         candidate count still says fragments exist
 *   AV-5  the floor reads the WHOLE visible surface (2026-11-29 ruling): catalogs,
 *         instruction copies and summaries count too, and only a fold that would leave
 *         less than the floor in total is refused
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { actionableFoldVolume, surfaceTokens, workingSetSuffixTokens } from '../src/region.ts'
import { MIN_CONDENSE_SPAN_TOKENS } from '../src/region.ts'
import { appendAssistant, appendTurn, appendUser, createTestSession } from './helpers.ts'

/** ~4 chars/token plain prose (same recipe as condense-election.test.ts). */
const prose = (label: string, chars: number): string => {
  const unit = 'alpha beta gamma delta epsilon zeta eta theta '
  return label + ': ' + unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)
}

/**
 * An AGENTS.md injection row in the host shape — a GUARDED wall between runs.
 * Each wall carries its OWN scope, so every one of them is the CURRENT copy of
 * its identity (an earlier pass: only the newest copy of an identity re-injects when
 * folded) and therefore a barrier, not a stale row that merges two runs.
 */
function appendInstruction(session: Session, digest: string): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Instructions v' + digest + ': ' + prose('instr', 800) }],
    source: {
      kind: 'agent-instructions',
      form: 'instructions',
      baseline: true,
      changes: [{ action: 'set', scope: `./dir${digest}\u0000AGENTS.md`, path: 'AGENTS.md', digest }],
    },
  }), { surfaceOp: 'append' }).seq
}

/** A block checkpoint node in the host shape — a permanent fold barrier. */
function appendCheckpoint(session: Session, compactionId: string): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '[Compressed conversation section] ' + prose('cp', 400) }],
    source: { kind: 'compact-checkpoint', compactionId },
  }), { surfaceOp: 'append' }).seq
}

/**
 * Three foldable runs (~10K tokens each) separated by instruction walls, plus a
 * protected tail of three nodes. Nothing inside a run is injected, so a fold of
 * one run re-injects nothing and the run's volume is its net saving.
 */
function walledFixture(id: string, runChars: number): Session {
  const session = createTestSession(id)
  appendTurn(session, 1)
  for (let run = 0; run < 3; run += 1) {
    for (let i = 0; i < 3; i += 1) {
      appendUser(session, prose('u' + run + i, runChars / 3))
      appendAssistant(session, prose('a' + run + i, runChars / 3))
    }
    appendInstruction(session, 'w' + run)
  }
  for (let i = 0; i < 3; i += 1) {
    appendUser(session, prose('tail-u' + i, 2000))
    appendAssistant(session, prose('tail-a' + i, 2000))
  }
  return session
}

test('AV-1: a barrier-rich surface reports far less actionable volume than the summed foldable volume', () => {
  const session = walledFixture('av1', 40000)
  const actionable = actionableFoldVolume(session, 5, { floorTokens: 4000 })
  const total = surfaceTokens(session)
  // The three runs together are the bulk of the surface; ONE fold can only take
  // the largest of them, so the reported figure must be a fraction of the total.
  assert.ok(actionable.tokens > 0, 'some run is foldable')
  assert.ok(actionable.tokens < total / 2, `expected a fraction of ${total}t, got ${actionable.tokens}t`)
  assert.ok(actionable.candidates >= 3, 'the walls must split the surface into at least three runs')
  assert.ok(actionable.tokens <= total - actionable.tokens, 'one fold never reclaims more than it leaves')
})

test('AV-2: a clean unguarded run reports its own volume as one candidate', () => {
  const session = createTestSession('av2')
  appendTurn(session, 1)
  for (let i = 0; i < 6; i += 1) {
    appendUser(session, prose('u' + i, 4000))
    appendAssistant(session, prose('a' + i, 4000))
  }
  // The recent tail (5) plus the last real user turn stay protected, so the
  // actionable volume is the stretch AHEAD of that window — not the whole surface.
  const actionable = actionableFoldVolume(session, 5, { floorTokens: 4000 })
  assert.equal(actionable.candidates, 1, 'one run, no barriers')
  assert.equal(actionable.runs, 1, 'that run clears both gates')
  assert.ok(actionable.tokens > MIN_CONDENSE_SPAN_TOKENS)
  assert.ok(actionable.tokens < surfaceTokens(session), 'the protected tail is not counted')
})

test('AV-3: a checkpoint carrier splits a run rather than being folded into it', () => {
  const session = createTestSession('av3')
  appendTurn(session, 1)
  for (let i = 0; i < 3; i += 1) {
    appendUser(session, prose('u' + i, 4000))
    appendAssistant(session, prose('a' + i, 4000))
  }
  appendCheckpoint(session, 'b1')
  for (let i = 3; i < 6; i += 1) {
    appendUser(session, prose('u' + i, 4000))
    appendAssistant(session, prose('a' + i, 4000))
  }
  for (let i = 0; i < 2; i += 1) {
    appendUser(session, prose('tail-u' + i, 1500))
    appendAssistant(session, prose('tail-a' + i, 1500))
  }
  const actionable = actionableFoldVolume(session, 5, { floorTokens: 6000 })
  assert.equal(actionable.candidates, 2, 'the carrier splits the stretch into two runs')
  assert.ok(actionable.tokens < surfaceTokens(session), 'the carrier node itself is never folded')
})

test('AV-4: a floor that refuses every run reports 0t while still counting the fragments', () => {
  const session = walledFixture('av4', 40000)
  const wsTotal = workingSetSuffixTokens(session)[0] ?? 0
  // A floor only a fold removing the WHOLE working set could satisfy: every run is
  // below it, so nothing is actionable — but the run count still says fragments exist
  // (the distinction `condenseFloorRefusal` makes).
  const actionable = actionableFoldVolume(session, 5, { floorTokens: wsTotal - 100 })
  assert.equal(actionable.tokens, 0, 'no fold survives the floor')
  assert.equal(actionable.runs, 0)
  assert.ok(actionable.candidates >= 3, 'the fragments are still counted')
})

test('AV-5: injected rows neither prop the floor up nor hold it down (a review pass)', () => {
  // A catalog-heavy surface: one 40K-char skill catalog and one instruction baseline,
  // then two small real runs. Under the old real-rows-only caliber a floor just above
  // the surviving real rows refused every run here — which is how a barrier-rich session
  // ended up with nothing available but the cross-barrier distillation, the most
  // expensive rewrite point on the surface (live session, 2026-11-29).
  const session = createTestSession('av5')
  appendTurn(session, 1)
  const inject = (kind: 'skill-catalog' | 'agent-instructions', label: string): void => {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: prose(kind === 'skill-catalog' ? '<available_skills> catalog' : label, 20000) }],
      source: kind === 'skill-catalog'
        ? { kind: 'skill-catalog', form: 'catalog' }
        : {
            kind: 'agent-instructions', form: 'instructions', baseline: true,
            // A distinct scope per copy: the guard protects the newest copy of EACH
            // identity, so same-scope rows would be stale rows that merge the runs
            // (the fixture pitfall pinned above for AV-1..AV-4).
            changes: [{ action: 'set', scope: `./dir${label}\u0000AGENTS.md`, path: 'AGENTS.md', digest: label }],
          },
    }), { surfaceOp: 'append' })
  }
  // Injected rows dominate the surface AND split the real context into two visible
  // runs (the third run's user turn is the protected last real turn).
  inject('skill-catalog', 'instructions-1')
  inject('agent-instructions', 'instructions-1')
  appendUser(session, prose('real-a', 12000))
  appendAssistant(session, prose('real-a-reply', 12000))
  inject('agent-instructions', 'instructions-2')
  appendUser(session, prose('real-b', 12000))
  appendAssistant(session, prose('real-b-reply', 12000))
  inject('agent-instructions', 'instructions-3')
  appendUser(session, prose('real-c', 12000))
  appendAssistant(session, prose('real-c-reply', 12000))
  const wsTotal = workingSetSuffixTokens(session)[0] ?? 0
  const capacityTotal = surfaceTokens(session)
  assert.ok(capacityTotal > wsTotal * 1.5, 'the surface is dominated by injected rows')
  // A floor just below the surviving real rows no longer refuses the runs: what stays
  // visible after the fold (catalogs, instruction copies, block summaries) is still
  // context the next request carries. The last run is protected (active turn + last
  // real user turn), so two runs remain candidates.
  const generous = actionableFoldVolume(session, 1, { floorTokens: wsTotal - 1000 })
  assert.ok(generous.tokens > 0, 'a catalog-heavy surface keeps its runs actionable')
  assert.ok(generous.candidates >= 2, 'the runs are candidates, not invisible')
  // The guard still bites — it just bites on everything that remains visible: a floor
  // above what the widest fold can leave refuses the whole surface.
  const refused = actionableFoldVolume(session, 1, { floorTokens: capacityTotal - MIN_CONDENSE_SPAN_TOKENS })
  assert.equal(refused.tokens, 0, 'a fold that would leave less than the floor is not actionable')
})
