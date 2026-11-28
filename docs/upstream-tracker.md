# Upstream 追踪表

压缩内核已内化为本仓自有源码（`src/kernel/`，AGENTS.md §4b）：没有内核上游、没有 pin，**内核缺陷直接修 `src/kernel/`**
（规则 11：修在内核里，不在适配层绕行或过滤）。本表因此只做两件事：① 保留那些上游 issue 的历史脉络（它们属于前一个 fork
的 issue 空间，本仓不存在这些编号）；② 登记曾经的本地 workaround 与锁住的断言，解除时在此销账。
宿主（DeepSeek Harness）兼容性不走本表，见 AGENTS.md §4 与 README 的 peer band。

状态含义：

- `waiting-upstream` — 历史状态：曾经等上游接单。内核内化后一律改走「自己修」，修完改 `resolved`
- `merged-released` — 历史状态：上游已发布包含修复的版本（当时的 pin 已含）
- `resolved` — 修复已在 `src/kernel/`（或当时的 pin）内生效，本地锁已解除；本行仅留档

## 活跃追踪

| 本仓库 Issue | 上游 Issue/PR | 本地 workaround 位置 | 状态 | 备注 |
|---|---|---|---|---|
| [#38](https://github.com/Tyan66666/billion-context-dsh/issues/38) | [acp-kernel#207](https://github.com/ranxianglei/acp-kernel/issues/207)(CLOSED 2026-09-07) → PR [#209](https://github.com/ranxianglei/acp-kernel/pull/209)(按数组邻接分段,替代 ref 算术;v0.0.59 发布) | —(自算逻辑已删除) | resolved | 本 PR(#122)把 pin 由 `0.0.29` 升到 `0.0.63`,`buildCompressibleSeqRanges` 只保留 ref→seq 翻译 + 宿主守卫,几何回归 kernel `compressibleRanges`(AGENTS.md 规则 3/11);回归钉 `tests/kernel-range-source.test.ts`,证据见 docs/dsh-porting-verification.md 修复 10 |
| [#46](https://github.com/Tyan66666/billion-context-dsh/issues/46) | [acp-kernel#93](https://github.com/ranxianglei/acp-kernel/issues/93) → PR [acp-kernel#123](https://github.com/ranxianglei/acp-kernel/pull/123)(`reverse` + `offset`,基于 v0.0.38,7 条回归测试,444 tests 全绿) | — | **upstream-declined**(PR #123 **CLOSED,未合并**) | `/acp-prune status` 查看消息记录只显示最早一段;**2026-10-08 复核更正**:PR #123 的实际状态是 `CLOSED`(`mergedAt = null`,2026-06-11 关闭),本表此前写的「已核实 open,未合并」与 issue #46 里那条「已合并 ✅」都不成立;内核 0.0.101 的 `StatusReportOptions` 里也确实没有 `reverse` / `offset`。本 issue 保持 open,等上游重新接单(重提时附本 issue 的复现步骤)。 |
| [#159](https://github.com/Tyan66666/billion-context-dsh/pull/159)(#155 review follow-up,**已合并 2026-09-20**) | [acp-kernel#335](https://github.com/ranxianglei/acp-kernel/issues/335)(2026-09-20 开,`applyCompression` 的 `isSummaryMessageId` 只认内核私有 `acp_summary_*` 前缀,宿主携带的 checkpoint 被 plain range 当普通消息折叠) | —(无 workaround;`tests/checkpoint-span.test.ts` 现钉「硬拒 + carrier 保留」) | **resolved**(0.0.101) | 跨 checkpoint span 的两侧实测:walk 侧永不递回未点名的 checkpoint ref(穷举验证,永久不变量);plain range 侧在 checkpoint 离开宿主保护窗口后确实把它折进新块(eff 含 checkpoint id、parent 记录旧块、tier 仍报 1,内容仍可从 log 取回)。**已解除**:上游 #335 → PR [#338](https://github.com/ranxianglei/acp-kernel/pull/338)(MERGED 2026-09-20)在 0.0.101 发布,但修法是**宿主契约**——内核读宿主声明的 `CoreMessage.summaryOfBlockId`,所以本仓 bump pin 时同时做了两半:投影给每个 checkpoint 节点挂上 kernel block id(`kernelBlockIdByCompactionId` → `projectEvent`)、跨 live carrier 的 plain T1 范围硬拒(`liveCheckpointCarriersInSpan` + `liveCarrierRejectionNote`,compress 工具与 `/acp-prune compress` 都拦);断言已改写,文件头的 `UPSTREAM:` 标记已删除 |
| [#187](https://github.com/Tyan66666/billion-context-dsh/issues/187) | [acp-kernel#483](https://github.com/ranxianglei/acp-kernel/issues/483)(2026-09-30 开,请求把 `REF_WIDTH` 从 5 位放宽到 7 位;背景:#176 的空闲槽复用因「ref 复用会让摘要里的旧 tag 静默指向另一条消息」被 #191 回退,#191 确立「ref 编号会话内永不复用」不变量并明写正解是放宽位宽) | —(无本地 workaround;重启 dsh 同样不能恢复,见备注) | **resolved**(0.0.101 实测 `MAX_INDEX` 99999 → 9999999) | 长会话(约 3.65 万步、日志 200MB+、139,159 条消息级事件 / 可见面仅 ≈49,951 条)整轮失败:`ref capacity exhausted: cannot allocate beyond m99999`(内核 `refs.ts` `MAX_INDEX = 99999`,`processTurn` 的 `assign-refs` 节点抛出——在任何压缩决策之前,宿主与用户都无法自救)。撞的是**累计**引用表而非当前上下文,升内核不解决:0.0.29 / 本仓库 pin 0.0.63(`dist/index.js` 同常量同报错)/ npm 最新 0.0.98 三版全部命中。⚠️ **重启不能恢复**(2026-09-30 reporter 更正):本插件每轮把**整条日志**(不只可见面)喂给内核(`allLogMessages`,src/messages.ts),而内核流水线第一个节点是 `assign-refs`——先给全量日志编号再谈压缩;重启后第一轮就要为整条日志重新编号,日志已超约 10 万条时当场再次撞限;压缩同样救不回(`compress` 走同一路径)。可用办法只有:①禁用 `compaction-acp` 换回宿主 `compaction-basic`;②换新会话。内核 **0.0.101 已发布、本仓已 bump pin**:两版 `dist/index.js` 常量实测 `99999` → `9999999`,本行改 `resolved`;README.md / README.en.md 的对应条目已从「已知问题」改写为「已修复(v0.2.27 起,升级即不再撞限、旧会话无需重建)」——诊断内容保留,因为 ≤ v0.2.26 的用户仍需要它 |
| —(#206 内核升级复核发现) | [acp-kernel#511](https://github.com/ranxianglei/acp-kernel/issues/511)(2026-10-08 开,`minCompressRange` 默认 `5e3` 比较的是**字符数**——`totalRangeChars += msg?.text?.length ?? 0`——而内核其余阈值都是 token 计) | —(无 workaround;断言已从 characterization 翻成回归) | **resolved**(内核内化后本仓自修,已在 main 上,尚未随任何已发布版本外发) | 同形态 fixture 实测:拉丁 6 段 / CJK 每条 1600 字符 → **3 段**(尾部整段不可回收)/ 每条 4000 字符 → 6 段——尺寸对照证明卡的是**字符门**(CJK ≈ 1 字符/token,同一阈值在 token 语义下比拉丁严 4 倍;批合并把低于阈值的整批丢弃,后果从「少压一点」变成「整批没有」)。**修在 `src/kernel/`**:`mergeRangesToThreshold` 与 `applyCompression` 预检两侧统一按 **token** 计(经注入的 CJK-aware 计数器,与 nudge 路径其余阈值同口径),默认值随之换算为 `1250` token = 旧 5000 字符下限对拉丁文本的等价量(**拉丁行为不变**);`CompressibleRange.chars` 字段删除——两侧同口径后它没有消费者,留着只会漂移。回归钉 `tests/kernel-range-source.test.ts::kernel range source: the merge floor is TOKEN-caliber, so CJK offers the same ranges as latin`;引擎侧文案同步(`src/condense-elect.ts` 拒绝理由改「counted in TOKENS」、`src/condense-note.ts` 的 `MIN_CONDENSE_SPAN_TOKENS` 注释、README 双语 `coreOverrides` 行加了单位口径提醒、`docs/acp-status-align-design.md` 默认值改 1250 token)。 |

## 未解除的门(修内核时逐条执行)

表格里的行如果同时锁了本地断言/注释,解除条件写在这里。每道门必须在同一个提交内走完四步:修在 `src/kernel/`(规则 11,不在适配层绕行)→ 把锁住的断言翻成回归 → 删掉代码里的 `STOPGAP:` 标记 → 本表状态改 `resolved`。下面流水记里出现的 "bump pin"(#335、#187 两行)是内核内化**之前**按当时 SOP 完成的记录,只作历史证据,不再是现在的步骤。

- [x] **acp-kernel#511**——**已解除(本仓自修,已在 main 上,尚未发版)**,四步流水记:1) 修复落在 `src/kernel/`(门两侧统一 token 口径,默认 1250 token);2) `tests/kernel-range-source.test.ts` 从 characterization 翻成回归(CJK 必须与拉丁一样 offer 到尾,不再丢尾巴);3) 该测试体内的 `UPSTREAM:` 标记已删除;4) 上表该行改 `resolved`。**注意口径**:门现在按 token 计,任何显式覆盖 `compress.minCompressRange` 的配置都要按 token 重算(README 双语已注明)。
- [x] **acp-kernel#335**(本仓库 PR [#159](https://github.com/Tyan66666/billion-context-dsh/pull/159) 已合并)——**已解除(0.0.101)**,四步流水记:
  1. ✅ bump pin 到 **0.0.101**(§4b SOP 第 1–3 步已走完,含全量测试与 build);
  2. ✅ `tests/checkpoint-span.test.ts` 不再钉「折叠」:两条改为断言「硬拒 + carrier 留在 surface + 投影标记 == `blockRegistry` 的 kernelBlockId」(旧代码会红) ;
  3. ✅ 该文件头部的 `UPSTREAM:` 标记已删除;
  4. ✅ 上表 #159 行改为 `resolved`。
  > 上游修法是**宿主契约**(内核读 `CoreMessage.summaryOfBlockId`,plain 范围保留该 carrier 并警告,`bN..bM` 边界仍折),所以解除时不只是翻断言:必须同时声明投影标记与硬拒跨 carrier 的 plain T1 范围(单次 `surfaceOp` 会把它一同隐藏),否则变成「内核保留了、事务又把它藏了」。

> #46(acp-kernel#93 → PR #123)不需要门:它没有本地 workaround。**2026-10-08 更正**:其上游 PR 实际是 `CLOSED`(`mergedAt = null`),所以不存在「上游发布后 bump 即可」——本 issue 保持 open,等上游重新接单。

> #187(acp-kernel#483)不需要门:没有本地 workaround。**已解除**:0.0.101 放宽了位宽(实测 `MAX_INDEX` 99999 → 9999999),本仓已 bump pin,本表该行改 `resolved`;README.md / README.en.md 的对应条目已从「已知问题」改写为「已修复(v0.2.27 起)」。

## 维护规则

1. 新开本地 workaround 时,必须同时在本表加一行,并让代码里带 `STOPGAP:` 注释(写明取代它的内核改法),再把它登记进 docs/hard-won-rules.md 的 "Current labeled stopgaps" 行——规则 11 与 `tests/stopgap-tracker.test.ts` 只认这个标记名,写 `UPSTREAM:` 的注释不会被任何守卫看到。
2. 每次改动 `src/kernel/` 时,逐行核对「活跃追踪」表;修完在同一个提交内解除本地锁(断言、注释里的 `STOPGAP:` 标记)并把状态改为 `resolved`。
3. 关闭对应 issue 时,在本表留下 `resolved` 行(不删),作为 porting-verification 的历史证据链。
