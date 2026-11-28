import { test } from "node:test"
import assert from "node:assert/strict"
import type { Session } from "@deepseek-ai/dsh-session"
import { calibrateRequestPair, pairedInflation, requestOverhead, setCalibrationAnchor } from "../src/usage.ts"

/**
 * The anchor is dated by the newest seq the session recorded — the max of the surface tail and
 * the log tail, because a `surfaceOp: replace` splices its seq IN PLACE (the surface tail can
 * sit BELOW the log's newest event) and an `assistant/attempt` billed row is not a surface node
 * at all (a review pass). So the fixture carries both knobs: `nodes` for the surface and
 * `logTail` for the newest event, advanced independently.
 */
function makeSession(startSeq: number, logTail = startSeq) {
  const state = { logTail }
  const session = {
    surface: { nodes: [1, startSeq] as number[] },
    snapshotEvents: () => [{ seq: state.logTail }],
  } as unknown as Session
  const setSurface = (seq: number) => {
    ;(session.surface as unknown as { nodes: number[] }).nodes = [1, seq]
  }
  return {
    session,
    /** Move the surface tail and the log tail together (the normal step case). */
    advance: (seq: number) => {
      setSurface(seq)
      state.logTail = seq
    },
    /** Move them apart: an interior replace keeps the surface tail low while the log grows. */
    advanceSplit: (surfaceSeq: number, logSeq: number) => {
      setSurface(surfaceSeq)
      state.logTail = logSeq
    },
  }
}

/**
 * a review pass S2: the pair must describe ONE request. The newest usage row on the
 * log belongs to the PREVIOUS step, so the surface it was built from is the surface of
 * that step — pairing it with the current, larger surface would shrink both the tokenizer
 * ratio and the absolute overhead toward zero, which is the direction that lets a fold
 * that still overflows be accepted.
 */
test("the calibration pair compares the billed request with the PREVIOUS step surface", () => {
  const { session, advance } = makeSession(100)
  // First pre-step: no anchor yet, nothing recorded — the caller keeps the fallback.
  calibrateRequestPair(session, 0, 0, 100_000)
  assert.equal(pairedInflation(session), undefined)
  assert.equal(requestOverhead(session), 0)
  // Second pre-step: the usage row (130_000) belongs to the request built from 100_000,
  // not from the 112_000 this step sees. Its seq (120) is newer than the anchor seq (100).
  advance(120)
  calibrateRequestPair(session, 130_000, 120, 112_000)
  const pair = pairedInflation(session)
  assert.ok(pair !== undefined)
  assert.ok(pair! >= 1.29 && pair! <= 1.31, `ratio ${pair}`)
  assert.equal(requestOverhead(session), 30_000)
  // A step with no billed usage still refreshes the anchor for the next request.
  advance(130)
  calibrateRequestPair(session, 0, 0, 120_000)
  assert.equal(requestOverhead(session), 30_000)
})

test("a degenerate anchor is never stored, so the pair cannot be poisoned", () => {
  const { session } = makeSession(50)
  calibrateRequestPair(session, 0, 0, 0)
  calibrateRequestPair(session, 90_000, 50, 90_000)
  assert.equal(pairedInflation(session), undefined)
})

/**
 * a review pass + a review pass: a request that produced NO usage row leaves the newest billed row
 * untouched, so pairing it again with a newer anchor would forge a tokenizer ratio the engine
 * never observed. The guard dates the pair by the billed ROW'S SEQ, not only by its value.
 */
test("a stale billed row (no new usage) records nothing, even against a newer anchor", () => {
  const { session, advance } = makeSession(100)
  calibrateRequestPair(session, 0, 0, 100_000)
  advance(120)
  calibrateRequestPair(session, 130_000, 120, 112_000)
  assert.equal(requestOverhead(session), 30_000)
  // The engine folded / injected rows (anchor now 130) but the newest billed row is still
  // the OLD seq-120 request — the pair must not be re-forged from it.
  advance(130)
  calibrateRequestPair(session, 130_000, 120, 140_000)
  assert.equal(requestOverhead(session), 30_000)
})

/**
 * a review pass: the OLD guard dropped any repeat of the billed VALUE, so a genuinely new
 * request that happens to bill the same total was silently discarded. Both components
 * (billed, anchor seq) repeating is what makes a pair a repeat.
 */
test("a new request with an identical billed total is still a fresh sample", () => {
  const { session, advance } = makeSession(100)
  calibrateRequestPair(session, 0, 0, 100_000)
  advance(120)
  calibrateRequestPair(session, 130_000, 120, 112_000)
  assert.equal(requestOverhead(session), 30_000)
  // Newer usage row (seq 140) with the same billed number against the newer anchor (112_000).
  advance(140)
  calibrateRequestPair(session, 130_000, 140, 120_000)
  assert.equal(requestOverhead(session), 130_000 - 112_000)
  const pair = pairedInflation(session)
  assert.ok(pair !== undefined && pair! > 1.15 && pair! < 1.17, `ratio ${pair}`)
})

/**
 * a review pass: an emergency fold re-points the anchor at the folded surface, and the retry's
 * billed row must be dated against THAT seq — a billed row older than the folded anchor is
 * never paired with it.
 */
test("setCalibrationAnchor dates the anchor so a pre-fold row cannot pair with it", () => {
  const { session, advance } = makeSession(200)
  calibrateRequestPair(session, 0, 0, 260_000)
  // The fold lands: the anchor becomes the folded surface, dated at the current last seq.
  advance(210)
  setCalibrationAnchor(session, 130_000)
  // The pre-fold billed row (seq 200) is older than the folded anchor (seq 210) — not paired.
  calibrateRequestPair(session, 260_000, 200, 130_000)
  assert.equal(pairedInflation(session), undefined)
  assert.equal(requestOverhead(session), 0)
  // The retried request (seq 220, billed 150_000) is the first honest pair.
  advance(220)
  calibrateRequestPair(session, 150_000, 220, 140_000)
  assert.equal(requestOverhead(session), 150_000 - 130_000)
  const pair = pairedInflation(session)
  assert.ok(pair !== undefined && pair! >= 1.14 && pair! <= 1.16, `ratio ${pair}`)
})

/**
 * a review pass, the half the surface tail could not see: a fold rewrote an interior
 * slice, so the checkpoint seq (106) landed mid-array and the surface tail stayed 104, while the
 * rejected request wrote an `assistant/attempt` with usage at seq 105. Dated by the surface tail
 * alone, the anchor read 104 and that PRE-fold attempt looked newer than the fold — pairing them
 * again forges the ~2x inflation the anchor exists to prevent. Dated by the log tail (105), the
 * attempt is not newer and is refused.
 */
test("an interior replace keeps the surface tail below the log tail; the anchor dates by the log", () => {
  const { session, advanceSplit } = makeSession(104, 104)
  calibrateRequestPair(session, 0, 0, 200_000)
  // Surface tail 104 (the replace spliced seq 106 in place), log tail 105 (the attempt row).
  advanceSplit(104, 105)
  setCalibrationAnchor(session, 120_000)
  // The pre-fold attempt row (seq 105) is NOT newer than the anchor (dated 105) — never paired.
  calibrateRequestPair(session, 210_000, 105, 120_000)
  assert.equal(pairedInflation(session), undefined, 'a pre-fold attempt must not pair with the post-fold anchor')
  assert.equal(requestOverhead(session), 0)
  // The retried request (seq 106) is the first honest pair.
  advanceSplit(106, 106)
  calibrateRequestPair(session, 140_000, 106, 120_000)
  assert.equal(requestOverhead(session), 20_000)
})

/**
 * Live 2026-11-30 (session 68b37c9b): a model-driven fold hides the compress call/result pair,
 * and pair-hiding prunes the assistant row that CARRIED the newest billed usage (seqs 904..926
 * and 934..948 in that session). The next nudge then read the newest VISIBLE billed row — a
 * pre-fold number — and froze pressure at the pre-fold size while the real surface was far
 * smaller (three nudges read 144,537t; the real bills were 87,843 then 56,743).
 *
 * The fix is a `foldSeq` marker on the anchor, NOT a comparison against the anchor seq: the
 * anchor is written by the same pre-step that reads the bill, and its seq is the LOG tail, so
 * "billed.seq < anchor.seq" is true on every healthy step (measured: a billed 100,000 resolved
 * to 4,135 — every session demoted to the local estimate). These three cases pin the corners.
 */
async function foldScenario() {
  const { resolveTokenCount } = await import("../src/nudge.ts")
  const { buildTextSession } = await import("./helpers.ts")
  const { createAssistantMessage } = await import("@deepseek-ai/dsh-llm")
  const { Context } = await import("@deepseek-ai/cordis")
  const { surfaceTokens } = await import("../src/region.ts")
  const { lastRequestUsage } = await import("../src/usage.ts")
  const { compactCheckpointSource } = await import("@deepseek-ai/dsh-compaction")
  const billedRow = (turn: number, inputTokens: number) =>
    ({
      turn,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: "text", text: "step" }],
        source: { provider: "test-provider", model: "test-model" },
      }),
      usage: { inputTokens, outputTokens: 7, totalTokens: inputTokens + 7 },
    }) as never
  const userRow = () =>
    ({ content: [{ type: "text", text: "next turn" }], source: { kind: "user" } }) as never
  const agentOf = (session: unknown) => ({ session, ctx: new Context() }) as never
  /** Anchor before any bill exists (a session's first step). */
  const seedAnchor = (session: never) => { calibrateRequestPair(session, 0, 0, surfaceTokens(session)) }
  /** What a pre-step does: pair the newest bill with this step's surface, then carry the anchor. */
  const preStep = (session: never) => {
    const billed = lastRequestUsage(session)!
    calibrateRequestPair(session, billed.tokens, billed.seq, surfaceTokens(session))
    return billed
  }
  /**
   * A healthy turn first, so the caliber tools have a PAIRED sample to fit. The bill is shaped
   * like a real one — the surface times a tokenizer ratio plus a FIXED overhead (system prompt,
   * tool registry, injected policy files) — because a fixture that bills 200,000 against a 4,000
   * surface teaches the fit an overhead of 196,000 and no assertion about it means anything.
   */
  const seedPair = (session: never) => {
    calibrateRequestPair(session, 0, 0, surfaceTokens(session))
    const billed = Math.round(surfaceTokens(session) * 1.2) + 40_000
    session.append("assistant/message", billedRow(0, billed), { surfaceOp: "append" })
    preStep(session)
    return billed
  }
  /**
   * A REAL fold: a compaction/start + checkpoint row carrying `surfaceOp: replace` + compaction/end,
   * the same three-event shape the host writes. The surface must actually SHRINK for the pressure
   * number to fall — a fixture that only re-points the anchor proves nothing about the live bug.
   */
  const foldTo = (session: never, startSeq: number, endSeq: number) => {
    const compactionId = "c-fold"
    session.append("compaction/start", {
      compactionId, turn: 1, step: 1,
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs: [startSeq, endSeq],
      shadowedTokenCount: 500,
      provider: "p", model: "m",
      llmStreamCall: { model: "m" },
      usage: { inputTokens: 1, outputTokens: 1 },
    } as never)
    session.append("user/message", {
      content: [{ type: "text", text: "[folded]" }],
      source: compactCheckpointSource(compactionId),
    } as never, { surfaceOp: { op: "replace", startSeq, endSeq }, sourceEventSeqs: [startSeq, startSeq + 1, endSeq] } as never)
    session.append("compaction/end", { compactionId, turn: 1 } as never)
  }
  return { resolveTokenCount, buildTextSession, surfaceTokens, billedRow, userRow, agentOf, preStep, seedPair, seedAnchor, foldTo }
}

test("a fold marker never demotes a healthy step to the local estimate", async () => {
  const { resolveTokenCount, buildTextSession, billedRow, userRow, agentOf, preStep } = await foldScenario()
  const session = buildTextSession(4) as never
  session.append("assistant/message", billedRow(1, 100_000), { surfaceOp: "append" })
  // A turn is followed by more events, so the log tail sits PAST the billed row: this is
  // exactly the ordering under which a plain `billed.seq < anchor.seq` gate misfires.
  session.append("user/message", userRow(), { surfaceOp: "append" })
  preStep(session)
  assert.equal(resolveTokenCount(agentOf(session), [] as never), 100_000)
})

test("after a fold the figure stays the last bill verbatim, then the new bill takes over", async () => {
  const { resolveTokenCount, buildTextSession, surfaceTokens, userRow, agentOf, preStep, seedPair, foldTo, billedRow } =
    await foldScenario()
  const session = buildTextSession(4) as never
  const preFoldBill = seedPair(session)
  // A REAL fold removes surface rows (the live 2026-11-30 report was "I compressed and the
  // number went UP"), then more content arrives in the same turn.
  foldTo(session, 2, 4)
  session.append("user/message", userRow(), { surfaceOp: "append" })
  preStep(session)
  // PURE BILL caliber (rule 2, tightened 2026-12-01): between the two bills the number is the
  // pre-fold bill, verbatim — an estimate here is exactly what once printed a fold as growth.
  // The compress tool's own result already told the model what the fold reclaimed; the nudge
  // never fabricates a number the provider has not confirmed.
  assert.equal(resolveTokenCount(agentOf(session), [] as never), preFoldBill)
  // The next request bills the folded surface: the figure drops to it in one step.
  session.append("assistant/message", billedRow(2, 56_000), { surfaceOp: "append" })
  preStep(session)
  assert.equal(resolveTokenCount(agentOf(session), [] as never), 56_000)
})

test("a bill NEWER than the fold ends the refusal and the billed caliber resumes", async () => {
  const { resolveTokenCount, buildTextSession, billedRow, agentOf, preStep } = await foldScenario()
  const session = buildTextSession(4) as never
  session.append("assistant/message", billedRow(1, 144_537), { surfaceOp: "append" })
  setCalibrationAnchor(session, 4_000)
  // The provider measured the FOLDED surface: this row's seq is past the fold.
  session.append("assistant/message", billedRow(2, 56_000), { surfaceOp: "append" })
  preStep(session)
  assert.equal(resolveTokenCount(agentOf(session), [] as never), 56_000)
})

test("a route change still answers with the newest bill — calibration is never the figure", async () => {
  const { buildTextSession } = await import("./helpers.ts")
  const { setCalibrationRoute } = await import("../src/usage.ts")
  const { resolveTokenCount, billedRow, userRow, agentOf, preStep, seedAnchor } = await foldScenario()
  const session = buildTextSession(4) as never
  seedAnchor(session)
  session.append("assistant/message", billedRow(1, 144_537), { surfaceOp: "append" })
  preStep(session)
  session.append("user/message", userRow(), { surfaceOp: "append" })
  setCalibrationRoute(session, "provider-a/model-a")
  // A mid-session model switch: every calibration SAMPLE goes (the old fit describes the old
  // route), but the newest bill is still the newest bill — the figure must not change with it.
  setCalibrationRoute(session, "provider-b/model-b")
  preStep(session)
  assert.equal(resolveTokenCount(agentOf(session), [] as never), 144_537)
})

test("steps that bring no new bill leave the figure at the last bill", async () => {
  const { buildTextSession } = await import("./helpers.ts")
  const { resolveTokenCount, billedRow, userRow, agentOf, preStep, seedAnchor, foldTo } = await foldScenario()
  const session = buildTextSession(4) as never
  seedAnchor(session)
  session.append("assistant/message", billedRow(1, 144_537), { surfaceOp: "append" })
  preStep(session)
  foldTo(session, 2, 4)
  // A fold lands mid-turn and the request that re-bills it can be steps away. Every step
  // without a bill leaves the figure exactly where the provider left it — no estimate, no
  // drift arithmetic, no marker bookkeeping.
  for (let step = 0; step < 3; step += 1) {
    session.append("user/message", userRow(), { surfaceOp: "append" })
    preStep(session)
    assert.equal(resolveTokenCount(agentOf(session), [] as never), 144_537, `step ${step}`)
  }
  // The provider finally measures the folded surface.
  session.append("assistant/message", billedRow(2, 56_000), { surfaceOp: "append" })
  preStep(session)
  assert.equal(resolveTokenCount(agentOf(session), [] as never), 56_000, "the new bill takes over")
})
