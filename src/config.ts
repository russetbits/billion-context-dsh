/**
 * Kernel configuration assembly — the DSH counterpart of billion-context-pi's
 * `resolveConfig`: build the kernel's `Config` from adapter-level knobs.
 *
 * Defaults are deliberately the kernel's `defaultConfig` values (the same
 * defaults billion-context-pi ships: nudge window 45%–75%, emergency 95%,
 * growth ratio 5%, protected last messages 5). Every knob is optional — an
 * omitted value keeps the kernel default, so the behavior matches the Pi
 * adapter exactly unless a deployment opts out.
 *
 * NOTE: `AcpCompactionEngine` (src/index.ts) ships its own engine-level
 * defaults 0.70/0.85 for the two nudge thresholds on top of this layer, so an
 * engine with no explicit config lands on 0.70/0.85, not 0.75/0.95.
 * @module billion-context-dsh/config
 */

import { defaultConfig, type Config } from './kernel/index.ts'

import { DEFAULT_FOLD_FLOOR_PCT, KV_BLOCK_TOKENS, type FoldPricing } from './region.ts'

/** The kernel-facing knobs shared by the nudge path and the compress tool. */
export interface KernelConfigInput {
  readonly modelContextLimit: number
  /**
   * The provider's raw context window (before the output reservation), when
   * the host resolves it separately. Nudge pressure and occupancy percentages
   * measure against it so the displayed figure and the verdict share one
   * caliber. Absent = `modelContextLimit` stands in for both.
   */
  readonly modelContextRawLimit?: number
  /** The adapter's per-request output cap; with `modelContextRawLimit` it
   *  turns the nudge emergency band into the absolute provider line
   *  `raw - reservation`. Absent = the pct emergency threshold stands in. */
  readonly outputReservationTokens?: number
  /** Where the HOST backend's own compaction triggers (`window.limit` after
   *  `hostPressureCeiling` replaced it). Caps the nudge emergency line at a
   *  fixed margin below it so ACP always warns BEFORE the host folds. Absent
   *  = the pct emergency threshold stands in. */
  readonly hostCompactionCeilingTokens?: number
  /** Nudge window lower bound (usage fraction; validation only — the growth-driven trigger has no percentage floor). Kernel default: 0.45. */
  readonly nudgeChangeFloorPct?: number
  // `nudgeMinFoldableTokens` was REMOVED on 2026-12-14. It gated the nudge on the
  // actionable fold volume, which every fold shrinks (barriers), so long sessions
  // silenced themselves near the host's compaction line. Nothing replaces it: the
  // range table prints what each fold can reclaim, and the model decides.
  /** Nudge window upper bound — over-limit guarantee line. Kernel default: 0.75. */
  readonly nudgeMaxContextLimitPct?: number
  /** Emergency nudge threshold (bypasses per-turn dedup; capped at 3 injections per user turn — issue #108). Kernel default: 0.95. */
  readonly nudgeEmergencyThresholdPct?: number
  /**
   * Working-set floor as a fraction of the effective window: a fold that leaves
   * less than this stays flagged (range row) and is refused by `condense` unless
   * forced. Default DEFAULT_FOLD_FLOOR_PCT (0.15); 0 disables the guard.
   * Appendix D of arXiv 2611.05306 — see src/region.ts.
   */
  readonly foldFloorPct?: number
  /** Any other kernel Config override (the billion-context-pi escape hatch). */
  readonly coreOverrides?: Partial<Config>
}

// 这两个键为什么刻意不进六个热编辑设置键：六个热键是压力阈值——会话中改它们只
// 改变「何时提醒」。而定价输入出现在已经展示给模型的数字里（范围行的折叠成本、
// `below floor` 标记、当选范围的拒绝理由），会话中改它们会让工具与自己先前的报价
// 自相矛盾；把它们加进设置层还意味着在 AcpPluginConfigSchema 里声明 volatile、
// 过滤组合 base、扩展旧接缝的测试——那本身是一项改动，不是这批的收尾。在此之前
// 它们是组合行上按部署设定的键，也正是它们该在的位置：`foldFloorPct` 就是这个
// provider 能驻留的工作集。已经不再有 reuse 下限旋钮：2026-11-15 实测折叠后的
// `reused` 是 31,378 —— 改写点的 token 偏移，不是块对齐的常量 —— 被减的下限背后
// 没有任何测量支撑。
/**
 * The working-set floor is window x foldFloorPct, CLAMPED to 8K-16K tokens.
 * A bare percentage is wrong in both directions: on a 262144 window 0.15 demands
 * 39K resident, which together with the guarded rows at the tail squeezes the
 * foldable window until the tool mostly refuses; on a 32K window it demands
 * 4.8K, thinner than any workable working set (arXiv 2611.05306 Appendix D).
 * The lower bound 8K is the paper peak band (7-9K). foldFloorPct 0 disables it.
 */
export const WORKING_SET_FLOOR_MIN_TOKENS = 8192

/**
 * The ceiling is ONE KV BLOCK — literally KV_BLOCK_TOKENS, the granularity this
 * engine's slot reports (measured 2026-11-14 as a common reused value; the 2026-11-15
 * fold proved reused is NOT block-aligned, so it stays a floor choice and not a
 * price constant). Keep it that way: an operator
 * knob here would let someone tune the UNMEASURED half of the trade (fold
 * frequency) with no comparator, which is exactly what the caveat below warns about.
 * A bigger floor is paid on EVERY later request (deeper resident
 * context slows decode: measured 69.9 tok/s at 16K, 58.1 at 127K, ≈ 0.0008 s per
 * token over that range), while a smaller floor is paid once per EXTRA fold
 * (16K vs 32K is ≈ N/32K extra folds at ~45 s each ≈ 0.0014 s per generated
 * token). In a long session the per-request side wins, so the ceiling is 16K —
 * twice the paper peak band. The fold-frequency term is DERIVED, NOT measured:
 * the first long session should count folds per 100K tokens and revisit this.
 * The counter-argument for a larger floor is that every fold also leaves a
 * permanent un-foldable summary barrier, equally unquantified. That term is NOT
 * in the break-even above: a fold counted as ~45 s really costs ~45 s plus one
 * surface split that can never be folded again, so this arithmetic is biased
 * TOWARD the larger floor and the 16K choice is the conservative reading.
 */
export const WORKING_SET_FLOOR_MAX_TOKENS = KV_BLOCK_TOKENS

// `floorTokens` 是 condense 的容量门唯一使用的数字：折叠后余量低于 `floorTokens`
// 即被拒绝（`condenseFloorRefusal` 会给出合规的下一步），`force: true` 是操作者的
// 绕行。这是**唯一**的门——M-3（2026-11-25）删掉了另外两个（可负担性、回本），它们
// 在真实会话里从未单独起决定作用，已由批量定价守卫。容量是唯一有实验支撑的一条
// （arXiv 2611.05306 附录 D）。

// 保留的定价注释，已不再是门（M-3，2026-11-25）：condense 的当选只应用工作集下限。
// 回本（`foldCost / spanTokens`，以请求计）与 re-prefill 成本继续**被报告**——nudge
// 范围行、condense 结果行、provenance——模型仍然看得见这笔账，但不再有任何上限因为
// 「这笔交易不划算」而拒绝一次折叠。

/**
 * Fold pricing for a composition: the working-set floor (window × foldFloorPct).
 * There is NO reuse-floor term: measured 2026-11-15, post-fold `reused` is the
 * rewrite point's token offset, not a block constant. An unset pct lands on
 * DEFAULT_FOLD_FLOOR_PCT; pct 0 disables the working-set guard entirely.
 */
export function foldPricingFor(input: KernelConfigInput): FoldPricing {
  const pct = input.foldFloorPct ?? DEFAULT_FOLD_FLOOR_PCT
  return {
    ...(pct <= 0 ? {} : {
      floorTokens: Math.min(
        WORKING_SET_FLOOR_MAX_TOKENS,
        Math.max(WORKING_SET_FLOOR_MIN_TOKENS, Math.round(input.modelContextLimit * pct)),
      ),
    }),
  }
}

/**
 * Assemble the kernel config: `defaultConfig(limit)` merged with the optional
 * nudge thresholds (merged into the defaults, never replacing them wholesale)
 * and any additional `coreOverrides`.
 */
export function kernelConfigFor(input: KernelConfigInput): Config {
  const nudgePatch: Partial<Config['nudge']> = {}
  if (input.nudgeChangeFloorPct !== undefined) nudgePatch.changeFloorPct = input.nudgeChangeFloorPct
  if (input.nudgeMaxContextLimitPct !== undefined) nudgePatch.maxContextLimitPct = input.nudgeMaxContextLimitPct
  if (input.nudgeEmergencyThresholdPct !== undefined) nudgePatch.emergencyThresholdPct = input.nudgeEmergencyThresholdPct

  const overrides: Partial<Config> = {}
  if (input.modelContextRawLimit !== undefined) overrides.modelContextRawLimit = input.modelContextRawLimit
  if (input.outputReservationTokens !== undefined) overrides.outputReservationTokens = input.outputReservationTokens
  if (input.hostCompactionCeilingTokens !== undefined) overrides.hostCompactionCeilingTokens = input.hostCompactionCeilingTokens
  // `coreOverrides` lands LAST, matching the contract stated for `nudge` below:
  // the six production call sites ALWAYS pass a window-derived value here, so
  // writing the operator's escape hatch first would make it a switch that can
  // never be flipped.
  Object.assign(overrides, input.coreOverrides ?? {})
  if (Object.keys(nudgePatch).length > 0 || input.coreOverrides?.nudge) {
    // The engine always ships explicit pct defaults (0.70/0.85, see
    // DEFAULT_CONFIG), so nudgePatch is never empty and the plain replace
    // below used to discard coreOverrides.nudge entirely — the documented
    // escape hatch was unreachable whenever the pct knobs were set. User
    // overrides must land LAST so they win over both kernel defaults and
    // the engine pct values.
    overrides.nudge = {
      ...defaultConfig(input.modelContextLimit).nudge,
      ...nudgePatch,
      ...input.coreOverrides?.nudge,
    }
  }
  return defaultConfig(input.modelContextLimit, overrides)
}
