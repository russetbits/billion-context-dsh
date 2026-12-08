/**
 * RAW-W — the wiring guards for the provider-caliber pressure figure.
 *
 * The 991-test suite could not see the original defect. Every nudge test built
 * a kernel `Config` by hand and fed it to `processTurn`, so a call site that
 * simply FORGOT to hand `modelContextRawLimit` to `buildNudge` failed nothing:
 * the whole caliber change was inert in production (found by adversarial
 * review, live 2026-12-07). These tests watch the WIRING, not the arithmetic.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { kernelConfigFor } from '../src/config.ts'

const repo = new URL('..', import.meta.url)

/**
 * The exact source text of applyHostCeiling's below-10% branch.
 *
 * Anchored by ONE regex over the whole `if` HEAD and its closing brace, not by
 * chained `indexOf` probes into neighbouring literals: a probe whose target text
 * is reworded returns -1, and `indexOf(needle, -1)` silently restarts at 0, so
 * the slice covers unrelated code and the assertions below judge the wrong bytes
 * (it went red on a reword only because that stretch happened to contain the
 * very field being searched for). The regex fails loudly instead.
 */
function belowTenPercentBranch(): string {
  const src = readFileSync(new URL('src/index.ts', repo), 'utf8')
  const m = src.match(
    /if \(ceiling < Math\.max\(1024, Math\.floor\(raw \* 0\.1\)\)\) \{[\s\S]*?\n    \}/,
  )
  assert.ok(
    m,
    'applyHostCeiling must keep its below-10% guard in shape `if (ceiling < Math.max(1024, Math.floor(raw * 0.1))) { … }` — this test reads that branch, so a reword must fail loudly rather than drift',
  )
  return m[0]
}

test('RAW-W1: kernelConfigFor forwards both caliber fields', () => {
  const config = kernelConfigFor({
    modelContextLimit: 234_000,
    modelContextRawLimit: 300_000,
    outputReservationTokens: 66_000,
  })
  assert.equal(config.modelContextLimit, 234_000)
  assert.equal(config.modelContextRawLimit, 300_000)
  assert.equal(config.outputReservationTokens, 66_000)
})

test('RAW-W2: the operator escape hatch still wins over the engine value', () => {
  // Six production call sites ALWAYS pass a window-derived value, so writing
  // `coreOverrides` first would make this documented escape hatch a switch
  // that can never be flipped.
  const config = kernelConfigFor({
    modelContextLimit: 234_000,
    modelContextRawLimit: 300_000,
    outputReservationTokens: 66_000,
    coreOverrides: { modelContextRawLimit: 400_000, outputReservationTokens: 1 },
  })
  assert.equal(config.modelContextRawLimit, 400_000)
  assert.equal(config.outputReservationTokens, 1)
})

test('RAW-W3: omitting the fields preserves the pre-change semantics', () => {
  const config = kernelConfigFor({ modelContextLimit: 234_000 })
  assert.equal(config.modelContextRawLimit, undefined)
  assert.equal(config.outputReservationTokens, undefined)
})

test('RAW-W4: every production call site hands the caliber to the kernel', () => {
  // Structural guard: the engine resolves the window ONCE and maps it onto the
  // kernel config at each entry point. A call site that drops either field
  // silently reverts to the sustainable denominator — invisible to every unit
  // test that builds its own Config.
  const callSites: Array<[string, string]> = [
    ['src/index.ts', 'buildNudge('],
    ['src/index.ts', 'private async compactForOverflow'],
    ['src/index.ts', 'private async emergencyNoActionFold'],
    ['src/status.ts', 'const config = kernelConfigFor('],
    ['src/commands.ts', 'const config = kernelConfigFor('],
    ['src/condense-apply.ts', 'const config = kernelConfigFor('],
  ]
  for (const [file, anchor] of callSites) {
    const src = readFileSync(new URL(file, repo), 'utf8')
    const at = src.indexOf(anchor)
    assert.ok(at >= 0, `${file}: anchor "${anchor}" must exist`)
    const window = src.slice(at, at + 2_400)
    assert.match(
      window,
      /modelContextRawLimit:/,
      `${file} (${anchor}) must pass modelContextRawLimit — the nudge is otherwise measured against the sustainable budget`,
    )
    assert.match(
      window,
      /outputReservationTokens:/,
      `${file} (${anchor}) must pass outputReservationTokens`,
    )
    assert.match(
      window,
      /hostCompactionCeilingTokens:/,
      `${file} (${anchor}) must pass hostCompactionCeilingTokens — the emergency line otherwise races the host's own fold`,
    )
  }
})

test('RAW-W5: no call site flattens an undisclosed reservation into 0 silently', () => {
  // `window.outputReserved ?? 0` is deliberate (the kernel treats 0 as "no
  // reservation disclosed" and the pct line then governs), but the flattening
  // must stay visible: a future edit that starts treating 0 as a real zero
  // would move the emergency line to the raw window and nothing would blink.
  const src = readFileSync(new URL('src/index.ts', repo), 'utf8')
  assert.match(src, /window\.outputReserved \?\? 0/)
})

test('RAW-W6: the degenerate-ceiling branch carries NO caliber fields at all', () => {
  // A ceiling below 10% of the raw window is BROKEN CONFIG, not an earlier
  // warning — applyHostCeiling ignores it, and the branch must neither apply
  // it as the limit nor leak it to the kernel as a decision line (the kernel
  // runs its own degeneracy test, RAW-8; this pins the WIRING side).
  const returns = belowTenPercentBranch()
  assert.match(returns, /return window/)
  assert.doesNotMatch(
    returns,
    /hostCeilingComputed|hostHeadroom:|modelContextRawLimit|outputReserved/,
    'the below-10% branch returns the window untouched — no caliber field may leak',
  )
})

test('RAW-W7: the below-10% branch keeps the whole window unchanged', () => {
  // The ignored ceiling must not rebase rawLimit/outputReserved either — a
  // half-applied window (raw from one branch, limit from another) would be a
  // third caliber.
  const returns = belowTenPercentBranch()
  assert.doesNotMatch(returns, /rawLimit:|limit:|outputReserved:/)
})
