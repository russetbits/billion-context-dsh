# 折叠报价的时机过期（range-table quote staleness）

> 状态：已实现（`src/range-quote.ts`）。守卫：`tests/range-quote-staleness.test.ts`（RANGE-QUOTE-1..5）。

## 问题

nudge 的区间表告诉模型「折这一段的成本是多少」。它只在**每个用户轮次开始时渲染一次**，注入到上下文之后就不再更新。而这一行成本的定义是**从该段改写点往后的全部可见字节**（`foldCost = suffix[end + 1] + 重新注入量`）。

于是同一个区间在同一个轮次里会出现两个成本：

| 时点 | 谁算的 | 依据的 surface |
|---|---|---|
| 轮次开始 | 区间表渲染 | 那一刻的 surface |
| 模型真正调 `compress` 时（轮次中后段） | `foldSpanPricing` 在写入前算 | **当前** surface |

两个数用的是**同一份计价实现**（同一个 `surfaceSuffixTokens` + 同一个 `nodePriceOf`，符合规则 3「只有一份计价实现」），所以这不是口径分叉。差别在于：模型在两者之间做的那些工具调用、结果输出、文件编辑，**全部落在它准备折叠的那个改写点之后**，因此都被算进这次折叠的重读成本里。

2026-11-29 在真宿主上的实测（session `d54e3af1`）：

- 区间表行 `seq 42138..42177 (3155t)` 印的是 `fold ~6608t`、`payback ~2.1 req`
- 同一轮中后段执行 `compress` 落地时，引擎自己印 `Fold cost: ~51102t`（净回收 8518t，实际回本约 6 个请求）
- 同一个区间、同一次折叠，相差 **7.7 倍**

模型是按前者做决定的。

## 修法

**只补信息，不补闸门。**`compress` 落地时，把区间表当时印的报价与实际支付的成本并排说出来：

```
  Quote staleness: the range table you read this turn from advertised ~6,608t for this span;
  folding it now re-read ~51,102t, because everything you did AFTER that table was rendered
  sits past the rewrite point and is re-read by this fold. The table is priced at turn start
  and does not update mid-turn.
```

三个部件：

1. **渲染侧**（`src/nudge.ts` 的 `rangeTable`）：把每行印出去的 `{start, end, foldCostTokens}` 存进 `WeakMap<Session, …>`。存的是**本地计数**口径，`billed()` 换算发生在读取侧，所以提示语里的数字与模型当时看到的行数字**必然相同**（规则 12「只印一种口径」）。空表渲染会**清空**侧表——否则下一轮的一次折叠会"匹配"到一行它从没见过的报价。
2. **落地侧**（`src/condense-apply.ts`）：`content` 与 `condense` 两条路径各自按实际折叠的 span 找回报价，把两个数印进结果行。
3. **噪声抑制**（`src/range-quote.ts`）：只有当 `实际 ≥ 报价 × 2` **且** `实际 ≥ 8000 token` 时才出现这一行。单用倍数会在「报价本来只有几百 token」的场景疯狂误报；绝对下限保证这一行说的是「这一折真贵」，而不是「比例动了」。

## 为什么不做成拒绝门

三份外审（deepseek / gemini / qwen）已一致裁定：用回本次数判生死（旧的 `maxPaybackRequests = 2`）是**概念错配**，量级错配 50–500× —— 它隐含 1:1 算力假设，而缓存命中价约是 miss 价的 0.1×。所以修一个过期报价时，绝不能顺手把「差太多就拒」塞回去：那会制造一个新的、同样错配的决策者。这条文案**不拒绝、不改价、不复述建议**，测试里专门钉了这一点。

## 已知局限

- 报价与实际的差值只反映**结构上必然重读的量**，不是 provider 实际账单。账单受缓存冷热、并发会话抢占、请求头是否改变影响；实测过的区间是 `≈0`（热缓存全免）到「整个折叠后 prompt」（请求头变了，全部重算）。所以这行说的是「结构下界」，不是「你这次付了多少钱」。
- 侧表是 `WeakMap`，不持久化：宿主重启后第一次折叠没有历史报价可比，此时不印提示（宁缺毋假）。
- 阈值 `2×` 与 `8000t` 是拍的，未经活体分布校准。

## 后续修订：把成本列从区间表里删掉

上面这套「事后对照」只是止痛——它救不了不可逆的决定：报价在轮初印出，模型照它折了，钱在轮中才付。三份外审一致否掉两个「先查再折」的方案（把成本搬进 `acp_status`、给 `compress` 加 `dryRun` 预演），理由都是同一个：查询与执行之间照样会长出新字节，`dryRun` 只是把漂移窗口从十几步缩到一步，而每次主动查询都要白付一整包 cacheRead 加一次往返；「不增加常驻字节却能驱动一个通用 agent 主动去查」三家都判做不到。

最终裁定是把 `fold ~N` 与 `payback ~M req` 两列从默认模板里**删掉**：区间表只留不会漂移的量（区间顺序、每段自身大小），成本只在执行时刻的结果行出现——那是唯一算得准的地方。`{foldCost}` / `{payback}` 两个模板 slot 保留，自定义模板想用仍可印。`tests/condense-election.test.ts` 的 E-9 从「同一数字印三处」改写成「表里一处都不印、refusal 仍印它当场算出的数」。

轮内新增为什么不会打乱顺序：新增的字节都落在所有候选行的 `end` 之后，对每一行 `foldCost` 加的是同一个 Δ，排序因此稳定——只有绝对值和 payback 会漂。这就是把表降级成「跨度目录」的依据。实测对照（同 session，`acp_status` 的 Fold payback 行 + 宿主 usage 表）：

| 轮初报价 | 折叠后首请求实收 | 倍数 |
|---|---|---|
| 25,551 | 65,000 | 2.5× |
| 51,102 | 130,000 | 2.5× |
| 7,346 | 41,143 | 5.6× |
| 8,062 | 150,542 | 18.7× |

报价的口径本身没有分叉（`foldSpanPricing` 与 `foldBatchCost` 共用同一个 `surfaceSuffixTokens` 与 `nodePriceOf`）：它漏的是「改写点之后每轮都会重写的注入行与时间戳行」——实测复用断点落在 55% 处而按报价应在 80% 处，这就是那 18.7×。补这条口径是独立的活，见 `.tmp/notes/acp-followups.md` 的 a later sweep 段。
