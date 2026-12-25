# billion-context-dsh

[中文](./README.md) | [English](./README.en.md)

> **本仓是自维护分支（fork）**
> 上游 [Tyan66666/billion-context-dsh](https://github.com/Tyan66666/billion-context-dsh) 已于 2026-10 停止维护并指向官方统一版 [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context)。本分支继续维护 **DSH 专用适配层**，按 DSH 宿主版本更新 peer 范围与依赖；文中指向 `Tyan66666/…` 的 issue/PR 链接仍是上游仓库的历史记录（那些编号在本仓不存在）。
> **⚠️ 测试版声明——请勿用于生产环境**
> 本项目（已发布的最新 tag 是 **v0.3.8**）仍处于开发中的测试版。[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 本身也处于**公开测试版**阶段。**请勿将两者用于工程化 / 生产环境**——预期会有破坏性变更与粗糙之处。

<p align="center">
<strong>衷心感谢以下项目——请给它们一个 ⭐：</strong>
<br />
<a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> ·
<a href="https://github.com/ranxianglei/billion-context-pi">billion-context-pi</a> ·
<a href="https://github.com/ranxianglei/acp-kernel">acp-kernel</a> ·
<a href="https://github.com/ranxianglei/opencode-acp">opencode-acp</a>
</p>

<p align="center">
<strong>Billion-Context</strong> for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>
<br />
由模型决定<em>何时</em>压缩、<em>压缩什么</em>——而不是一个硬性上限。
</p>

---

<p align="center">
<a href="https://www.npmjs.com/package/billion-context-dsh"><img src="https://img.shields.io/npm/v/billion-context-dsh.svg?style=flat-square" alt="npm"></a>
<a href="https://github.com/russetbits/billion-context-dsh/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg?style=flat-square" alt="license"></a>
<a href="https://github.com/russetbits/billion-context-dsh"><img src="https://img.shields.io/badge/GitHub-russetbits%2Fbillion-context-dsh-181717?style=flat-square&logo=github" alt="GitHub"></a>
<a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/topic-dsh--plugin-blue?style=flat-square" alt="dsh-plugin"></a>
</p>

<p align="center">
<code>npm install billion-context-dsh</code>
</p>

---

## 为什么？

当对话变长，模型会耗尽上下文。多数工具直接硬截断——悄悄丢弃早期消息。**billion-context-dsh** 给模型一个 `compress` 工具：由 LLM 决定**何时**、**压缩什么**，写成高保真摘要，保留关键细节（文件路径、决策、错误信息）的同时回收上下文空间。

与 DSH 内置的自动压缩（用自动生成的摘要替换一段范围）不同，billion-context-dsh：

- **模型驱动** —— 摘要由模型自己书写，没有第二次 LLM 摘要调用
- **只建议、不强令** —— 自动策略只 *nudge*（提醒），是否压缩、何时压缩由模型决定（两个例外都写引擎自己生成的标记摘要：provider 确认的上下文超窗会让引擎抢救一次，见 `maxOverflowRetries`；连续多个紧急回合提醒无效时它会自己折一次，见 `emergencyFoldAfterTurns`）
- **持久且可恢复** —— 压缩范围成为 checkpoint 节点，原文保留在 append-only 会话日志中；`recall` 既能按关键词在块内检索，也能按块/seq 把原文读回来（两种形态互斥，一次调用只用一种）
- **长任务稳得住** —— 每一步都接着前面的成果走，关键结论持续可用、不断叠加，超长任务更容易跑完
- **上下文始终精简** —— 每次请求都只用少量、精炼的上下文，只保留关键信息；不做大段统一压缩，细节不随之衰失，token 消耗自然更低

这是 [billion-context-pi](https://github.com/ranxianglei/billion-context-pi)（Pi 编码代理适配器）在 DeepSeek Harness 上的移植：压缩内核源自 [acp-kernel](https://github.com/ranxianglei/acp-kernel)，现已内化为本仓自有源码（`src/kernel/`），适配层针对 DSH 的 durable-surface 模型重写——经过验证的映射关系见 [docs](https://github.com/russetbits/billion-context-dsh/tree/main/docs)。

## 安装

> 💡 **想让 DeepSeek Harness 帮你装？** 本仓库本身就运行在 DSH 上：把
> [docs/INSTALL.md](docs/INSTALL.md) 交给会话里的 agent，它会读取指南、解析
> 你的 profile、编辑组合配置并验证挂载。前提：① 配置写在 `~/.dsh` 下，需要
> 你批准一次文件权限；② 装完让它调用 `acp_status` 自证。

**方式一（推荐）：DSH 商店 / `dsh plugin` 一键装（bundle）——装完即全局生效，零配置。**

在 DSH 的插件商店里点安装，或命令行执行：

```bash
dsh plugin --profile web add billion-context-dsh
```

命令内部会装包并把本包的 bundle 补丁（[cordis.patch.yml](cordis.patch.yml)）自动挂进该 profile 的层栈。补丁只做一件事：

- **把 ACP 引擎挂到 host 平面**——三个模型工具（`compress` / `recall` / `acp_status`）、`/acp-prune` 命令、nudge、ACP 提示词段对该 profile 的**所有模式**（standard / code / minimal / cordis / 自定义预设）生效。窗口自动探测、工具/命令/nudge 默认全开，**无需任何手工配置**。

补丁**不再禁用宿主的 `compaction-basic`**：宿主压缩是**默认兜底策略**，插件不删它。以前那行 `compaction-basic disabled: true` 删掉有两个理由——它读起来像"插件取代宿主压缩"，而这不是策略；而且决定归属的本来也不是这行：现代 DSH 的 web bundle 自带根平面禁用，根平面的归属也可以由插件在运行期让位（同名开关 `disableBasic`，**默认 `false`**，插件不注入改变宿主组合，最大化兼容性；开启时触达面**只限根平面的组合行**，`entry.id` 不含 `:`）。预设 realm 里的 basic 一律不碰——它是该 realm 内 `compaction` 服务的唯一提供者，动过就四个 preset 全报 "waiting for compaction" 并连 `/compact` 一起死。现代 web line 不需要它：`dsh-web-app` 自己已在根平面 disable basic 并把 basic 放进各 preset realm。只有在「宿主既没自带根平面 disable、也没有 preset realm」的组合上想让 ACP 接管根 `ctx.compaction`，才显式设 `disableBasic: true`（或在你的 patch 里禁用那一行）。

装完**重启 `dsh`**（bundle 层在启动时组合），新开会话即可用——让模型调用 `acp_status` 或执行 `/acp-prune status` 自证。分工是这样分的：shipped 预设（standard / code / cordis）内部的 realm 级 `compaction-basic` 自动压缩兜底仍然保留（这些模式里"自动摘要"照旧，ACP 工具与 nudge 并存）；minimal 等不带 compaction realm 的预设直接使用本引擎。**ACP 是更早也更便宜的一条**：nudge 提醒 + 模型自己写摘要 = 零额外 LLM 调用，且阈值刻意压在宿主 `thresholdRatio 0.8` 线之前；**宿主是失效时的兜底**：ACP 在 `agent/request-finish` 上回 `next()`（无可折区、预算用尽、或折完仍放不下窗口）时，waterfall 就落到 basic。

两种压缩互不认账但有契约：宿主 `/compact` 折叠的内容（native 块）被插件识别为 opaque 块——数据零丢失（原文全在日志里，`recall` 照常读回，接受 `acp_status` 打出的 `native-<id>` 写法），nudge 静默一代，但宿主折叠会把插件未蒸馏的 checkpoint 节点一并吞掉（那些块退化为只读归档，不能再蒸馏）。反向同理：minimal 等预设里 `/compact` 由本引擎应答——引擎折掉一段最大合规范围（引擎写标记摘要、不调 LLM），无可折历史时才如实返回"无可压缩历史"。细节与实测见 [docs/host-compact-interop-design.md](docs/host-compact-interop-design.md)。

> **与 DSH 版本的兼容性。** 包把七个运行期 seam 包（`dsh-compaction` /
> `dsh-session` / `dsh-llm` / `dsh-tools` / `dsh-settings` / `dsh-token-meter` /
> `dsh-compaction-tool-result-pruner`）都声明为 peer
> 依赖，共享同一个
> 范围 `>=0.4.0-0 <0.5.0-0`——**只支持 0.4.0 线**，当前开发基线是 devDeps 钉住的 DSH `0.4.0-alpha.1`；`engines.dsh` 同时声明同一区间 `>=0.4.0-0 <0.5.0-0`。宿主的安装门禁在清单有 `engines.dsh` 时**只看它**、忽略所有 `@deepseek-ai/dsh*` peer 范围；没有 `engines.dsh` 时才逐个核对 peer。两者现在同区间、互为显式声明，任一机制都能独立判定兼容性。验证走代码真正读取宿主的方式：`DSH_HOST_MODULES=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules npm test` 让宿主兼容探针咬住**已安装的宿主**而不是静默跳过。
>
> **0.3.0 及更早的宿主线不再受支持。** 0.4.0 把 `agent/request-error` 换成 `agent/request-finish`：每个结束的请求都会经过它，失败信息在 `reason.failure`（`reason.kind` 为 `error` 或 `aborted`），`RequestErrorAction` 类型删除；本引擎的溢出恢复监听已按新事件重写（先判 `reason.kind`，其余原因一律 `next()`）。加上 0.3.0 的会话 API 重构（`Session.append` 数组签名、`Session.create` 删除、`Session` 值搬到 `@deepseek-ai/dsh-session-store`），一个构建只服务一条宿主线。
>
> 范围写成显式区间而非 caret 是**有意为之**：下界 `0.4.0-0` 在 node-semver 里排序在任何 `0.4.0-x` 预发布之前（数字标识符先于字母标识符），所以 0.4.0 的 alpha / rc / 正式版全部落在带内，0.3.x 全部落在带外；`-0` 后缀同时让普通 semver 与宿主门禁的 `{ includePrerelease: true }` 两种求值口径一致。上界 `0.5.0-0` 挡住未经验证的下一版本线（house rule；上界每完成一轮逐线验证才放宽一次）。带内的 replace 协议自 `0.1.5` 线起就是严格的 `{ op, startSeq, endSeq }`（只接受这三个字段，issue #136），本引擎只输出这一形态；更旧的线如今也一并落在下界之外。把这七个 seam 包一并声明为 peer（而不只是 `dsh-compaction`），是为了让
> 安装在 pnpm 的集成/封存布局下仍能把它们解析到**宿主自己的副本**，而不是
> 某个与宿主不一致的陈旧嵌套副本。
>
> 行为注记（0.1.5 起）：宿主不再允许"不可见"替换节点，引擎清理孤立工具消息时
> 会在其位置留下一条短可见占位消息；宿主的系统提示节点（surface node 0）被排除
> 在可压缩范围表之外。

**方式二：纯 `npm install`（只装包，需要手写组合行）。**

```bash
npm install billion-context-dsh
```

这只把包装进你的项目/全局，**不会**触碰任何 profile——请按下方「两种生效范围与自定义」手写组合行，引擎才会挂载。

**git 源安装（`github:` 规格，插件商店展示的形态）。** 自 2026-11-30 起 `dist/` 不再提交到仓库（历史已剥离），git 源安装**需要先构建**：clone 后 `npm install && npm run build`，再把产物放进你的 profile（或 fork 后推一个带 `dist/` 的自有 tag）。从 npm 安装仍是开箱即用的（npm 包自带构建产物），pnpm 11 默认拦截构建脚本（`allowBuilds`）的机制只影响从源码构建的路径：

```bash
dsh plugin --profile web add github:russetbits/billion-context-dsh#v0.3.8
```

建议带 `#<tag>` 安装，拿到与对应 npm 版本完全一致的产物；不带 ref 则装默认分支的最新构建。只有 clone 仓库自行从源码构建（`npm run build`）才需要放行构建。背景与方案取舍见 [docs/git-source-install-design.md](docs/git-source-install-design.md)（issue #92）。

## 两种生效范围与自定义

本节服务于两类人：① 方式二（纯 npm 安装，必须手写组合行）；② 方式一用户想自定义 `config`（bundle 已有默认行为，只需用**同 id** 行覆盖）。

**自定义 config（方式一 bundle 用户）。** 在你的 profile 补丁（如 `~/.dsh/profiles/web/cordis.patch.yml`）里追加一个 `compaction-acp` 行并附 `config:`——同 id 行覆盖 bundle 的默认行：

```yaml
- id: compaction-acp
  name: 'billion-context-dsh'
  config:
    modelContextLimit: 128000   # 可选；省略时自动探测模型真实窗口（回退 128000）
```

**全局生效（host 平面，所有模式）——推荐**。这是方式一 bundle 的默认行为；纯 npm 安装的用户在 profile 补丁中追加以下行即可（bundle 用户什么都不用写）：

```yaml
# ACP 作为全局压缩后端：三个模型工具 + `/acp-prune` 命令 + nudge + ACP 提示词段，
# 对所有模式（standard / code / minimal / cordis / 自定义预设）生效。
# 同一 realm 内只能有一个后端 provide `ctx.compaction`（第二个 provide 直接抛错并
# dispose 该 fiber），所以根平面的让位由引擎在运行期完成（`disableBasic` 默认 false——需要时显式开启，
# 只碰根平面行）；显式写一行 disable 只是把同一件事写进组合，可选。
- insert:
    - id: compaction-acp
      name: 'billion-context-dsh'
      config:
        modelContextLimit: 128000   # 可选；省略时自动探测模型真实窗口（回退 128000）
```

**（可选）自定义提示词文案 —— `config.prompts`。** 所有模型可见的提示词（普通/紧急 nudge 首句、上下文分解、变化行、批量提示、折叠成本行、上下文长度行、宿主剪枝触发线行、快照说明行、tier 蒸馏行、范围表、ACP system prompt 段、三个工具描述）默认**直接复用内核的 `renderNudgeText`**——效率提示、上下文分解、压缩规则、批量提示全部来自 kernel 原文，仅范围表换成 surface-seq 版（kernel 用 mNNNNN 引用，我们架构没有 `<acp>` 标签；seq 范围表同样携带 `[tool X% | text Y%]` 组成占比并 oldest-first 排序，与 kernel 展示语义一致）。覆盖任一 nudge 槽位后自动切换到模板渲染。模板支持命名占位符（如 nudge 的 `{pct}`、`{philosophy}`、范围表的 `{surface}`），**构造期校验**：占位符拼写错误会在引擎启动时抛错（fail-fast），而不是把字面 `{pct}` 漏进模型上下文：

```yaml
      config:
        modelContextLimit: 128000
        prompts:
          nudge:
            # 压力数字只有一个分母 = 窗口：{windowPct} = 当前长度 ÷ {raw}，{linePct} = 触发线 ÷ {raw}，
            # {leftPct} = 距触发线还剩多少窗口。不写「占预算 n%」那种把触发线当 100% 的第二分母——
            # 同一句话里出现两种分母就会被读成算错（实测「58%(占可用预算)」与界面 31% 对不上）。
            normal: '当前上下文 {tokens}t（窗口 {raw}t 的 {windowPct}%）。宿主剪枝触发线 {linePct}%，还剩 {leftPct}%。这是效率提示，不是溢出告警：尽早折叠已消费区间。'
            # 纯中文：清空三条默认英文行，只留上面这一句
            caliber: ''
            hostPressure: ''
            snapshot: '主数是宿主对下一请求的投影（与 ContextMeter 同一个数），provider 账单并排显示；两者都不会原地刷新。'
          tools:
            acpStatus: '报告 ACP 块账本：压缩块数、回收 token、当前上下文压力。'  # 自定义工具描述
          philosophy: '压缩哲学：只压已经消费完的区间，摘要成为唯一记录。'  # 值槽：替换喂进 {philosophy} 的 kernel 常量
```

除整段模板外，还有四个**值槽** `philosophy` / `howToCompressRules` / `tier2DistillRules` / `tier3CondenseRules`：它们覆盖的是喂进 `systemPrompt` 四个占位符的**值**（默认 = 内核常量），与 `systemPrompt` 整段覆盖正交共存；纯文本、不做占位符校验，`null` 退回 kernel 常量。值槽只经系统提示到达模型——nudge 正文根本不带哲学/规则段（内核渲染期即不拼装，模板路径再摘一道）。

可配置槽位清单、每槽可用占位符、空串/`null` 语义见 [docs/configurable-prompts-design.md](docs/configurable-prompts-design.md)。未配置 `prompts` 的部署直接使用 kernel 渲染（对齐 kernel/pi，见设计文档 v6）。

**（可选）运行时设置 —— 编辑 `~/.dsh/settings.yaml` 或 `/acp-prune config`，无需重启。** 六个标量键（`modelContextLimit`、`autoModelContextLimit`、`nudgeChangeFloorPct`、`nudgeMaxContextLimitPct`、`nudgeEmergencyThresholdPct`、`autoNudge`，见「配置」表中带「运行时热调」标记的行）在宿主 settings 层有一份可热改的副本：编辑 settings 文件或 `/acp-prune config` 会**立即生效于运行中的会话**（组合行 `config:` 仍是起点——分层为 schema 默认 → 组合行 → 用户 settings 段）：

```yaml
# ~/.dsh/settings.yaml
compaction-acp:
  nudgeMaxContextLimitPct: 0.72   # 保存即生效，无需重启
```

```text
/acp-prune config                                  # 列出六个键当前值 + 来源层（user / base / default）
/acp-prune config set nudgeMaxContextLimitPct 0.72 # 热改一个键
/acp-prune config set autoNudge false              # 布尔键（false 是合法值）
/acp-prune config reset nudgeMaxContextLimitPct    # 退回组合行 / 引擎默认
/acp-prune config reset all
```

窗口相关键（`modelContextLimit` / `autoModelContextLimit`）改动会清空窗口探测缓存——下一次 pre-step 按新值重新探测（探测失败也会被缓存，正是靠这个机制在修复网关后重新探测）。无 settings provider 的纯 npm 安装组合下 `/acp-prune config` 降级为指引文案；DSH ≥0.1.7 宿主线经更名后的 `SettingsForms` 服务完成写路径（按 profile entry id 寻址，六个键在引擎静态 Config schema 中标 `.volatile()`，提交值自下一次读取起生效、每步重解快照触发诊断）；两种 API 形状都不匹配的宿主干净降级：启动时记一条 warn，引擎与工具不受影响（issues #173/#193）；`settingsEnabled: false` 可整体关闭该集成（组合行专用，不进 settings 层——开关不能关掉自己）。设计细节见 [docs/settings-integration-design.md](docs/settings-integration-design.md)。

**单模式生效（agent preset 的 `compaction` realm）**。这是**可选的完全接管**形态：同一 realm 内两个后端不能并存，要在某个模式下完全由 ACP 决定压缩时机，就先在该 realm 内*禁用（或删除）原有的 `dsh-compaction-basic` 行*，再插入本引擎。不做这一步时该 realm 的宿主 basic 继续做默认兜底（自动压力压缩 + `/compact`），ACP 只提供工具与 nudge：

```yaml
# 先禁用 realm 内默认后端（或直接删掉这一行）
- id: compaction-basic
  disabled: true

# 再插入本引擎
- id: compaction-acp
  name: 'billion-context-dsh'
  config:
    modelContextLimit: 128000   # 可选；省略时自动探测模型真实窗口（回退 128000）
```

> **每个 agent 只留一个上下文管理器。** 两个后端同时 provide `ctx.compaction` 会冲突——同一 realm 内切勿并存。完整安装与验证指南见 [docs/INSTALL.md](docs/INSTALL.md)。

## 工作原理

DSH 的每个模型请求都派生自其 append-only 会话日志（*surface*）。ACP 语义直接映射到这一模型：

| ACP 概念 | DSH 实现 |
|---|---|
| `compress` 工具遮蔽一段范围 | 持久化 `surfaceOp: { op: 'replace' }`——模型书写的摘要成为 checkpoint 节点；原文保留在日志中 |
| refs（`m00001` 标签） | surface seq，由 nudge 的可压缩范围表携带 |
| 范围表的三种诚实 | 表只能列「单独折得起」的行（一行低于 `MIN_CONDENSE_SPAN_TOKENS` 单独提交必被拒，列出来是死行），但**沉默不等于没有**。2026-12-10 起三处补齐：①一步最划算（`Best batch here`，按回本排名）与 `condense` 实际走的最老前缀（`maxRows` / `maxReclaim`）**同时印出**——只印一个数字时，表里躺着 76K 的行却只报 6.6K，模型会以为最优解是那 6.6K；②行与行存在**包含关系**（内核在用户回合与保护行处切段，同一段工作会同时以宽行和窄行出现），窄行标注 `⊂ seq A..B`（含义在 system prompt 的 READING A NUDGE 一节一次讲清），否则两行都折会为同一份内容付两次重读；③低于门槛的段以 `below-floor: N span(s), ~Xt` 计数并点名 `condense`——它选举最老前缀时会把这些小段连着吸收进同一批，所以没有一段是够不着的。`acp_status` 同样输出第 ③ 行（engine 侧统计，内核只看得见自己的推荐） |
| nudge（"效率提示——尽早压缩保持精简"） | 由内核的压力决策在 `agent/pre-step` 注入——效率通知 + 上下文分解 + 压缩规则，语气对齐 kernel/pi；绝非命令 |
| `recall` | 两种互斥形态：`query` 从日志重建块摘要 + 被遮蔽原文 + 仍可见表面的统一文档集（按日志快照缓存：新事件落盘前重复搜索直接复用，issue #133），交内核 `searchBlocks`（hybrid：词干化 + CJK bigram + 字符 n-gram 模糊）打分，命中回链所属块；`blockId`/`seq` 从日志只读恢复被遮蔽的原文 |
| `acp_status` | CONTEXT BREAKDOWN（tool/text/summaries 占可见总量）+ 压缩块账本（按块的 `topic` 列出；compress 调用没给 topic 时，引擎用该次 summary 的第一句有实义的话给它命名，免得长会话的列表变成一片 `(no topic)`）+ nudge 决策行 + `Checkpoint seqs` 行（active 块的 `bN → seq` 映射——压缩某个 checkpoint seq 即蒸馏该块，issue #60）；不含上下文窗口；支持 `detail` 钻取（compressed / visible / messages，无参数 = overview）+ `tool`/`sort`/`limit` |
| 块状态 | 内存内核状态 + **日志重建账本**（无旁车文件） |
| 分层蒸馏（T2/T3） | 再次压缩某块的摘要节点 = 蒸馏该块（tier 2），蒸馏 tier-2 块得 tier 3；tier 与内核块 id 持久化进日志，重启后内核状态从日志再水合、可继续蒸馏 |
| 压缩记账（影子价格） | `shadowedTokenCount`（宿主占用率据此扣减）**用宿主 token-meter 的固定启发价计价**（`ctx.tokenMeter.measure` 优先、按 `heuristicTokens ?? tokens` 读固定启发价基准，`src/host-tokens.ts` 精确镜像兜底）——绝不混用插件内部的 CJK 感知估算（那是展示货币，混用会把宿主账本扣成负数、卡死中文会话，issue #54），也不按路由重定价的 `node.tokens` 计价（0.1.2+ 图片路由计价下那是请求压力价，读它会让含图片区间的 claim 虚报视觉价、同样扣穿账本，issue #103） |
| 图片/文件块可见性 | `image`/`file` 块没有字符，早先被投影层静默丢弃——于是它们在压缩范围表里没有 ref、不能当边界、不受内核"最近一条 user 消息"保护，还按 0 token 计价（截图会话里最后一条提问可能被整段压掉，issue #117）。现在 `extractText` 用附件的持久元数据生成一行确定性占位符（`[image image/png shot.png 800x600 4.2KB]`、`[file notes.txt 1.0KB]`，与宿主对文件的 handle 文本投影同源），媒体价格读宿主 token-meter 节点上 `tokens` 与 `heuristicTokens` 的差值（该节点只暴露这两个价格：`tokens` 是当前路由下的请求压力，媒体出现时带适配器声明的视觉价，`heuristicTokens` 是与路由无关的固定启发式——差值即路由多收的那部分），并在此之上**叠加宿主固定启发式对媒体引用的结构价**（`hostMediaStructuralPrice`，镜像宿主自己的 `estimateStructuralBlock`）：今天所有适配器都不声明视觉价，差值恒为 0，只读差值会让图片重新看起来"免费"，范围表行尾标注 `[+N images]`；无媒体的会话不做任何额外测量 |
| 注入指令行卫生 | 宿主会把 AGENTS.md 等策略文件注入会话表面；压缩其**当前副本**会让宿主立刻重注入同一份文件——压缩→重注→压缩死循环（issue #71）。可压缩范围表把注入行当屏障：永不提供、永不计入段；手动压缩（模型的 compress 工具、人用的 /acp-prune compress 命令）若覆盖某文件的当前副本都会被**直接拒绝**（报错点名行号，并提示过期的旧副本可以压），因为压当前副本没有收益——宿主必重贴。按 `source.changes[].scope`（= 一个文件）分组，只有每组最新副本受保护——被更新取代的旧副本可以安全压缩。skill 目录（`<available_skills>`，dsh-tool-skill 注入）也在同一保护集里，但原因不同：它的重发判定基于目录 digest，感知不到「可见副本已被折叠」——压掉后永不重发，模型永久丢失 skill 发现能力（issue #185）。最新可见目录同样硬拒绝（source 字段缺失时凭正文里的 `<available_skills>` 标记识别），被取代的旧目录可安全压缩自 issue #196 起，**最新一条真实用户回合**（活动提问）同样受硬拒绝保护：覆盖它的 span 会被拒绝并点名可重切的区间（理由单独说明「活动用户消息必须保持可见」），被更新回合取代的旧用户消息仍可正常压缩 |

承载性的压缩指引（工具、哲学、摘要规则、tier 蒸馏/浓缩规则）注册为一次性系统提示段；每条 nudge 携带精简版（效率提示首句 + 上下文分解 + 范围表 + 批量提示），哲学与压缩规则段不再随 nudge 重复。刻意**不做自动摘要**：自动策略只 nudge 模型（`compactIfNeeded` 返回 null）。

## 视频讲解

本项目继承的 ACP 哲学讲解——主动上下文压缩如何在约 20 万 token 内保持会话精简（opencode-acp 与 billion-context-pi）。*视频原作者：[裘香莲](https://space.bilibili.com/)（B 站 UP 主），非本项目制作。*

[![在 B 站观看](https://i1.hdslb.com/bfs/archive/083a77fede77502cbd6b2e206f8aadcc4dacc7ea.jpg)](https://www.bilibili.com/video/BV1qAMR6MEA4/)

## 模型工具

| 工具 | 作用 |
| --- | --- |
| `compress` | 用你书写的紧凑摘要替换 seq 范围（边界自动平衡到 tool-call/result 配对点）；对某块的摘要节点再次压缩 = 分层蒸馏（tier 2/3）。每个 range 可附 `verifiedReadings: string[]`——记录该范围里你实际读过并核实过的文件/章节，随摘要持久化，并在 compress 结果中以 `verified: …` 回显，后续回合不必重读即可知道哪些已核实。`compress({ condense: { summary } })` 是**引擎选段**的折叠：引擎从当前表面挑出**最大的可行连续段**（屏障=各 scope 的最新注入副本、最新 skill 目录、checkpoint 载体、系统节点、活动用户回合；被取代的旧注入副本一起折掉，因为它们不会回来），一次 replace 落地，模型只写交接 note——note 该含 `## Task`（这段任务的原话）与 `## Now`（当下在做什么、下一步）——缺标题只是**警告**，折叠照落（旧的硬拒绝已删：拒绝一次要重写整条 note、再付一次整段重算，比标题本身贵得多）。nudge 区间表**不再印 `fold ~N` 与 `payback`**：表每轮只渲染一次、之后不刷新，而折叠的真实成本要到执行那一刻才算得出——轮内新增的每一个字节都落在改写点之后、都要重算。实测四组「轮初报价 vs 折叠后首请求实收」比值为 **2.5–18.7×**（更早 12 组为 0.01–4.99），也就是说任何印在表里的价格都会这样说谎。表只保留不会漂移的量：区间顺序（越靠后越便宜）与每段自身大小；付了多少只看结果行。`{foldCost}` / `{payback}` 两个 slot 仍然保留，用户自定义模板想用还可以印，只是默认不再印。改写点位置仍是杠杆（越靠前越贵），一次调用只付一次，所以已消费的区间批量折进同一次调用。`condense` 还会在**落盘之前**拒两种情况：note 重量超过被折叠段的 `MAX_NOTE_WEIGHT_RATIO`（0.35）——那种 note 等于把原文又抄一遍还永久常驻在每个后续请求里，折叠永远赚不回成本；以及选中的段折完剩不到 `foldFloorPct`（见下表）。顶层 `force: true` 解除工作集守卫（note 重量检查不受 force 影响，因为一条臃肿的 note 没有任何合法理由）。模型自己指定的 `content` 区间受同一条工作集守卫约束。 |
| `recall` | **一个入口、两种互斥问法**（`query` 与 `blockId`/`seq` 同给会被拒绝并点名该去掉哪个）：<br>① `recall({ query })` 按关键词搜索压缩块摘要、被遮蔽原文与仍可见表面（内核 hybrid 检索：词干化 + CJK bigram + 模糊），命中回链所属块或可见 seq，`maxResults` 控制条数（默认 5）；<br>② `recall({ blockId })` 恢复已压缩块的原始内容（只读；接受 acp_status 显示的 `bN` 或 compaction id；大块按字符预算分页，默认每页约 7K 字符、至多 100 条，使普通页面低于宿主 tool-result 截断阈值 8192，`offset`/`pageLimit` + 续页提示走完全块），`recall({ seq })` 精读单条事件原文（`chars` 限长，默认 20000、上限 100000） |
| `acp_status` | CONTEXT BREAKDOWN（tool/text/summaries 占可见总量）+ 压缩块账本（按块的 `topic` 列出；compress 调用没给 topic 时，引擎用该次 summary 的第一句有实义的话给它命名，免得长会话的列表变成一片 `(no topic)`）+ nudge 决策行 + `Checkpoint seqs` 行（active 块的 `bN → seq` 蒸馏入口，issue #60）；不含上下文窗口。另有两行引擎追加的模型侧数据：`Request input sizes: live | peak | window N (P% used) | host takes the session at N (P% of the window) | room N to that line (P% of the window)`（`live`/`peak` 取自提供商计费头里最新一次请求的 prompt 长度，不是本引擎的估算；`window` 是路由的原始窗口，占用百分比一律除以它，可用输入预算与宿主剪枝触发线各自单独成一行并同样以窗口为分母——同一会话曾在这里读 59%、宿主界面读 21%，原因就是同一句话里混了两种分母。折一次的代价 ≈ 把改写点之后的部分整段重算一次，所以百分比本身不足以判断值不值）与 `Fold barriers: N`（每次折叠都会留下**永久不可再折**的摘要节点，N 是已花掉的额度，越大意味着后续可折的连续段越小。这一行不再给「解禁阈值」：此前删掉了按折叠次数推算的门（折叠次数并不度量屏障债务，见上表 `condense`），而低于下限的折叠已不存在：模型路径直接拒绝，`force: true` 是操作者自己的唯一出口）。第三行 `Fold floor: …` 报出会**拒绝**折叠的存活下限（原先只在 nudge 里可见，而 nudge 只在压力越过阈值时才发，所以中等压力下的模型是在盲调 `condense`），数值取自与门禁同一个 `foldPricingFor`；接近下限时提示选**更窄**的区间——折叠留下的是它没有删掉的存活量，更宽反而撞进门禁。刻意不打印「最优候选区间」：算它要跑 `buildCompressibleSeqRanges`，其孤儿清理会**追加** durable prune 事件，而 `acp_status` 是只读工具。支持钻取：`detail:"compressed"` 逐块、`detail:"visible"` 合并后的可折区间、`detail:"messages"` 逐消息，无参数 = overview；`tool` 过滤（仅 `detail:"messages"`）、`sort` 排序、`limit` 截断。钻取行 ref 是内核 mN——可直接作为 `compress` 的 `startSeq`/`endSeq`（自动映射为 live surface seq）；`Surface:` 的 seq 同样可用 |
| `/acp-prune` | 从命令栏执行 status / compress / decompress / config；status 额外展示 human-side 窗口信息（estimated context、context window 来源、压缩账本、**nudge 仲裁**——`nudge: idle/ACTIVE — reason` 及距下一次 nudge 还差多少 token，与 nudge 路径同一内核判定） |

- **摘要标源（模型自写摘要的框架行）**：每条压缩摘要在写入时前置 `[Model-written summary — not user words; re-verify any obligations before relying on them]`——同时写进持久化摘要事件与其 checkpoint 节点（同一份文本），投影路径对旧块幂等补框。目的：阻止模型把摘要里的义务句当成用户原话直接执行。
- **瘦身 nudge**：压缩哲学/规则段不再随每次 nudge 重复（它们已在系统提示里）——内核渲染期即不拼装（`renderNudgeText(…, { omitGuidance: true })`）；nudge 正文只保留触发框架 + 上下文分解 + 范围表 + 批量提示。模板路径（`config.prompts.nudge`）仍会摘除这些段落，因为 `{philosophy}` 占位符为兼容既有覆盖仍被校验器接受。设计背景：[docs/injection-governance-design.md](docs/injection-governance-design.md)。
- **未移植的上游能力 — `acp_rule`（永久规则层）**：上游 billion-context-pi 还有第五个模型工具 `acp_rule`（opt-in：`"rules": true`），用于在对话中途登记**能穿越压缩**的原则级提醒。本移植版尚未包含它。**内核侧什么都没有**：规则 API（`RULE_TOOL_NAME` / `addRule` / `removeRule` / `clearRules` / `formatRulesForPrompt` / `formatRulesList` / `resolveRuleLimits`，上游 `acp-kernel` 的 `dist/rules.js`）从未随内核内化进入本仓。曾经残留的一小截外壳——规则的记录类型、`Config` 上的规则段及其形状校验、state 上的规则计数——也一并删掉了：没有任何代码能写进一条规则，留着只会让人以为接口还在等着被接上。`tests/kernel-protected-tools.test.ts` 另外守着内核的受保护工具名单不许出现 `acp_rule`（本引擎从不注册它，那条项永远匹配不到任何消息）。因此移植 `acp_rule` 是从零在内核里写出这套模块，而不是接一个现成接口。移植计划见旧 fork 的 [issue #189](https://github.com/Tyan66666/billion-context-dsh/issues/189)（该仓库已停更，仅作历史参考）。过渡期变通：长期约定写入 AGENTS.md（注入行受屏障/pin 机制保护，天然穿越压缩），或经 `config.prompts.systemPrompt` 静态注入——两者都不支持会话中途登记/列举/撤销规则。

## 上游项目与致谢

本项目是一个**移植/派生项目**，站在以下上游工作的肩膀上——全部为 MIT 许可。**衷心感谢** [ranxianglei](https://github.com/ranxianglei) 和 DeepSeek Harness 团队创建并开源这些项目：

| 上游项目 | 作者 | 角色 |
|---|---|---|
| **[billion-context-pi](https://github.com/ranxianglei/billion-context-pi)** | [ranxianglei](https://github.com/ranxianglei) | 本项目移植的 Pi 编码代理适配器；适配器设计、工具语义与本项目默认配置的来源 |
| **[acp-kernel](https://github.com/ranxianglei/acp-kernel)** | [ranxianglei](https://github.com/ranxianglei) | 框架无关的上下文压缩引擎——**内核源自它，已内化为本仓 `src/kernel/`**（refs、blocks、tiers、nudge 决策、search、status） |
| **[opencode-acp](https://github.com/ranxianglei/opencode-acp)** | [ranxianglei](https://github.com/ranxianglei) | ACP（"模型决定何时压缩、压缩什么"）设计的源头 |
| **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** | DeepSeek AI | 本项目所扩展的宿主平台（compaction 能力接缝、agent preset、持久化会话日志） |

本仓压缩内核源自 `acp-kernel`、默认行为源自 `billion-context-pi`；内核已是本仓自有源码（`src/kernel/`）；DSH 适配层（会话事件投影、持久化表面事务、模型工具、nudge、配置）为本仓库原创。上游版权与许可归其各自作者所有；本项目的许可条款见 [LICENSE](LICENSE)。

## 斜杠命令 `/acp-prune`

四个子命令，不带参数等同于 `status`：

- `/acp-prune status` — 面板：窗口来源与输出预留扣减明细、当前 nudge 判定（`nudge: idle/ACTIVE — reason` 与距下一次提醒还差多少）、区块账本与压缩历史。只读，不写状态。
- `/acp-prune compress <startSeq> <endSeq> <summary…>` — 人工折一段区间，走的就是模型工具 `compress` 那套 T1 区间事务与守卫（受保护行、活检查点载体同样会拒），只是摘要由你写。
- `/acp-prune decompress <blockId> [offset] [limit]` — 读回某个已折叠区块的原文；`bN` 与区块 id 前缀都接受，超长结果分页并给出续读提示。模型侧的对应读工具是 `recall`。
- `/acp-prune config [list | set <key> <value> | reset <key>|all]` — 读写六个可热调标量（见下面的配置表），改动立即生效、无需重启；`reset` 回到组合行的值。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `modelContextLimit` | 自动探测（回退 `128000`） | 用于内核压力决策的上下文窗口；显式配置时优先且跳过探测。省略时优先读宿主会话投影 `contextPressure.contextWindow`（按**当前真实路由**披露的新窗口，切模型会话自动跟随，无需重启），无投影时再从模型 API 探测；显式配置同样跳过输出预留扣减（分母完全由操作者定义）（运行时热调：`/acp-prune config`） |
| `autoModelContextLimit` | `true` | 从模型 API 自动探测真实窗口（`agent.ctx.llm.resolveModelInfo`）；探测失败回退默认值，`/acp-prune` 命令展示窗口来源（模型工具 `acp_status` 不含窗口信息）。省略时窗口先读宿主投影（`windowFor` → `projectedContextWindow`，`src/window.ts`）再走探测；投影与探测在 `autoModelContextLimit: false` 时均跳过。探测失败会在宿主日志与 `/acp-prune` 面板提示（`restart to re-probe`）——失败结果同样被缓存，修复网关后需重启或显式设置 `modelContextLimit` 才会重新探测。探测成功后还会**扣减 adapter 的每请求输出上限**（`defaultMaxTokens`，窗口末端每请求保证的输出预留）：请求物理适配类决策（truncate、growth 底线）以「可持续输入预算」（窗口 − 输出预留）为分母；nudge 的压力读数与档位阈值则一律以**原始窗口**为分母（`modelContextRawLimit`，见 `coreOverrides` 行）——96K 窗口 + 16K 上限实际最多承载 80K 输入，原裸窗口分母会把用量低估 cap/window（此处 ≈17%；小上下文窗口模型比例更高）；上限未披露、显式配置或探测失败时保持裸窗口行为，`/acp-prune status` 展示扣减明细（raw − reservation）。经 `/acp-prune config` 改动 `modelContextLimit`/`autoModelContextLimit` 会清空窗口缓存，改完即重探 |
| `hostPressureMode` | `detect` | 把压力分母压到**宿主后端的真实触发线**：`min(原始窗口 × thresholdRatio, 原始窗口 − 输出预留 − headroomTokens)`——即宿主 `compaction-basic` 的 `resolveCompactSpec` 公式。`detect`（默认）读同 realm 里活着的 compaction provider 实例：它的 resolved config 是普通属性（`this.config`，不是 `#` 私有字段），所以真实的 `headroomTokens`/`thresholdRatio` 和按 provider/model 精确匹配的 `modelPolicies` 覆盖都读得到；`mirror` 不做查找、直接用宿主的文档默认（65536 / 0.8，属于假设而非测量，status 面板会标出来）；`off` 恢复「窗口 − 输出预留」。查不到 provider（没有 basic，或那个服务就是我们自己）时不猜，保持原行为。**只读不写**——宿主压缩仍是兜底，插件不去改它的组合行（AGENTS rule 8）。显式 `modelContextLimit` 永远优先。实测一例：262144 窗口、请求未带输出上限时宿主线是 196608（窗口 75%），而旧分母是裸的 262144——真实占用才 30% 就开始催压，紧急线则落在宿主线之后永远轮不到。分母小于原始窗口的 10% 视为算术异常、忽略并 warn（手滑写错 headroom 会让每个会话常驻紧急档）。组合行专用，不进 settings 层 |
| `hostHeadroomTokens` | （未设） | 覆盖「读到的 / 镜像的」宿主 `headroomTokens`。宿主把它 deepFreeze 在自己的 config 里，插件既改不了它、也没有宿主全局设置可写，所以这里是「把宿主那个值告诉我们」的唯一入口 |
| `hostThresholdRatio` | （未设） | 覆盖「读到的 / 镜像的」宿主 `thresholdRatio`（区间 (0, 1]） |
| `nudgeChangeFloorPct` | 内核默认 `0.10` | **提示线**：上次提醒之后宿主投影（ContextMeter 同源）的占用长度（带符号，涨与跌都算）移动超过 `窗口 × 此比例` 才再提醒；首次提醒之前记录值为 0，所以 delta = 当前长度，必然提醒一次（运行时热调：`/acp-prune config`） |
| `nudgeMaxContextLimitPct` | engine 默认 `0.70`（内核/pi 默认 `0.75`） | 过限线：超过此值则无论增长与否都触发 nudge——刻意低于宿主 compaction-basic 的 80% 自动压缩线，保证强制 nudge 先触发；显式配置优先（`coreOverrides.nudge` 同名键优先级更高，见下）（运行时热调：`/acp-prune config`） |
| `nudgeEmergencyThresholdPct` | engine 默认 `0.85`（内核/pi 默认 `0.95`） | 紧急 nudge（绕过每轮去重，但每个 user turn 最多注入 3 次——issue #108）——从 `0.95` 下调：95% 时模型已无操作空间且会被 80% 自动压缩线遮蔽；显式配置优先（`coreOverrides.nudge` 同名键优先级更高，见下）（运行时热调：`/acp-prune config`） |
| `foldFloorPct` | `0.15` | 折叠后仍必须留在可见表面上的比例（保留行、宿主重注入副本、块摘要与新 note 都算），**并 clamp 到 8K–16K token**。低于它 ⇒ range 行标 `below floor`，`condense` 与显式 range 都拒绝（除非 `force: true`；`force` 只绕这条下限，不绕受保护行）。依据 arXiv 2611.05306 Appendix D：开权模型在浅工作集档位崩分（Qwen 3 Coder Next 53.0→3.6）；设 `0` 关闭守卫。上限 16K＝正好一个 KV 块：更大的常驻是**每个后续请求**都要付的（实测 16K 69.9 tok/s、127K 58.1），更小的下限只是每次多折一次，长会话里前者更贵；折叠频率是推导值、未实测。**整个 surface 本身小于下限时不守卫**——那时没有任何「可保留的空间」可言，守卫它只会让短会话的每一次 compress 都被拒。上限 16K 就是 `KV_BLOCK_TOKENS` 这一个常量（正好一个 KV 块），也不做成配置旋钮：旋钮会让人去调那个未实测的量（折叠频率）。模型路径守下限、自动溢出路径不守——这是**刻意的不对称**：自动折发生在宿主已经报 `CONTEXT_WINDOW_EXCEEDED` 之后，此时「剩得浅」远好过请求被硬拒，而模型路径还能选更大的段或从文件窄读，所以它宁可不折 |
| `preset` | — | （可选）一句话选择 nudge 的激进程度：`preserve` / `relaxed` / `balanced` / `efficient` / `aggressive`（详见下文「预设」）。只填充你**未显式设置**的三个 nudge 阈值，优先级 显式值 > `preset` > engine 默认；未知名称在构造期报错，与显式阈值合并后若窗口反向（`min` / `max` / `emergency` 顺序错误）同样在构造期报错。不影响其他键（`modelContextLimit` / `autoNudge` / `prompts` / `coreOverrides`） （组合行专用：`preset` 尚未接入 `/acp-prune config`，见 issue #75 后续） |
| `coreOverrides` | — | 任何其他内核 `Config` 覆盖（billion-context-pi 的 `coreOverrides` 逃生口）。合并顺序：内核默认 → 顶层 pct 配置 → `coreOverrides.nudge` 最后落地——同名键以它为准（只读：组合行专用，不经 settings 层）。**单位口径**：`compress.minCompressRange` 已按 **token** 计（本仓内核 fork #511 的改动，随 main 合入、尚未随任何 tag 发布；默认 `1250`，等价于旧的 5000 字符下限在拉丁文本上的行为）；此前显式覆盖过该键的话，请按 token 重算 |
| `coreOverrides`（口径字段） | — | 三个由引擎自动传入内核的窗口口径字段，通常无需手填：`modelContextRawLimit`（原始窗口，nudge 压力读数与档位的分母）、`outputReservationTokens`（输出预留，披露时紧急线追加绝对线 `raw − reservation`）、`hostCompactionCeilingTokens`（宿主 `compaction-basic` 实际触发线，紧急线取三线最早并保留 4096 token 余量，保证在宿主动手前提示）。同名键显式覆盖仍然生效（逃生口语义不变） |
| `countTokens` | — | （可选）注入自定义 token 计数器 `(text: string) => number`，替换内核默认的 `defaultCountTokens` 估算口径；只影响显示与决策用的估算，事件计价仍是宿主口径（规则 12）。它是函数，写不进 YAML 组合行，只能由代码构造引擎时传入（见 `src/index.ts` 与 AGENTS.md §4b） |
| `autoTools` | `true` | 在 `ctx.tools` 注册三个模型工具；`false` 时注册与「宿主重建 registry 后的补偿注册」一起关闭（`autoNudge` 仍开着的话，提示语会指向不存在的工具，建议一起关掉） |
| `autoCommand` | `true` | 在 `ctx.commands` 注册 `/acp-prune` 命令；`false` 同样覆盖补偿注册 |
| `autoNudge` | `true` | 当内核建议时向 `agent/pre-step` 注入 nudge（运行时热调：`/acp-prune config`） |
| `maxOverflowRetries` | `1` | 宿主确认的上下文超窗（`CONTEXT_WINDOW_EXCEEDED`）自动抢救预算：超窗时引擎挑一段**最大且合规**的范围做一次紧急压缩（摘要是引擎自己写的标记，不调模型——请求刚被拒，本就没有模型回合可写摘要；原文都留在日志里，`recall` 找得回来），然后应答宿主的 `agent/request-finish` 让该请求重试。预算按请求计数，模型有进展（落一条 assistant 消息）或 agent 回到 idle 即重置；`0` 关闭这个自动动作（错误原样抛给用户）。这是**超窗**路径的自动动作；压力侧另有一层 `emergencyFoldAfterTurns` 的「提醒无效就自己折」降级动作——除此之外压力始终只 nudge、由模型决定（组合行专用，不进 settings 层；原理与取舍见 [docs/overflow-recovery-design.md](docs/overflow-recovery-design.md)） |
| `emergencyFoldAfterTurns` | `3` | 模型连续 K 个**用户回合**停在紧急阈值之上、却没有一次成功的 `compress` 时，引擎自己折掉一段**最大且合规**的范围（同样是引擎写的标记摘要、不调模型，整个会话最多一次），而不是再灌一条提醒——nudge 的范围表是按折叠前的 surface 算的，折完再追加会把过期 seq 交给模型。走的是与超窗抢救同一套持久事务与影子计价，但**不经过** `agent/request-finish`，因此不消耗 `maxOverflowRetries` 预算；折不动（没有合规范围）时不烧掉这层保护，本会话后面出现合规范围仍可再折；`0` 关闭（组合行专用，不进 settings 层；见 [docs/overflow-recovery-design.md](docs/overflow-recovery-design.md) §8） |
| `toolResultPruneChars` | `8192` | 单条工具结果进 surface 前的字符上限：超过就把中间换成宿主的 `TRUNCATED` 标记，用 1:1 原地 `replace` 只改那一个节点，并写一条宿主口径的 `compaction/prune` 影子计价事件（规则 12）。宿主已经落盘（spill）的行跳过——字节本就不在上下文里，再截一次是纯损失；`image`/`file` 块永不进文本分支；`0` 关闭这一步（组合行专用，不进 settings 层） |
| `disableBasic` | `false` | （可选）`true` 时让位**根平面**组合行里的宿主 `compaction-basic`，让 ACP 接管根 `ctx.compaction`。范围刻意收窄：预设 realm 里的 basic 是该 realm 唯一 `compaction` 提供者、`/compact` 也等它，因此从不碰它（更宽的版本实测打挂了四个 preset，2026-11-27 实测）。默认不动宿主——宿主压缩是兜底策略；loader 或该条目不可达时只发一条 warn、插件照常跑，不会因为这项失败而挂不起来（组合行专用，不进 settings 层；见 docs/INSTALL.md 方式 C） |
| `settingsEnabled` | `true`（未配置即启用） | （可选）整体关闭运行时设置集成（组合行专用，不进 settings 层——开关不能关掉自己；关闭后组合行 `config:` 仍是唯一生效通道） |
| `textOverrides` | — | （可选）按 id 点号路径**整段替换**模型可见文案：`<group>.<key>` → 完整替换文本（`ableTextIds()` 列出全部可覆盖 id；`system.<键>` 覆盖 system prompt 的值槽，`<tool>.<arg>` 覆盖工具参数 description）。与 `prompts` 正交——`prompts` 改模板，这里改喂进模板的值；未知 id 或体量异常会落一条一次性诊断（组合行专用，不进 settings 层；见 [docs/configurable-prompts-design.md](docs/configurable-prompts-design.md) R9） |
| `toolCallStyle` | `auto` | （可选）模型**怎么够到**这三个工具：`auto` 每步从宿主装配出的 system prompt 里认出 PTC / code mode（宿主自己的常量串，TS 与 Python SDK 都命中）并就地把调用形状换成 `await tools.compress({…})`；`native` / `ptc` 钉死，用于检测失效时人工纠正。PTC 下直调不报错也不产生调用（标记落成裸文本），所以文案形状就是唯一可学习的信号（组合行专用，不进 settings 层；见 `src/ptc.ts` 与「已修复的问题」） |
| `nativeCompactLanguage` | `'off'` | （可选）宿主 `compaction-basic` 那条**兜底摘要**的语言。basic 是刻意留着的（preset realm 里它是 `compaction` 服务的唯一提供者，`/compact` 也等它），而它的指令硬性要求写英文（`COMPACTION_INSTRUCTION` 里那句 `Write concise English engineering prose.`），所以兜底折叠出来的摘要总英文。`'zh'` 在 `llm/stream` 上游把该指令正文换成中文：小节标题保持英文逐字（宿主的 prior-checkpoint 合并规则按标题对齐，宿主写的 checkpoint 也要能被不知情模型读懂），文件路径、函数名、标识符、报错原文、数值与命令同样保留英文逐字。改写发生在请求构造时，replay 的会话前缀逐字节不动（provider 热缓存照旧复用）；`'off'` 一个请求都不碰（组合行专用，不进 settings 层；见 `src/native-compact.ts`） |
| `prompts` | — | （可选）自定义提示词文案：nudge / 范围表 / system prompt / 工具描述按槽位覆盖（模板 + 命名占位符，构造期校验；见上文「自定义提示词文案」与 [docs/configurable-prompts-design.md](docs/configurable-prompts-design.md)） |

## 预设（preset）

不想逐个调三个百分比时，用一个词选择 nudge 的激进程度——从「尽量保留上下文」到「尽早频繁压缩」共五档：

| `preset` | change floor | max | emergency | 定位 |
|---|---|---|---|---|
| `preserve` | 0.20 | 0.78 | 0.93 | 尽量保留上下文，接近上限才提醒压缩 |
| `relaxed` | 0.15 | 0.75 | 0.90 | 轻度压缩，比 preserve 稍早提醒 |
| `balanced` | 0.10 | 0.70 | 0.85 | 默认平衡——与插件开箱阈值一致（选它等于不改） |
| `efficient` | 0.08 | 0.60 | 0.78 | 更勤快地修剪，偏向低 token 占用而非保留完整历史 |
| `aggressive` | 0.05 | 0.50 | 0.70 | 精简上下文，更早更频繁地压缩 |

- **只填未设的阈值**：`preset` 仅填充你没有显式设置的 `nudge*ContextLimitPct`；同时写了 `preset` 和某个阈值时，该阈值以你的显式值为准（优先级 显式 > preset > 默认）。
- **preset 同样落到运行时设置层**：组合 preset 填出的三个阈值注册为 settings 层的 `base` 层——`/acp-prune config list` 把它们归因为 `source: base`，`/acp-prune config reset <key>` 退回的是 **preset 值**而非引擎默认（运行时 reset 恢复的是组合的选择）；未配 preset 时行为完全不变。
- **不碰其他旋钮**：`modelContextLimit`、`autoNudge`、`prompts`、`coreOverrides` 完全不受影响；`coreOverrides.nudge` 仍最后落地、同名键最高优先。
- **查看当前档位**：`/acp-prune status` 会打印生效的 `preset` 及其**真实生效的**三个阈值——这一行镜像 `kernelConfigFor` 的合并顺序，所以你在其上做的显式覆盖、以及 `coreOverrides.nudge` 里的同名键都会如实显示。
- **拼错即报错**：未知名称在引擎构造期直接抛错并列出合法值（与自定义提示词模板同一约定），不会静默回退默认。注意 bundle 行本身不带 `config`，`preset` 只能由你自己的同 id `compaction-acp` 行提供；该行构造失败即挂载失败，profile 会在你修好配置前一直起不来（fail-fast 的既定行为）。
- **运行时热切换**：预设目前走组合配置（安装 / `cordis.patch.yml`）；待 #75 的 settings.yaml 热加载落地后，可在 `/acp-prune config` 里改。本 PR 先让它在组合层可用。
- **非法阈值直接报错**：`nudgeChangeFloorPct` 必须是 (0, 1] 的比例；与显式阈值合并后若 `max > emergency`（例如 `preset: 'preserve'` 配 `nudgeMaxContextLimitPct: 0.95`）引擎在构造期抛错并列出实际值。内核对反向配置只打警告、不会拒绝，所以这道校验由引擎在 `resolveAcpConfig` 里补上。`change floor` 与这两个阈值之间没有顺序约束——它度量的是移动量，不是占用率。
- **与宿主 80% 线赛跑的是 `max`**：反复触发的过限提醒（`OVER-LIMIT`）由 `max` 决定；`preserve` / `relaxed` 的 emergency（0.93 / 0.90）高于宿主 compaction-basic 的 80% 线，只是超过它之后的标签升级，宿主先压缩时不会到达。
- **两条占用率线**：`max` 是过限线（`usage ≥ max` ⇒ 不看 delta 也提醒，标签 `OVER-LIMIT`），`emergency` 是紧急线（`usage ≥ emergency` ⇒ 进入线以内**每步都提醒**、标签 `EMERGENCY`，不受 delta 与 `min` 影响）；五档之间的主要差异来自这两条线，`change floor` 只决定两次提醒之间需要移动多少。占用率百分比不是需求信号这一点没变——它只出现在这两条线上。T2/T3 的**块数触发阈值**默认 1000/2000 个块（`tiers.tier2Trigger` / `tier3Trigger`，引擎不覆写 `tiers`），块数路径实践上不会命中。
- **暂未纳入的旋钮**：原始需求里的 `protectedLastMessages`（≈ 内核 `preserveRecentMessages`）目前不是本项目的一等旋钮。`growthRatio` 已从内核删除——它被 `growthFloor`/`growthCap` 双向 clamp 成一个常数（实测四种窗口恒为 50000），而窗口相对性已由 `nudgeChangeFloorPct` 直接表达。

## 已修复的问题

> 下面各条都是本项目自己撞出来的真实故障（除另有说明外都已修好；标题里的版本号是那次修复随包发布时的 tag——没有 tag 号、或日期晚于 2026-11-15 的条目只在 main 上，尚未随任何 tag 发布。2026-11-28 第 17/18 轮之后依次是：第 29 轮从真实会话日志里量出来的宿主参数闸失配，以及第 32 轮 README 已经承诺、代码却从未接线的 `foldFloorPct`。）

### 长会话撞上内核引用上限：`ref capacity exhausted: cannot allocate beyond m99999`（已修复）

超长会话（约数万条消息级事件）跑完后，整轮可能直接失败，界面显示：

```text
本轮运行失败
ref capacity exhausted: cannot allocate beyond m99999
```

这是压缩内核（本仓自有源码 `src/kernel/`，源自上游 acp-kernel）的 5 位引用编号空间（`m00001`–`m99999`）被**累计**见过的消息数耗尽——引用编号在会话内只增不复用（#176 的槽复用因会让摘要里的旧 tag 静默指向另一条消息而被 #191 回退，#191 确立该不变量），与当前上下文大小无关。当时确认内核 0.0.29、本仓当时 pin 的 0.0.63、以及当时的 npm 最新版 0.0.98 全部同样命中（`refs.ts` 的 `MAX_INDEX = 99999`）。**已在 acp-kernel 0.0.101 修复**：两版 `dist/index.js` 的常量实测为 `99999` → `9999999`。本仓当时把依赖 pin 升到该版本（v0.2.27），**升级到 v0.2.27 及以上即不再撞限，旧会话无需重建**；此后内核整体搬进 `src/kernel/`（commit `4c5fdaa`）并删除了依赖，所以现在任何构建都自带 7 位引用空间——既没有 pin 可升，也没有升级动作要做。

### 续跑会话头几步全部 `unknown tool`：注册层随宿主注册表重建而丢失（v0.2.29 修复）

被中断的 agent 循环重新继续时，头几个 step 的工具面里没有 `compress` / `recall` / `acp_status`，模型每次调用都得到 `unknown tool`；等到插件实例被重新挂载才自愈（实测：缺工具窗口 = 前 2 个 step）。原因：`tools.register()` 是宿主 `layers.effect(ctx, …)` 的**层效果**，贡献挂在**接收注册的注册表实例**上；宿主重建 agent realm 时注册表被换成空实例，而插件实例仍在（激活期的 `done` 守卫禁止第二次尝试）。现在 `agent/pre-step` 每次都会核对本次 step 的工具面（`tools.get(name, agent)` 与全局视图**都**为空才算丢失），当场重新注册并在同一步生效；作用域级的 `tools.restrict()` 屏蔽不误判为丢失，因此不会每步重复插入。实现 `src/registration.ts`，回归 `tests/registration-heal.test.ts`。

### `compress` 传反了边界不再报错（v0.2.29）

`startSeq > endSeq` 是模型的笔误而不是非法区间：同一段内容换过来就是它想压的区间。实测一个会话窗口内出现 8 次 `reversed range` 拒绝，每次都白烧一轮重试。现在工具与 `/acp-prune compress` 都会自动交换边界并在结果里明示（`seqs X..Y were reversed — swapped to Y..X`），`resolveSurfaceRange` 的 `start ≤ end` 不变量保持不变。回归 `tests/tools.test.ts`。

### PTC（code mode）下 `compress` 输出成裸文本、什么都没发生（v0.2.30 修复）

宿主挂载 PTC 执行器时，工具面收成**一条总线**：`run_code` 是唯一可直接调用的工具，其余工具只能在 `run_code` 程序里经 SDK 访问（`await tools.compress({ … })`）。本插件的提示文案按直调形状写，模型照抄成直调 `compress`；引擎把不认识的函数名当**普通文本**落下——没有 `tool/call` 事件、没有错误结果、没有任何可学习的信号（实测：泄漏的调用标记留在一个孤立 `text` 块里，模型自己得出「压缩坏了」并放弃尝试；同会话其他 75 次 PTC 派发全部成功，说明总线没问题，坏的只是这条路径）。现在：从宿主自己的常量串识别模式（`is the only tool you can call directly`、`## Writing code for run_code`，TS/Python SDK 都命中），把**模型可见的调用形状就地改写**成 SDK 形式（不是追加段落——每字节每次请求都计费），`agent/pre-step` 判定并在翻转时**先释放再重注册**工具与系统提示段（`register()` / `section()` 返回各自的 disposer，避免每次翻转叠一层），检测到泄漏调用时在下一次 nudge 上带一行纠正（每会话 ≤3 次）。原生模式文案逐字节不变。可用 `toolCallStyle: auto|native|ptc` 钉住。实现 `src/ptc.ts`，回归 `tests/prompts-ptc.test.ts`。

### code-mode 折叠调用折完还赖在上下文里（已修复）

PTC / code mode 下每次 `compress` 都跑在一段 `run_code` 程序里，日志上唯一持久的调用行就是那一条 `run_code`：里面装着模型的整个程序、它的参数和回显的结果。此前的隐藏规则只认「这行是不是 compress」，于是每次折叠之后这整段字节原封不动地留在表面，折掉的量被它抵消掉一大块。实测本机 75 个会话：154 个调用 `tools.compress` 的 `run_code` 块里 **114 个（74%）除了 compress 什么都不调**，这些块合计 323,524 字符本该随折叠一起消失。现在按两态判定（`isCompressExclusiveRunCode`，src/region.ts）：程序里只有 `tools.compress` / `acp.compress` → 该调用行连同其结果一起隐藏，模型仍然看得见折叠结果文本；还调了别的工具、或程序根本读不出来（非法 JSON、没有 `code`、只有注释里的假调用）→ 整行原样保留。第三条路（把参数改写成占位符再留行）经同一份普查判定为不值：只多省约 20K 字符，却要引入 AST 解析与不重叠偏移校验。另一处连带修复：宿主估算器按 `arguments.length` 给 `tool-call` 计价，而宿主把执行器收到的参数以**已解析对象**落盘，读出 `undefined` 后整条消息价变成 `NaN`，`dsh-session` 随即以 `non-JSON-serializable` 拒绝紧随的 `compaction/prune` 事件——折叠在自己的事务里死掉，那一对永远留在表面上。现在计价前先把该字段规整成估算器认识的 wire 形状（provider 收到的同一段 JSON 文本），仍是宿主自己的数字，绝不改用 `defaultCountTokens`（规则 12）；仍拿不到有限数就按 0 计，meter 里同样被 `NaN` 污染的节点视为「没答上来」并落到宿主估算器。回归 `tests/ptc-pair-hiding.test.ts`（PTC-HIDE-5..8）与 `tests/shadow-price.test.ts`。

### `ready` 报的是跨屏障 pending 总和，不是能折的量（已修复）

实测某会话：`ready: T1 816957` 打在只有 98K 的可见面上。内核那个数字把**每个**可压碎片的 pending 加起来，而屏障（各 scope 的最新注入副本、最新 skill 目录、checkpoint 载体、活动用户回合）把区域切成一段段过不了选举下限的碎片，最宽的那条又会把工作集榨到下限以下——模型照着它折，必然被拒，于是把插件当成「有空间却不压」。`acp_status` 现在另印一行 `Actionable fold volume`：按**同一套守卫、同一个计价函数**走一遍当前表面，给出一次合规 `condense` 真正能拿走的量（≥ 选举下限、扣掉宿主重注入后仍净正、折完仍留在工作集下限之上），并说明 N 段候选里有几段过闸。这条计算严格只读——不走 `buildCompressibleSeqRanges`，因为它的孤儿清理会写持久 prune 事件。实现 `actionableFoldVolume()`（src/region.ts），回归 `tests/actionable-volume.test.ts`（AV-1..AV-4）。

### 折叠价只算了重算侧，没算宿主会放回来的注入副本（已修复）

`surfaceOp: replace` 之后宿主会把**每个身份**的最新注入副本重新发一遍（一条 instruction baseline、一份 skill catalog），而重发的那份落在改写点**之后**：既要在折价里付一次，又不算进节省。实测一次批量折报 `re-prefill ~49,341t / folded ~71,244t`，其中 65,577t 是注入行，折完下一条请求实际计 116,731t 未命中缓存。现在 `foldSpanPricing()`（src/region.ts）是唯一折叠价：`foldCost = suffix[end+1] + reinject`、`netSaving = folded − reinject`，nudge 区间行、四种 condense 几何、批量计划与两条结果行都读同一个函数，回本周期除以净节省而不是折叠量。重注入按身份记，只有被折掉的**当前**副本才计费——折掉一条已被取代的旧注入副本不花钱（`tests/reinject-allowance.test.ts` RA-5..RA-7）。

### durable shrink 之后 nudge 被「倒欠」卡住；第二个后端的折叠被当成还能折（已修复）

pacing 只有一个记录值：`state.nudge.lastNudgeShownTokens`——上次注入 nudge 时 provider 返回的 prompt 长度。每次 provider 返回都算 `delta = 当前长度 − 记录值`，`|delta| ≥ 提示线`（提示线 = `窗口 × nudgeChangeFloorPct`，默认 10%，可配）就再提醒一次，提醒后把记录值更新为当前长度。**涨与跌都算**：一次折叠让计费值掉 55K，读到的就是 `-55K since last nudge`，而旧的单向 growth 门在刚折完的那一刻必然沉默（实机 host 0.2.3，上限 196608：每步都报 `+0K since last nudge`，可那一刻恰恰是需要判断「还要不要继续折」的时刻）。唯一的边界情况是**还没提醒过**：记录值为 0 ⇒ delta = 当前长度 ⇒ 必然提醒一次，不需要任何 first-sight 门。紧急线 `nudgeEmergencyThresholdPct` 是唯一的例外：进入这条线以内**每步都提醒**，不再看 delta——近顶时沉默才是故障。删掉的东西：`resolveAdaptiveGrowth`（`growthRatio`/`growthFloor`/`growthCap` 三个键互相 clamp 成一个常数 50000，任何窗口都得 22500）、`minGrowthFloor`/`minGrowthRatio`/`minGrowthFloorWindowRatio` 三层 anti-thrash 钳、`minPressureBenefitTokens` 收益下限（它在碎片化的 surface 上把「最大的单段」当作收益，于是 217 个折叠屏障切出的碎片让内核在 84% 占用时主动闭嘴）、`firstSightMassReady`、per-tier cadence（`lastShownByTier`）、`reanchorNudgeState`。`minContextLimitPct` 这个键已不存在：占用率百分比从来不是需求信号，它只是被拿来当门的地板用。喂给内核的消息列表（`engineLogMessages`）仍排除被 `native` 账本遮蔽的行——外来块没有内核引用、不进 `state.blocks`，把它们的隐藏字节算成可折量是假的（`ready: T1 816957`）；自己的遮蔽原文仍保留，T2/T3 蒸馏锚得住，`recall` 仍搜全量日志。提示槽是 `nudge.change`（`{change}`），**无别名**，写错的 id 会如实报 unknown。回归 `tests/nudge.test.ts`（F1–F5）与 `tests/native-backend.test.ts`（NB-7..NB-9）。

**压力数字：主数用宿主 ContextMeter 的投影，provider 账单并排打印。** `resolveTokenCount` 的第一优先级是宿主 `sessionProjections.contextPressure.projectedTokens`（= 最近一笔 provider 账单 + 账单后 surface 移动，即 DSH UI ContextMeter 显示的同一个数），所以 nudge 的百分比与界面一致（实测事故：nudge 44% 对 UI 53%，session 729318dc，2026-12-22）。第二优先级才是最新一笔 `assistant/message` 的 usage（input + cacheRead + cacheWrite），并原样打印在 nudge 的 `Last provider bill:` 行，供对账。v0.3.8 曾用「账单落后投影超过 1% 窗口就延后一步」来掩盖这个差，但延后标志会跨过未触发的步骤并泄漏，导致后面直接印旧数；主数既然与 UI 同源，deferral 整个删除。历史上的两次失败都是我们自己做的混合算术：账单 + 本地表面移动把一次折叠算成「压缩反而 +xxxK」（session e5e60ad5，2026-11-30），折叠后换算口径让总数小于自己的分项和（`Context: 92,656t` 对分项和 112.8K）。现在不用自己的算式，只用宿主给的投影，并把账单原样打印在旁边。回归 `tests/nudge.test.ts`（M4b/M4c）与 `tests/usage-pair.test.ts`。

**折叠后到下一笔账单之间跳过紧急注入。** 折叠后宿主投影会随 surface 收缩下降，但最新 provider 账单仍是折叠前的大数；`foldAwaitingBill` / `billPredatesLatestRewrite` 在账单追平前跳过本步紧急注入，避免催模型重复执行刚做完的折叠（compress 对已折区间会拒绝）。下一笔真账单到达后紧急线如实恢复。回归 `tests/nudge.test.ts`（F4-freeze）。

### 模型读到的数字混用两种口径（已修复）

区间行用 `defaultCountTokens` 估、`live`/`peak`/`window` 是 provider 计费数，同一段句子里是两个不同的「token」；拒绝文案又印本地 floor，跟旁边换算过的行对不上。现在所有**模型面**数字都过同一个 `billedRatioOf`，并带口径标签：没有配对样本时标 `local-est`（绝不擅自打个折扣），配对成功后标 `provider-est (×N)`。闸与几何一律留在本地口径，只有印出来的数字换算——所以印出来的 live 与印出来的 floor 满足和闸内同一条不等式。溢出投影保留自己的 inflation，不再乘打印侧的 ratio（实测教训：把固定开销再乘一次，会拒掉唯一能救请求的那次折叠）。回归 `tests/caliber.test.ts`（CL-1..CL-5）。

### 折叠下限只数真对话行，摘要堆满的表面被读成空的（2026-11-29 已反转）

下限现在比较的是**整条可见表面**（`liveAfter = total − folded + reinject + note`）。它曾经只数 `classifySurfaceEvent` 判为 `real` 的行，注入副本、skill 目录与块摘要两侧都不算。初衷站得住（一份 20–65K 目录不该填满保护真对话的下限，arXiv 2611.05306 Appendix D），但它造成的失效更糟：长会话里真对话早已被前面的折叠收走，幸存的 `real` 行远低于下限，而 prompt 里塞满了再也折不掉的摘要——于是每条普通区间都标 `below floor`，`Actionable fold volume` 印 `0t`，唯一还开着的形状是跨屏障蒸馏：最老的改写点，实测回收 13,416t 换来 127,253t 冷重算（2026-11-29）。折叠只移走模型再也读不到的东西；凡是还留在表面上的都占着每个后续请求，所以诚实的分母就是「还留下多少可见内容」。`workingSetTokens` / `workingSetSuffixTokens` 保留为**诊断**（还剩多少是真对话），不再参与判定。拒绝文案改写成「还剩 ~N tokens 留在表面上（保留行、重注入副本与 note 都算）」。回归 `tests/actionable-volume.test.ts`（AV-5）、`tests/fold-floor.test.ts`、`tests/condense-election.test.ts`。

### 宿主压缩被当成要被取代的对象，而不是默认兜底（已修复）

bundle 补丁以前带一行 `compaction-basic disabled: true`，读起来像「插件取代宿主压缩」。它既不是策略，也从来没决定过归属：同一 realm 只能有一个后端 provide `ctx.compaction`（第二个 `provide()` 直接抛错并 dispose 该 fiber），而根平面的让位也可以是引擎的运行期动作（`disableBasic`，默认 OFF），`dsh-web-app` 自己的 bundle 也早已在根平面 disable。真正的兜底一直住在预设 realm 里——`isolate: { compaction: true }` 的 realm 只有 basic 一个 provider，所以各模式 agent 的自动压力压缩与 `/compact` 都是宿主的（实机：一次 native fold 从 surface 拿掉 111,730t）。现在把这条分工写成契约：宿主压缩是**默认兜底**，ACP 是更早也更便宜的一条（nudge + 模型自己写摘要 = 零额外 LLM 调用，阈值刻意压在宿主 `thresholdRatio 0.8` 线之前），插件路径不可用时（`agent/request-finish` 回 `next()`：无可折区、预算用尽、或折完仍放不下）waterfall 落到 basic。补丁里那行已删除，`tests/bundle-patch.test.ts` 改为钉「补丁不得禁用任何组合行，且必须声明 DEFAULT FALLBACK + 运行期让位仍存在」。

**压缩救不回，重启也救不回**：本插件每轮把**整条日志**（含已被摘要遮蔽的部分）交给内核（T2/T3 蒸馏需要完整日志而不只是可见面——见 src/messages.ts 里 `allLogMessages` 的注释），而内核流水线的第一个节点就是 `assign-refs`，先给日志里的所有消息编号、然后才谈任何压缩决策。所以：

- **压缩救不回**：报错在任何压缩决策之前抛出，`compress` 工具自己也走同一条路径；
- **重启 dsh 也救不回**：内核状态是纯内存态、不落盘，重启后第一轮就要为整条日志从头重新编号——日志已超过约 10 万条消息级事件时当场再次撞限。

也就是说，在 0.0.101 之前的内核上，对本插件而言**「日志超过约 10 万条消息级事件 = 该会话在 ACP 下永久不可用」是硬墙**。正解是内核把引用位宽从 5 位放宽到 7 位：已在 [acp-kernel#483](https://github.com/ranxianglei/acp-kernel/issues/483) 提请并在 **0.0.101** 发布（追踪见 [docs/upstream-tracker.md](docs/upstream-tracker.md)，issue [#187](https://github.com/Tyan66666/billion-context-dsh/issues/187) 已 resolved）。

**处置**：

1. **升到当前版本即可**（内核已在 commit `4c5fdaa` 搬进本仓，7 位引用空间随每次构建一起走，已经没有「可升的 pin」这回事）——撞限不再发生，**旧会话继续可用**，不必新建会话。
2. 只有仍停在 v0.2.27 之前的构建上时才需要绕开：**换回规则式压缩**——profile 里禁用 `compaction-acp`、启用宿主自带的 `compaction-basic`，绕开这条代码路径（会话本身仍可继续）；或 **换新会话**——把需要的上下文手动带过去，新会话的引用从零开始计数，等它自己的日志接近约 10 万条时才会再撞这堵墙。

### 模型发出的 `compress` 调用被宿主的参数闸挡在执行之外，插件的容错代码永远跑不到（已修复）

宿主在真正调用工具**之前**会按参数表校验模型发出的调用（`@deepseek-ai/dsh-tools` 的 `validateArgs`），形状不合格就当场返回 `invalid arguments: …`，插件的处理函数连看都看不到。实测 75 个真实会话里的 742 次 `compress` 调用有 22 次死在这道闸上（2.96%），其中 8 次报的是 `"condense" must be an object`：上游把工具调用的标记解析成了一段混着 `<parameter=summary>` 的文本，`condense` 拿到的值就是那段文本而不是对象。插件早就写了把这些畸形形状读回来的逻辑（`coerceCompressShape`），但它在这条路径上永远不会执行——写了等于没写，每次都要模型重写一遍约 900 token 的交接笔记。现在把「能容忍的形状」如实写进参数表：`content` 可以是数组、单个区间对象或它的 JSON 文本，`condense` 可以是对象也可以是纯文本笔记（漏出的 `<parameter=…>` 标记在这里被读回来）；真正的非法形状仍由处理函数点名具体字段（`validateContentItems` / `validateCondenseShape`，文案保持 `missing required property "content[0].summary"` 这种带字段名的形式）。放宽的只是「什么形状能被放行到处理函数」，不是「什么内容会被拒绝」。回归 `tests/compress-shape-gate.test.ts`——它用宿主真实的编译器和校验器跑，不是 mock。

### README 承诺的 `foldFloorPct` 组合键从未进过引擎：工作集下限永远按默认值算（已修复）

`src/config.ts` 的 `foldPricingFor` 一直在读 `input.foldFloorPct`，README 的配置表也把这个键连同默认值 `0.15` 与「设 `0` 关闭守卫」一起写了很久——但引擎构造工具环境时从未把组合行里的这个值放进去，所以任何 `config: { foldFloorPct: … }` 都被静默忽略，下限恒定。这类「文档有、代码没有」的键不会让任何测试变红，也不会报错，只会让操作者以为自己调过。现在 `AcpConfig` 正式声明该键（并注明它是**计价输入**、刻意不进可热改的 settings 层：它会出现在已经展示给模型的数字里，中途改值会让工具跟自己之前的报价打架），`resolveAcpConfig` 要求它是 0–1 之间的有限数——字符串或 `NaN` 会让所有下限比较变成 `NaN`，守卫从此永不拒绝，因此必须在构造期报错而不是悄悄夹取；值随后原样进入工具环境。回归 `tests/config-fold-floor.test.ts`（用真实 cordis root 挂载引擎，读 `engine.env` 再喂 `foldPricingFor`：`0.3` 夹到 16384、`0` 关掉守卫、不写则用默认）。同时新增 `tests/docs-config-table.test.ts`：两份 README 配置表的键集必须等于 `AcpConfig` 的键集加内核 `*Config` 的键集，且中英一致——正是这条检查抓出了上面这个键。

## 开发

```bash
npm install
npm run typecheck   # 严格 TS
npm test            # node --import tsx --test tests/*.test.ts tests/kernel-upstream/*.test.ts
npm run build       # tsup 打包（`src/kernel/` + 适配层一起）+ .d.ts
npm run test:e2e   # 端到端宿主回归：真实 agent 循环 + 脚本化假 LLM（见下文）
```

端到端回归（`scripts/e2e/`）在进程内组装真实 DSH 宿主（cordis + agent-loop + DeepSeek 适配器），指向脚本化假 LLM 服务，挂载本引擎作为压缩后端，然后断言持久化事件日志：compaction 起止配对、durable replace 节点、严格 tool-call/result 配对、nudge 注入节奏；以及假 LLM **实际收到的请求体**（wire 级 prompt-cache 字节稳定性：envelope、`tools` 数组、leading message，无 compaction 场景全程 append-only）。自 issue #183 起，每个场景都在**真实 JSONL 持久化 writer**（`JsonlSessionPersistence`，会话落盘到每次运行全新的临时根目录）上跑：runner 用全新只读句柄解码每个场景的落盘文件——lossless round-trip、replay 后 surface 与 live 一致、零退役 source 形状——只在 durable 编码阶段暴露的准入级缺陷无法再全绿穿过套件（#163/#181 类盲区）。背景与取舍见 [docs/e2e-harness-design.md](docs/e2e-harness-design.md)（issue #120/#183）。

另有一层单元级 durable 行准入网（`tests/durable-admission.test.ts`，issue #183）：把引擎写出的每种持久化行形状过一遍真实发布版 JSONL 存储的完整往返（append→读回→逐行比对 + 负向对照），钉住「我们写的每一行都能被声明 peer 区间内的 writer 编码并读回」。

`dist/index.js` 自包含，仅外链 `@deepseek-ai/*` 接缝包（由宿主部署提供）。

## 架构

（节选——完整模块图见 [AGENTS.md](AGENTS.md) §2，那里是权威）

```
src/
├── index.ts        # AcpCompactionEngine（CompactionEngine 后端）+ 接线
├── messages.ts     # M1: 会话事件 ↔ 内核 CoreMessage 投影
├── state.ts        # M2: 每会话内核状态
├── region.ts       # M5: 持久化区域事务 + 日志重建块账本
├── block-ledger.ts # M5 支持：tier/lineage 字段编码进 compaction/summary 的 rawOutput（绝不作顶层成员，issue #141）
├── tools.ts        # M3: compress / recall / acp_status
├── nudge.ts        # M4: 内核压力决策 → 注入的建议式 nudge
├── system-prompt.ts# M4: 一次性 ACP 指引段（让 nudge 保持简短）
├── config.ts       # 内核配置组装（阈值 + coreOverrides）
├── window.ts       # 自动上下文窗口探测（宿主投影优先，LLM 运行时探测回退，兜底 128000）+ 输出预留探测（defaultMaxTokens，windowFor 内扣除）
└── commands.ts     # M4: /acp-prune 斜杠命令
```

## License

MIT
