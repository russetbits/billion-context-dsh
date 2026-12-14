/**
 * Locks the acp-kernel built-in token counter as CJK-aware (issue #203, part of
 * the issue #152 calibration audit).
 *
 * Background — why this file exists. The #152 audit raised the suspicion that
 * an UNCONFIGURED engine (no `config.countTokens`) runs the kernel on a flat
 * chars/4 counter while every model-visible face (nudge breakdown, range table,
 * acp_status) prices with the CJK-aware `defaultCountTokens` — which would
 * misprice CJK-heavy sessions by up to 4×. On v0.2.26 with the pinned
 * acp-kernel@0.0.63 and @0.0.101 the suspicion does NOT hold: `createCore` resolves
 * `ports.countTokens ?? defaultCountTokens` (verified in the bundled source),
 * so the empty ports object src/index.ts builds when unconfigured already lands
 * on the CJK-aware counter. Only THREE flat chars/4 sites survive in the kernel,
 * and none of them can misprice anything the model reads:
 *  - `computeContextBreakdown`'s `countTokens ??` fallback — its only caller is
 *    `decideNudge`, whose `NudgeInput.countTokens` is required and is fed
 *    `ctx.countTokens` by the pipeline, so the `??` arm never runs;
 *  - `estimateTextTokens` in `src/kernel/recommend.ts` — the default parameter of
 *    `computeProtectedRefs` / `buildCompressibleRanges`, and the pipeline's
 *    `recommendNode` passes `ctx.countTokens` at both call sites;
 *  - `formatTierTargetBlocks` in `src/kernel/nudge-text.ts` prices each block
 *    summary with `Math.ceil(len / 4)`, a ~4× CJK underestimate, but
 *    `replaceTierTrigger` (`src/nudge.ts`) replaces the whole tier-trigger
 *    segment — that block list included — before the nudge reaches the model, so
 *    those digits are never read.
 * The two names this header used to carry, `renderWithSnapshot` and
 * `applyAbsorb`, no longer exist at all: the snapshot renderer was folded away
 * and the absorb/crush/ccr seam was deleted in an earlier pass (§4b), so the claim
 * "unreachable on every engine path" was inherited from a tree that no longer
 * has those call sites. The ledger below is therefore pinned mechanically, not
 * by prose. What was missing is
 * a guard for the invariant the whole audit depends on — that is this file.
 *
 * The fixture is driven through the engine's own feeding pattern
 * (`allLogMessages` projection + `kernelConfigFor` config, the same inputs the
 * pre-step path hands to `processTurn`), so a future kernel bump that flips
 * the built-in default — or any change to how ranges are priced — turns these
 * asserts red during the §4b bump review instead of drifting silently.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore, createInitialState, defaultCountTokens } from '../src/kernel/index.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { allLogMessages } from '../src/messages.ts'
import { kernelConfigFor } from '../src/config.ts'
import { appendAssistant, appendToolCall, appendToolResult, appendTurn, appendUser, createTestSession, testCore } from './helpers.ts'

// A realistic CJK work paragraph (the project's own subject matter); repeated
// to size each message. Deliberately dense in \u4e00-\u9fff characters so the
// two counters separate maximally: CJK-aware counts 1 char/token there, flat
// chars/4 counts 0.25.
const SENTENCE =
  '上下文压缩需要在保留关键细节的同时回收上下文空间让长任务持续稳定地推进而不会耗尽模型的窗口容量这是一个反复出现的工程问题'

function cjkText(seed: string, totalChars: number): string {
  const base = `${SENTENCE}第${seed}段记录了一次完整的压缩决策过程包括边界选择摘要书写和校验读取。`
  let out = ''
  while (out.length < totalChars) out += base
  return out.slice(0, totalChars)
}

/** Six CJK-heavy work turns (user / assistant / tool call / tool result each). */
function buildCjkSession(): Session {
  const session = createTestSession('cjk-count-tokens')
  const sizes = { u: 600, a: 900, c: 300, r: 1500 }
  for (let turn = 1; turn <= 6; turn += 1) {
    appendTurn(session, turn)
    appendUser(session, cjkText(`u${turn}`, sizes.u))
    appendAssistant(session, cjkText(`a${turn}`, sizes.a), turn, 1)
    appendToolCall(session, cjkText(`c${turn}`, sizes.c), `call_${turn}`, turn, 2)
    appendToolResult(session, cjkText(`r${turn}`, sizes.r), `call_${turn}`, turn, 3)
  }
  return session
}

interface NudgeProbe {
  readonly rangeTokens: number[]
  readonly total: number
  readonly shouldInject: boolean
  readonly tier: number | null
  readonly reason: string
  readonly minCompressRange: number
  readonly pendingT1: number
}

/**
 * Run one kernel over the CJK fixture exactly the way the engine feeds it.
 * `tokenCount` is an independent processTurn input (in production the host
 * meter reports the WHOLE session, not just the log slice being fed); 100000
 * puts usage at 78% of the 128K window — over the shipped 0.70 OVER-LIMIT
 * line and under the 0.85 emergency line. What this fixture discriminates is PRICING, not
 * the gate: the injection now keys on the change record, so both counters inject; the
 * per-range floor below is what a flat counter cannot buy.
 * min-benefit gate lives, is actually exercised.
 */
function probeWith(ports: Record<string, unknown>, label: string): NudgeProbe {
  const kernel = createCore(ports)
  // The engine's shipped defaults: 128K window plus the 0.70/0.85 nudge thresholds
  // DEFAULT_CONFIG carries when nothing is configured (src/index.ts).
  const config = kernelConfigFor({
    modelContextLimit: 128000,
    nudgeMaxContextLimitPct: 0.7,
    nudgeEmergencyThresholdPct: 0.85,
    // 本探针测的是每 range 的计数口径，不是 benefit floor。
  })
  const turn = kernel.processTurn({
    messages: allLogMessages(buildCjkSession()),
    state: createInitialState(),
    config,
    tokenCount: 100000,
  })
  const nudge = turn.nudge
  assert.ok(nudge, `${label}: the pipeline always produces a nudge decision`)
  const ranges = nudge.compressibleRanges
  return {
    rangeTokens: ranges.map((range) => range.tokens),
    total: ranges.reduce((sum, range) => sum + range.tokens, 0),
    shouldInject: nudge.shouldInject,
    tier: nudge.tier,
    reason: nudge.reason,
    minCompressRange: config.compress.minCompressRange,
    pendingT1: nudge.breakdown.pendingT1,
  }
}

test('an unconfigured engine core prices CJK content with the CJK-aware counter, not flat chars/4', () => {
  // `testCore()` is exactly what src/index.ts builds when `config.countTokens`
  // is unset. Its range pricing must be byte-for-byte the CJK-aware counter's,
  // and clearly apart from flat chars/4 — both the counter identity and the
  // fixture's discriminating power pinned at once.
  const emptyPorts = probeWith({}, 'empty ports')
  const explicit = probeWith({ countTokens: defaultCountTokens }, 'explicit defaultCountTokens')
  const flatFour = probeWith({ countTokens: (text: string) => Math.ceil(text.length / 4) }, 'flat chars/4')

  assert.ok(emptyPorts.rangeTokens.length > 0, 'the fixture offers compressible ranges')
  assert.ok(emptyPorts.total > 0, 'the offered ranges carry tokens')
  assert.deepEqual(
    emptyPorts.rangeTokens,
    explicit.rangeTokens,
    'the empty-port core must price every compressible range identically to an explicit defaultCountTokens core',
  )
  assert.notDeepEqual(
    flatFour.rangeTokens,
    emptyPorts.rangeTokens,
    'flat chars/4 pricing must diverge from the built-in default on this CJK fixture',
  )
  assert.ok(
    emptyPorts.total >= 2 * flatFour.total,
    `the fixture must discriminate strongly between the counters (CJK-aware ${emptyPorts.total} vs flat ${flatFour.total})`,
  )
})

test('the CJK-aware counter buys an effective range; flat chars/4 cannot', () => {
  // The user-visible consequence of the counter choice. The injection gate is now a
  // single movement record, so it no longer discriminates — what a flat counter
  // loses is the PER-RANGE floor: ranges priced below `minCompressRange` drop out of
  // the merge, leaving an empty table for the model to act on. The CJK-aware counter
  // clears that floor with margin (measured 6460 vs a 1250-token floor on this
  // fixture); flat chars/4 underprices the same content under it.
  const cjk = probeWith({}, 'CJK-aware')
  assert.equal(cjk.tier, 1, 'the nudge targets tier-1 compression')
  assert.ok(
    cjk.pendingT1 >= 1.25 * cjk.minCompressRange,
    `pending T1 (${cjk.pendingT1}) must clear the per-range floor (${cjk.minCompressRange}) with margin`,
  )
  assert.ok(cjk.rangeTokens.length > 0, 'the CJK-aware core offers the model something to fold')

  const flatFour = probeWith({ countTokens: (text: string) => Math.ceil(text.length / 4) }, 'flat chars/4')
  assert.ok(
    flatFour.pendingT1 < flatFour.minCompressRange,
    `flat chars/4 must price the same content below the floor (${flatFour.pendingT1} vs ${flatFour.minCompressRange})`,
  )
  assert.equal(flatFour.rangeTokens.length, 0, 'nothing survives the floor → no range table for a flat counter')
  // Pricing never decides WHEN to speak (the change gate does), but an EMPTY range
  // table used to inject anyway — the model was handed `Compressible ranges (0,
  // oldest first):` and asked to act on nothing (audit 2026-12-15, P2). A ready
  // gate with nothing to fold now stays silent; a flat counter reaches that state
  // here, and the CJK-aware one does not.
  assert.equal(flatFour.shouldInject, false, 'an empty range table does not inject')
})
/**
 * K-CAL-2: the flat chars/4 ledger. Rule 1 says token estimation must go through
 * `defaultCountTokens`, so every `chars / 4` division left in the tree needs a
 * written reason for why it cannot misprice anything the model reads. This is
 * the machine-readable version of the header above — a new flat-4 site, a moved
 * one, or a deleted one all turn it red, instead of leaving the prose to drift
 * the way the header's `renderWithSnapshot` / `applyAbsorb` claim did.
 */
const FLAT_FOUR = /\.length\s*\/\s*4\b/
const FLAT_FOUR_LEDGER = new Map<string, string>([
  [
    'src/kernel/compress.ts#computeContextBreakdown',
    'unreachable `??` arm: decideNudge requires countTokens and the pipeline feeds it ctx.countTokens',
  ],
  [
    'src/kernel/recommend.ts#estimateTextTokens',
    'unreachable default parameter: recommendNode passes ctx.countTokens to computeProtectedRefs and buildCompressibleRanges',
  ],
  [
    'src/kernel/nudge-text.ts#formatTierTargetBlocks',
    'live flat pricing of block summaries, but replaceTierTrigger (src/nudge.ts) replaces the whole tier-trigger segment before the model reads the nudge',
  ],
])

function enclosingDeclaration(lines: string[], index: number): string {
  for (let i = index; i >= 0; i -= 1) {
    const fn = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/.exec(lines[i] ?? '')
    if (fn) return fn[1]
    const constFn = /^(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*[:=]/.exec(lines[i] ?? '')
    if (constFn) return constFn[1]
  }
  return 'top-level'
}

function flatFourSites(): string[] {
  const root = fileURLToPath(new URL('../src', import.meta.url))
  const sites: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (!entry.name.endsWith('.ts')) continue
      const rel = `src/${path.slice(root.length + 1)}`
      const lines = readFileSync(path, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (FLAT_FOUR.test(line)) sites.push(`${rel}#${enclosingDeclaration(lines, i)}`)
      })
    }
  }
  walk(root)
  return sites.sort()
}

test('K-CAL-2: every chars/4 pricing site in src/ is on the documented ledger', () => {
  const sites = flatFourSites()
  assert.ok(sites.length > 0, 'the ledger would pass vacuously if no flat-4 site exists — recount the regex')
  for (const site of sites) {
    const reason = FLAT_FOUR_LEDGER.get(site)
    assert.ok(
      reason !== undefined,
      `new or moved flat chars/4 pricing at ${site} — rule 1 requires CJK-aware pricing, so add a written reason for why it cannot misprice anything the model reads, or route it through the injected counter`,
    )
    assert.ok(reason.length > 20, `${site}: the ledger reason must say WHY it is safe, not just name it`)
  }
  const extra = [...FLAT_FOUR_LEDGER.keys()].filter((key) => !sites.includes(key))
  assert.deepEqual(extra, [], 'the ledger names flat-4 sites that no longer exist — the header prose above is now stale too')
})
