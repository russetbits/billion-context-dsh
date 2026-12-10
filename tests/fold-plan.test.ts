/**
 * A-9（2026-11-23）：区间表的「批量口径」汇总行。
 *
 * 背景（真机实测）：切换后第一份 nudge 的 6 个可压区间 fold 成本几乎相同
 * （39112～46478），而单段收益只有 20～11500t —— 每行单项净收益都是负数。
 * 按「每行 net」呈现会把模型全部劝退，正确结论却相反：一次 re-prefill 的价钱
 * 与折几段无关，该一次折完。`foldPlanOf` 给出并集收益、共用一次性成本、回本次数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { foldPlanOf } from '../src/nudge.ts'
import type { SeqCompressibleRange } from '../src/region.ts'

/** This file pins the SUM arithmetic; the three gates are tested in
 *  condense-election.test.ts (E-17..E-19), so the pricing here disables the two
 *  numeric ones and leaves the shared minimum/floor in force. */
const OPEN = { maxFoldCostTokens: null } as const

function range(partial: Partial<SeqCompressibleRange> & Pick<SeqCompressibleRange, 'start' | 'end' | 'tokens' | 'foldCostTokens'>): SeqCompressibleRange {
  return {
    count: 1,
    // 必须是真实数字：`chars` 会经 `toLocaleString('en-US')` 渲染，缺这个字段时
    // 一条只读该 fixture 的用例会抛 `undefined.toLocaleString is not a function`
    // —— 测试不参与 typecheck，编译器不会替我们挡（a review pass F4）。
    chars: 0,
    toolPct: 0,
    images: 0,
    files: 0,
    liveAfterFoldTokens: 100000,
    belowFloor: false,
    spills: 0,
    ...partial,
  }
}

test('A-9: 重叠区间按不相交子集求和（下界），不重复计收益', () => {
  // 真机形状：881..951 与 907..941 重叠，956..1034 与 965..1105 重叠。
  const plan = foldPlanOf([
    range({ start: 881, end: 951, tokens: 4426, foldCostTokens: 46458 }),
    range({ start: 907, end: 941, tokens: 1268, foldCostTokens: 45200 }),
    range({ start: 956, end: 1034, tokens: 11500, foldCostTokens: 39112 }),
    range({ start: 965, end: 1105, tokens: 7109, foldCostTokens: 39961 }),
    range({ start: 1032, end: 1034, tokens: 20, foldCostTokens: 39112 }),
  ], 900, OPEN)
  assert.ok(plan !== null)
  // 最大不相交子集：881..951(4426) + 956..1034(11500) = 15926
  // （贪心按 end 会让 907..941 挤掉 881..951，只报 12768 —— 少 21%）
  assert.equal(plan.reclaimTokens, 15926)
  assert.equal(plan.rows, 2)
  // Batch merge price (measured 2026-11-27): cost = suffixAtHeadStart − reclaim
  // = (head.tokens + head.foldCostTokens) − reclaim = (4426 + 46458) − 15926
  // = 34958. The earlier H1 value (39112, the tail row's own price) dropped the
  // kept rows BETWEEN the spans out of the quote — the under-pricing this file's
  // header measured on the live 6-row batch.
  assert.equal(plan.foldCostTokens, 34958)
  assert.ok(Math.abs(plan.paybackRequests - 34958 / 15926) < 1e-9)
})

test('A-9: 单个区间也给回本建议（比例判定对单段同样成立）', () => {
  const plan = foldPlanOf([range({ start: 10, end: 20, tokens: 5000, foldCostTokens: 4000 })], 900, OPEN)
  assert.ok(plan !== null)
  assert.equal(plan.rows, 1)
  // H1 (cross-review 2026-11-25): the single row's own foldCostTokens, 4000.
  assert.equal(plan.foldCostTokens, 4000)
  assert.ok(Math.abs(plan.paybackRequests - 4000 / 5000) < 1e-9)
  assert.equal(plan.reclaimTokens, 5000)
  assert.equal(foldPlanOf([]), null)
})

test('A-9: 回本次数至少为 1（fold 成本 0 的尾部折叠）', () => {
  const plan = foldPlanOf([
    range({ start: 10, end: 20, tokens: 5000, foldCostTokens: 0 }),
    range({ start: 30, end: 40, tokens: 4000, foldCostTokens: 0 }),
  ], 900, OPEN)
  assert.ok(plan !== null)
  assert.equal(plan.foldCostTokens, 0)
  assert.equal(plan.paybackRequests, 0)
  assert.equal(plan.reclaimTokens, 9000)
})

test('A-9: 收益为 0 的区间集合不产生汇总（避免除零与无意义行）', () => {
  const plan = foldPlanOf([
    range({ start: 10, end: 20, tokens: 0, foldCostTokens: 5000 }),
    range({ start: 30, end: 40, tokens: 0, foldCostTokens: 4000 }),
  ], 900, OPEN)
  assert.equal(plan, null)
})

test('评审 2026-11-24：belowFloor 的段不进计划（compress 会拒，计划不能推荐废案）', () => {
  const plan = foldPlanOf([
    range({ start: 10, end: 20, tokens: 5000, foldCostTokens: 4000, belowFloor: true }),
    range({ start: 30, end: 40, tokens: 5000, foldCostTokens: 300 }),
  ], 900, OPEN)
  assert.ok(plan !== null)
  assert.equal(plan.rows, 1, 'the below-floor run was dropped')
  assert.equal(plan.reclaimTokens, 5000)
  // H1 (cross-review 2026-11-25): the batch cost is the LAST row's foldCostTokens —
  // the tool's own `suffix[last span end + 1]` — not the head-relative net kept size.
  assert.equal(plan.foldCostTokens, 300)
  assert.ok(Math.abs(plan.paybackRequests - 300 / 5000) < 1e-9)
  // 全都是 below-floor 时没有可推荐的东西
  assert.equal(foldPlanOf([range({ start: 1, end: 2, tokens: 9000, foldCostTokens: 0, belowFloor: true })], 900, OPEN), null)
})

test('非单调 surface：批量价按位置最早的 rewrite point，不按 seq 值序的 head', () => {
  // 真机形状：replace 就地写入的 checkpoint 让一段的 start 值高于邻居，于是
  // `ordered` 里值序的 head（B）不是位置最早的段（A）。按 head 计价会把重读成本
  // 低估（交叉评审 2026-11-28 两家独立指出）。foldCostTokens 随位置递减，所以
  // 集合里 foldCostTokens 最大的那段才是 rewrite point。
  const plan = foldPlanOf([
    range({ start: 500, end: 600, tokens: 3000, foldCostTokens: 100_000, liveAfterFoldTokens: 100_000 }), // A：位置最早
    range({ start: 100, end: 200, tokens: 3000, foldCostTokens: 90_000, liveAfterFoldTokens: 90_000 }), // B：值序在前，位置靠后
  ], 50, OPEN)
  assert.ok(plan !== null)
  assert.equal(plan.rows, 2)
  assert.equal(plan.reclaimTokens, 6000)
  // suffix at A 的 start = 3000 + 100_000，减去折掉的 6000。
  assert.equal(plan.foldCostTokens, 97_000, 'priced from the earliest-position span, not the value-ordered head')
})
