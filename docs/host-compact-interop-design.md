# 与宿主 `/compact` 的互操作：调查结论与完善方案

> 调查日期：2026-12-10。触发：用户在装了本插件的会话里手动执行了一次宿主 `/compact`，随后核对两边状态。
> 本文分三部分：宿主侧源码事实（带出处）、插件侧实测表现、由此得出的完善方案（按优先级排序）。

> **行号约定**：本文 §1 引用的宿主侧行号（cordis / dsh-compaction / dsh-session）取自调查当日安装的版本，属当日的证据；依赖树更新后按**符号名**检索，不要按行号定位。

## 1. 宿主侧源码事实

以下出处均以 `@deepseek-ai/*` 包内 `src/*.ts` 为准（行号是调查当日的证据，属 dated record）。

### 1.1 `/compact` 是后端无关的命令

- 入口：`@deepseek-ai/dsh-command-compact/src/index.ts`。`inject = ['commands', 'compaction']`（`:13`），唯一调用是 `await ctx.compaction.compactNow(...)`（`:68`）；拿到 `null` 时输出 `"No compactable history yet."`（`:69`）。
- 全仓 `ctx.compaction.*` 的调用点只有这一处。自动压缩**不经** `ctx.compaction` 被外部驱动：是 `compaction-basic` 自己挂的 `agent/pre-step`（`dsh-compaction-basic/src/index.ts:191-228`）和 `agent/request-error`（0.4.0 起为 `agent/request-finish`；`:240-284`）。
- 推论：`/compact` 打到谁，取决于当前 scope 里 `ctx.compaction` 的 provider 是谁。

### 1.2 同一 scope 只能有一个 CompactionEngine

`cordis/src/reflect.ts:335-338`：第二个 `provide()` 抛 `service "compaction" has been registered at <fiber>` 并 dispose 该 fiber。

所以「宿主 basic + ACP」从来不是同 scope 并存，而是分层：

- **shipped 预设（standard / code / cordis）**：`isolate: { compaction: true }` 的 preset realm 里 basic 是唯一 provider → 自动压力压缩与 `/compact` 都是宿主的；ACP 从 host plane 贡献工具、nudge、超窗抢救。
- **minimal 等不隔离 compaction 的预设**：ACP 独占 `ctx.compaction`。

### 1.3 原生 compact 的结果形状：surface replace，日志 append-only

- basic 的落地：先写 `compaction/summary` 计量事件（`region.ts:497-511`），再 append 一条新 `user/message` 作为 checkpoint，带 `surfaceOp: { op: 'replace', startSeq, endSeq }`（`:512-515`），最后 `compaction/end`。
- 日志层：surface replace 只删可见节点，原 durable 事件不变（`dsh-session/src/session.ts:205-213`）。
- seq 语义：单调序号（`dsh-session/src/types.ts:493`），**不重编号**；被 shadow 的旧 seq 仍可按 seq 读出（查询层三态 `current | shadowed | log-only`，`dsh-session-query/src/types.ts:39`）。注意 surface **位置序**与 seq 数值序在 replace 之后可能不一致（`dsh-compaction/src/types.ts:107-114`）。

### 1.4 事件与标记

- 事件四种：`compaction/start | summary | end | prune`（`dsh-compaction/src/types.ts:24/34/72/82`），均 log-only；无 `compaction/after` 之类的事后钩子（不可拦截/否决，只有摘要失败 waterfall `compaction/summary-error` 可插入，`dsh-compaction/src/index.ts:106`）。
- checkpoint 消息的识别标记：`source.kind === 'compact-checkpoint'` + `compactionId`（`checkpoint.ts:18-24, 48-49`）。
- 强制约束：replacement 的 `sourceEventSeqs` 必须覆盖全部被 shadow 节点，否则 append 抛错（`dsh-session/src/surface.ts:344-345`）。

## 2. 插件侧实测表现（2026-12-10，本会话经历一次真实 `/compact`）

**兼容的部分（全部实测通过）：**

- 识别：三证明（无 `kernelBlockId` + 摘要无引擎 provenance + 事件带 LLM 调用）把宿主块判为 `native`，登记为 `native-<compactionId>` opaque 块（`src/state.ts:41`）。`acp_status` 正确打出 `Foreign compactions: seq 26930 (66636t shadowed)`。
- 数据零丢失：`recall({ blockId: '<compactionId>' })` 读回该块全部 3880 条原始消息；被 shadow 的旧 seq 也能按 seq 读。
- nudge 静默一代：`billPredatesLatestRewrite`（`src/usage.ts`）拿 durable checkpoint seq 对比账单 seq，压缩后压力数字冻结窗口内不发任何档位，避免拿压缩前的旧账再催一次。
- 插件不删外来压缩的消息（删过的旧版会 split-brain 并让自己的块被 `syncBlocks` 误判 deactivate，`src/nudge.ts` 有踩坑记录）。

**三处损耗/缺口：**

1. **宿主 compact 会吞掉 ACP 自己的 checkpoint 节点**：compact 后 `acp_status` 不再有 `Checkpoint seqs` 行，全部 39 个 ACP 块 active 但 carrier 不在 surface 上 → `compress({ startSeq: 'bN' })` 报 "not an active block"，T2/T3 蒸馏路径断掉，块降级为只读归档。
2. **【已修，未发布】`/compact` 在 ACP 独占的预设里是哑的**：`AcpCompactionEngine.compactNow` 曾恒返 `null`（`src/index.ts`），命令层输出 `"No compactable history yet."`——这句话是错的（历史全在），且用户什么都没得到。**修复**：显式用户指令不属于「自动策略不摘要」的否决范围——`compactNow` 现在走引擎已拥有的那一次程序化折叠（`foldLargestEligibleSpan`：与超窗抢救、no-action degrade 同一套守卫几何与持久事务，引擎写标记摘要、不调 LLM），provenance 标明 manual fold，返回真实 `CompactionResult`（命令层打印真实的 "Compacted N history items (~M tokens)"）；`null` 只在「几何确实为空」（无 surface 消息 / 无任何可压区间）时返回；引擎内部的四类失败（内核 ref 缺失、内核拒绝建块、状态里找不到新块、解析出空切片）走**分类错误** `ManualCompactionError('summary', …)`，不再伪装成「无可折历史」——命令层已有对应的友好文案，把内部不一致报成空历史是同一类谎的另一半（一次 review 指出，2026-12-11）。`compactIfNeeded` 保持 null——自动压力策略仍不摘要（设计决定 3 不变）。另外 `runMaintenance` 在 agent 非空闲时同步抛错，现在被分类为 `ManualCompactionError('busy')`，与宿主 `compaction-basic` 一致；折叠期间同时监听维护信号与请求信号（`AbortSignal.any`），用户取消不会出现「UI 说已取消、历史其实已改」。标记摘要的正文按**真实原因**分支（overflow / degrade / manual），不再让用户自己敲的 `/compact` 声称「provider 因超窗拒绝了请求」。回归测试 MC-1…MC-9（`tests/manual-compact.test.ts`；MC-9 钉住「已提交但事务结果不完整」必须抛分类错误，而不是伪装成空历史）。
3. **【已修】显示 id 与读取 id 不一致**：`acp_status` 打 `native-<id>`，`resolveBlockId`（`src/recall.ts`）的前缀匹配比的是裸 id，照抄显示值得到 `not found`。**修复**：`acp_status` 的 **COMPRESSED BLOCKS 段**打的是 `native-<id>`（`src/kernel/report.ts` 打印 `blockId`，native 条目的 `kernelBlockId` 在 `src/state.ts` 里构造为 `native-${blockId}`）；同一份报告里的 **FOREIGN COMPACTIONS 行**打的是 `seq <summarySeq>`，没有 `native-` 前缀，那一路要走 `recall({ seq })`。resolveBlockId 现在剥离 `native-` 前缀再匹配（读回是读取，折叠边界仍由 `parseBoundary` 按原名拒绝）；回归测试 NB-10（`tests/native-backend.test.ts`）钉住三件事——`native-<id>` 与裸 id 都能读回、裸 `native-` 前缀仍是 not found、`parseBoundary` 仍拒绝 `native-<id>` 作蒸馏边界。

## 3. 完善方案（按优先级）

### P1 — ACP 独占时让 `/compact` 说真话（已实施，未发布）

显式用户指令不属于「自动策略不摘要」的否决范围。`compactNow` 现在走引擎已拥有的程序化折叠（`foldLargestEligibleSpan`，三路共用：超窗抢救 / no-action degrade / manual fold），provenance 标明来源；`null` 严格等于「无可折历史」。`compactIfNeeded` 保持 null（自动压力策略永不摘要，设计决定 3 不变）。

原方案的备选（只改文案指路 compress）已否决：用户敲 `/compact` 要的是执行，不是被指路；且引擎内折不调 LLM，成本与文案方案相同。

### P2 — 宿主 compact 吞 carrier 的恢复路径

宿主 replace 不感知 ACP 的 checkpoint 节点，折掉后 ACP 块失去蒸馏锚。可做：

- 在 `blockRegistry`/`surfaceCarrierEntries` 之上加一条恢复逻辑：carrier 被 foreign fold 吞掉、但块的 `shadowedSeqs` 仍完整时，把该块的蒸馏锚**重定向到 foreign checkpoint 节点**（读回 originals 的路径不变，`expandShadowedSeqs` 已支持跨块展开）。需要小心：蒸馏写回的是我们自己的 `compaction/summary` 事务，parent 链要把 foreign 块记为 consumed。
- 或者接受现状（块降级为归档），在 README 的分工一节写明「宿主 compact 之后 ACP 的未蒸馏块退化为只读」，不再承诺蒸馏。

倾向：先落文档写明现状；恢复逻辑等下一个真实会话需求出现再做（收益/风险比不确定）。

### P3 — `nativeCompactLanguage` 已覆盖的兜底摘要语言问题

无需新动作：宿主 basic 兜底摘要英文的问题已由 `nativeCompactLanguage: 'zh'` 解决（`src/native-compact.ts`），本次调查确认了 basic 会继续留在 preset realm，该开关保持有效。

## 4. 本次调查修掉的东西

- `(fix) recall accepts the native-<id> spelling acp_status prints` — `src/recall.ts` resolveBlockId 剥 `native-` 前缀；`tests/native-backend.test.ts` NB-10。
- 验证：`npm run typecheck` 0 错；`npm test` 1022 项 1004 pass / 0 fail / 18 skip；`npm run build` 成功。
