# 摘要层回收通道不可达（待裁定）

状态：**未实施，需裁定**。改动只落在 `src/kernel/compress.ts` 的 `decideNudge` T2/T3 分支，
不碰宿主、不碰任何 nudge 默认阈值。写这份是为了把「为什么摘要层只增不减」和候选修法摆清楚，
让人裁定，而不是让下一个 agent 凭现场感受重新推导。

## 问题（实测）

一个运行中的会话（`session-d54e3af1…`，18,649 行日志）：

- `acp_status`：65 个活动块、**75.5K tokens 的摘要**，占当前上下文 **64%**。
- 内核 `pendingByTier`：`T1 549657`、`T2 68389`、`T3 0`（口径见下）。
- nudge 长期 `idle`，从不提示「把摘要层蒸馏上去」。

于是摘要层单调增长。到真的必须回收时，只剩一条路：把整条摘要层一次性蒸掉，而它的改写点落在
surface 最前面 ⇒ **一次巨量 re-prefill**。这正是用户给的方向要避免的东西（「考虑如何尽量在信息
保真的情况下压缩以维持短上下文，这样就不会有巨量 reprefill 的成本问题」）。

## 口径：三个 pending 分别是什么

`pendingByTier`（`src/kernel/compress.ts:1702`）：

- `T1.pending` = 内核 recommendation 里**过了 `minCompressRange` 门**的可压缩原始区段 token 之和
  （也就是 nudge 范围表会 offer 的量）。
- `T2.pending` = **所有 tier-1 块的 summary 文本**的 token 之和 = 摘要层本身。
- `T3.pending` = 所有 tier-2 块的 summary 文本之和。

所以「T2 pending 68389」和 `acp_status` 的「75.5K summary」是同一个东西的两种口径。

## 根因：两道门在长会话里永不相交

T2 的触发有两条路（`src/kernel/compress.ts:1917`）：

```
t2CountReady || (t2Pen >= tier2Threshold && t2Pen > t1Eff)
```

1. **计数路**：`t2Count >= tiers.tier2Trigger`，默认 `tier2Trigger = 1000`
   （`src/kernel/config.ts:8`；T3 是 2000）。一次会话不会攒到 1000 个 tier-1 块 ⇒ 实际死路。
   这两个默认值是内核把 `tierCountUsageFloor` 删掉之后一起改大的，本仓从不覆盖 `tiers`。
2. **质量路**：要同时满足
   - `t2Pen >= tier2Threshold`，而 `tier2Threshold = round(nudgeGrowthTokens × 1.5)`
     （`src/kernel/compress.ts:1823-1825`，`tier2GrowthMultiplier` 默认 1.5，
     `src/kernel/config.ts:27`）。`nudgeGrowthTokens = resolveAdaptiveGrowth(limit, cfg)`
     因为 `growthFloor == growthCap == 50000` 而**恒等于 50000**
     （`src/kernel/config.ts:16-17`，见当时的实测记录）
     ⇒ **门槛恒 75000，与窗口无关**。本会话 T2 pending 68389，卡在下面。
   - `t2Pen > t1Eff`：要求「摘要层比当前还能压的原始内容更大」。长会话里 `T1.pending` 就是
     可压的原始尾巴，会话一直在长，它基本恒大于摘要层 ⇒ **这条永不成立**。

两条路都关 ⇒ 摘要层没有任何自动回收通道。`acp_status` 现在甚至用散文提示模型「去把 checkpoint
carrier 显式蒸馏掉」，等于承认这条路只能靠人（或靠模型主动读 status）来走。

## 为什么这直接就是 reprefill 成本

折叠的代价定义是「改写点之后的全部存量重读一次」（hard-won rule **It IS "everything after the
rewrite point" — and ONLY that**）。摘要层小的时候蒸，改写点在后面、量小；摘要层长到 75K 才蒸，
改写点被推到 surface 最前，重读的是整条会话尾部。同一个「把摘要压小」的动作，早做是几千 token
的改写，晚做是几万。

本会话的实测旁证：`acp_status` 的 provider 累计 uncached input 6,647,690 / cache read
358,364,429（命中 98.2%）；82 次折叠平均每次约 80K 冷 prefill。回收通道早打开，就能把这些
大改写换成若干次小改写。

## 信息保真：蒸馏摘要层不丢信息

T2/T3 蒸馏只是把「已经写过的摘要」再压一层，被压掉的原文仍在 append-only log 里，
`recall({ blockId })` 可分页读回（design decision 1 + rule 6）。所以打开这条通道不违反保真要求：
损失的是摘要的冗余度，不是事实的可寻址性。真正要防的是摘要写得过薄导致后续无法行动——那是
note 形状与 WEIGHT 门（`src/condense-note.ts`、`src/condense-elect.ts`）负责的，与本议题正交。

## 候选修法

- **A（推荐）**：T2 质量门的基数改用**摘要层在上下文中的占比**，即
  `t2Pen >= tier2SharePct × tokenCount`（新增一个 pct 配置，默认取一个保守值）。
  它把「绝对 75000 token」换成「摘要层占到上下文的多少」，窗口相对、随会话规模缩放，
  且与 `minGrowthFloorWindowRatio`（同样是 pct 对窗口）同构。
- **B**：把 `t2Pen > t1Eff` 降级为「**T1 没有可行动 pending 时才要求**」——
  即原始层无可压内容时，摘要层就是唯一可回收的东西，不该再拿 T1 当门槛。
- **C（独立议题）**：让 `nudgeGrowthTokens` 真的窗口相对（`growthFloor != growthCap`）。
  这已单列为产品决策，且会连带改变 T1 增长提醒时机，**不要**和 A/B 捆在一起做。

A 与 B 可以只做其一，也可以一起做；A 单独做就能让本会话（68389/262144 ≈ 26% 占比）在合理的
sharePct 下触发。

## 影响面与测试

改的是 `decideNudge` 的 T2/T3 分支与 `config.nudge` 的默认（若引入新 pct）。受影响的读者：
`src/nudge.ts` 的 `replaceTierTrigger` 与 tier 文案、`src/condense-elect.ts` 的 condense 选举门
（它自己还有三道门，本议题不碰）、`tests/condense-election.test.ts` 的 E 系列。

需要新增/更新的回归：
1. fixture 造一个「T1 pending 恒大于 T2 pending」的长会话形状，断言 A 生效后 T2 nudge 会 fire
   （今天断言它永不 fire）；
2. 断言 B 生效后 `t1Eff == 0` 时不再因 `t2Pen > t1Eff` 被拒；
3. 断言默认配置下 T1 增长提醒的时机**不变**（§6 要求：不无理由改内核默认）。

## 待裁定的问题

1. 摘要层占上下文多少就该提醒蒸馏？（A 的默认 pct 取值）
2. `t2Pen > t1Eff` 是不是有意设计？如果意图是「永远优先压原始层」，那正确表达应是**优先级排序**
   （同一轮只 offer 一个 tier），而不是把摘要层永久关掉。
3. 是否同时把 `tier2Trigger/tier3Trigger` 从 1000/2000 改回可命中的量级？现状是「计数路形同虚设」。
