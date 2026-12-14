import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '@deepseek-ai/dsh-session'
import { buildStatusReport, defaultCountTokens } from '../src/kernel/index.ts'
import { AcpStateStore } from '../src/state.ts'
import { createTestSession } from './helpers.ts'

/**
 * The host can fold a block's OWN summary node away while state still marks the block `active`.
 * A durable-replace host (DSH) does exactly that, and the overview row then billed text no
 * request carries: a live session read `218K summaries` next to a 106K prompt, its own sections
 * summing past the total they were printed under. The engine hands the kernel the ids whose
 * carriers are still on the surface (`StatusReportOptions.visibleSummaryIds`).
 */
function stateWithTwoBlocks(session: Session) {
  const state = new AcpStateStore().stateFor(session)
  const block = (blockId: string, summary: string) => ({
    blockId,
    runId: 'run-' + blockId,
    tier: 1 as const,
    topic: blockId,
    summary,
    directMessageIds: [blockId],
    effectiveMessageIds: [blockId],
    directBlockIds: [],
    compressedTokens: 500,
    createdAt: 0,
    survivedCount: 0,
    generation: 0 as const,
    active: true,
  })
  state.blocks.push(block('b1', 'x'.repeat(2400)), block('b2', 'y'.repeat(400)))
  return state
}

/** The `summaries` figure from the overview row (`… | 1.2K summaries (…)`). */
function summariesFigure(report: string): number {
  const match = report.match(/([\d.]+[KkMm]?) summaries \(/)
  assert.ok(match, 'the overview row carries a summaries figure:\n' + report)
  const raw = match[1]!.replace(/[KkMm]/, '')
  const scale = match[1]!.toLowerCase().includes('k') ? 1000 : match[1]!.toLowerCase().includes('m') ? 1e6 : 1
  return Number(raw) * scale
}

test('K-REPORT-1: visibleSummaryIds drops a block whose carrier left the request', () => {
  const session = createTestSession('summary-carriers')
  const state = stateWithTwoBlocks(session)

  // No option = the host makes no distinction (an in-memory host really has none): every active
  // block is billed. That is the pre-existing contract and must stay intact.
  const all = buildStatusReport(state, [], defaultCountTokens, {})
  const both = summariesFigure(all)
  assert.ok(both > 0, 'both summaries are counted when the host passes no carrier set')

  // b1's checkpoint node was folded away by a later fold, so its summary text is not in the
  // prompt any more. Only b2's carrier survives (b2 is a sixth the size of b1, so the drop is
  // unmistakable rather than a rounding difference).
  const visible = buildStatusReport(state, [], defaultCountTokens, { visibleSummaryIds: new Set(['b2']) })
  const shown = summariesFigure(visible)
  assert.ok(shown > 0, 'the surviving carrier is still counted')
  assert.ok(shown < both / 2, `a folded-away carrier is not billed (${both} → ${shown})`)
})
