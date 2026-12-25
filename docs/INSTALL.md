# 安装与验证指南

把 billion-context-dsh 装进真实 DSH 部署并验证它工作。以下步骤在本机 profile（`~/.dsh/profiles/web`）上实测过解析机制（组合行包名从 profile 目录向上解析 node_modules）。

## 1. 安装包

### 方式 A：开发迭代（symlink，改代码即生效）

```bash
REPO=/path/to/billion-context-dsh   # 你的 checkout 路径
mkdir -p ~/.dsh/profiles/web/node_modules
ln -s "$REPO" ~/.dsh/profiles/web/node_modules/billion-context-dsh
```

依赖说明：`dist/index.js` 打包了本仓自有的压缩内核 `src/kernel/`（规则 5：`package.json` 里没有任何内核依赖，重新加回去会在构建时遮蔽这份源码），运行时把七个 seam 包 `@deepseek-ai/dsh-compaction`、`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-settings`、`@deepseek-ai/dsh-token-meter`、`@deepseek-ai/dsh-compaction-tool-result-pruner` 作为**外部依赖**（由 `devDependencies` 提供并同时声明为 `peerDependencies`，`billion-context-dsh/node_modules` 已在解析链上）。peer 一共 20 个（以 `package.json` 为准，别照抄这里的数字）：除上面七个与 `@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 外，还有 `dsh-brand`、`dsh-timeout`、`dsh-tools` 的协议线（`dsh-typert-protocol`）、`dsh-util-crypto`/`dsh-util-values`，以及持久化与格式 codec 线（`dsh-session-persistence`、`-jsonl`、`dsh-session-format`、`-catalog`、`-v1-to-v2`、`-v2-to-v3`）。所有 `@deepseek-ai/dsh*` seam 包共享同一个 **peer 范围** `>=0.4.0-0 <0.5.0-0`——**只支持 0.4.0 线**（当前开发基线 = devDeps 钉住的 DSH `0.4.0-alpha.1`）；`engines.dsh` 同时声明同一区间 `>=0.4.0-0 <0.5.0-0`（宿主门禁见到 `engines.dsh` 时只看它、忽略 DSH peer 范围）；`@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 走自己的稳定版本线，各自单独声明区间。没有 `engines.dsh` 的清单才由宿主门禁把**每一个** `@deepseek-ai/dsh*` peer 与正在运行的宿主版本逐一核对，所以任何一个 peer 的下界高于区间都会让整条安装在较旧的宿主线上被拒（此前 pruner 包的 `>=0.2.3-alpha.2` 就是这样，已并入统一区间）。**0.3.0 及更早的宿主线不再受支持**：0.4.0 把 `agent/request-error` 换成 `agent/request-finish`（每个结束的请求都经过它，失败信息在 `reason.failure`、`reason.kind` 为 `error`/`aborted`，`RequestErrorAction` 类型删除），溢出恢复监听已按新事件重写；加上 0.3.0 的会话 API 重构（`Session.append` 的签名从 `append(type, data, opts?)` 改成 `append([type, data, opts?][])`，运行时仍兼容旧形态但类型只认新签名；`Session.create` 静态工厂删除；`Session` 的值从 `@deepseek-ai/dsh-session` 搬到 `@deepseek-ai/dsh-session-store`），插件源码已按新签名书写，无法同时在旧宿主上运行——请先升级到 0.4.0 线再安装。显式区间（而非 caret）是有意为之：下界 `0.4.0-0` 在 node-semver 里排序在任何 `0.4.0-x` 预发布之前，所以 0.4.0 的 alpha / rc / 正式版全在带内、0.3.x 全在带外，`-0` 后缀也让普通 semver 与宿主门禁的 `{ includePrerelease: true }` 口径一致；上界 `0.5.0-0` 挡住未经验证的下一版本线（house rule；区间随宿主基线逐线验证后移动）。带内的 replace 协议自 `0.1.5` 线起就是严格的 `{ op, startSeq, endSeq }`（只接受这三个字段，上游 issue #136），本引擎只输出这一形态。把这些一并声明为 peer（而非只声明 `dsh-compaction`），是为了让安装在 pnpm 的集成/封存布局下仍能把它们解析到**宿主自己的副本**，而不是某个与宿主不一致的陈旧嵌套副本。

`@deepseek-ai/cordis` 的范围写作 `>=4.0.6-alpha.1 <5.0.0-0`（而不是 `^4.0.1`）：宿主预发布线（如 `4.0.6-alpha.1`）在**普通 semver** 下只被「同 `[major,minor,patch]` 元组且带预发布后缀」的比较符接受，`^4.0.1` / `>=4.0.1` 一律判 false ⇒ pnpm 的静态 peer 检查每次安装都会打 `✕ missing peer @deepseek-ai/cordis`。宿主自己的安装门禁是宽松的（它对运行时版本调用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`），所以安装从来不受影响——这条范围改的是那条误导性警告，两种求值模式下都成立（钉在 `tests/peer-range.test.ts`）。

### 方式 B：打包安装（发布前验证）

```bash
cd /path/to/billion-context-dsh     # 你的 checkout 路径
npm pack                        # 产出的文件名 = package.json 里的版本号（现 0.3.0）
mkdir -p ~/.dsh/profiles/web/node_modules
npm install --prefix ~/.dsh/profiles/web ./billion-context-dsh-*.tgz
```

### 方式 C：bundle 安装（v0.2.0+，`dsh plugin` / 商店一键装）——装完即全局生效

包已声明 `dsh.bundle` manifest（`package.json` 的 `dsh.bundle.patch` → 仓库根的
[../cordis.patch.yml](../cordis.patch.yml)）。DSH 的插件机制（`dsh plugin` 命令与
插件商店走同一条路径）安装后会把该补丁**自动挂进 profile 的层栈**，补丁只有一行：

```yaml
- insert:                # 把 ACP 引擎挂到 host 平面 = 该 profile 全局生效
    - id: compaction-acp
      name: 'billion-context-dsh'
```

补丁**不再禁用宿主的 `compaction-basic`**（宿主压缩是默认兜底策略）。
同一 realm 只能有一个后端 provide `ctx.compaction`（第二个 provide 抛错并 dispose 该
fiber），所以根平面的归属可由插件在运行期让位（`disableBasic` **默认 `false`**，开启后只碰根平面
组合行）；预设 realm 内的 basic 一律不碰，它继续作为该 realm 的兜底。想连根平面也不
干预时无需任何设置；要接管根 `ctx.compaction` 才设 `disableBasic: true`（现代 web line 不需要，宿主 bundle 自己已让位）。

```bash
dsh plugin --profile web add billion-context-dsh
```

装完重启 `dsh`（bundle 层在启动时组合）即生效：三个模型工具、`/acp-prune` 命令、nudge、
窗口自动探测默认全开，**无需手写任何组合行**。需要自定义 `config`（`modelContextLimit`
/ `prompts` / nudge 阈值）时，在 profile 的 `cordis.patch.yml` 里写一个**同 id**
（`compaction-acp`）的行并附 `config:` 即可覆盖 bundle 默认行（见 §2 的例子）。
六个标量键（`modelContextLimit` / `autoModelContextLimit` / nudge 三阈值 / `autoNudge`）
还可以**运行时热调**：编辑 `~/.dsh/settings.yaml` 的 `compaction-acp` 段或用 `/acp-prune config`
子命令，改动立即生效、无需重启（`settingsEnabled: false` 可整体关闭该集成——见 README
「运行时设置」）。

### 方式 D：git 源安装（`github:` 规格，商店条目展示的形态）

预构建产物 `dist/` 已提交到仓库（与 npm 发布产物一致），所以从 git 源安装是纯文件
安装——pnpm 11 默认拦截依赖构建脚本（`allowBuilds`），但本包 git 安装**零构建脚本**，
不受影响：

```bash
dsh plugin --profile web add github:russetbits/billion-context-dsh#v0.3.8
```

建议带 `#<tag>`，拿到与对应 npm 版本完全一致的产物；不带 ref 则装默认分支的最新构建。
只有 clone 仓库自行从源码构建才需要放行构建。为什么必须入库预构建产物、为什么不能加
`prepare` 脚本，见 [git-source-install-design.md](git-source-install-design.md)（issue #92）。

## 2. 组合行

手动挂载的两种范围，按你想要生效的范围选。**方式 C（bundle/商店安装）用户已默认
全局生效，本节是「纯 npm 安装路径」与「自定义 config」的完整参考**——自定义时只需
同 id 行 + `config:`，bundle 已带的行可省略。

### 2a. 全局生效（host 平面，所有模式）——推荐

编辑 `~/.dsh/profiles/web/cordis.patch.yml`（你的 profile 的补丁文件），追加：

```yaml
# ACP 作为全局压缩后端：三个模型工具 + `/acp-prune` 命令 + nudge + ACP 提示词段，
# 对每个模式（standard / code / minimal / cordis / 自定义预设）都生效。
# 不需要在这里禁用 host 的 compaction-basic：同一 realm 只能有一个后端 provide
# `ctx.compaction`，而根平面的让位由引擎在运行期完成（`disableBasic` 默认 false，
# 只碰根平面行）；宿主 basic 继续作为兜底（dsh 0.1.0-rc.6+ 的 web-app bundle 本来
# 也自带根平面 disable）。需要让位才显式开启。
- insert:
    - id: compaction-acp
      name: 'billion-context-dsh'
      config:
        # 模型的真实上下文窗口！省略（推荐）时会自动从模型 API 探测
        # （agent.ctx.llm.resolveModelInfo），并自动扣除每请求输出预留
        # （defaultMaxTokens）——实际分母是「窗口 − 输出预留」；探测失败
        # 回退默认 128000。显式配置则优先、不探测也不扣减：分母完全由
        # 你定义。分母配小（如百万窗口模型配 128K）会让使用率虚高 8 倍、
        # nudge 过频。growth 触发阈值（50000）不随此值变化。
        modelContextLimit: 128000
        # （可选）一句话选择 nudge 的激进程度：preserve / relaxed / balanced /
        # efficient / aggressive。只填充你未显式设置的三个 nudge 阈值
        # （优先级 显式值 > preset > engine 默认；未知名称构造期报错）。
        # balanced == 插件开箱阈值（选它等于不改）。详见 README「预设」与
        # docs/presets-design.md。
        # preset: efficient
        # （可选）自定义提示词文案：按槽位覆盖 nudge / 范围表 / system prompt /
        # 工具描述，模板 + 命名占位符，构造期校验（拼写错误启动即抛）。未配置时
        # 用内置默认文案（逐字节不变）。槽位与占位符清单见
        # docs/configurable-prompts-design.md。
        # prompts:
        #   nudge:
        #     normal: '上下文使用率 {pct}%。这是建议而非命令——由你决定是否压缩。'
        #   tools:
        #     acpStatus: '报告 ACP 块账本：压缩块数、回收 token、当前上下文压力。'
```

作用：host 平面注册 `ctx.compaction` + 三个模型工具 + `/acp-prune` 命令 + `agent/pre-step` nudge 监听，所有模式共享一份。

注意分工：shipped 预设（standard / code / cordis）各自内部仍带着 realm 级 `dsh-compaction-basic` 兜底（shipped 安装不可改），所以这些模式里"自动压力压缩"与 `/compact` 仍由 basic 承担；ACP 提供 `compress` 工具、nudge、提示词段与溢出恢复，且它的触发线刻意压在 basic 的 `thresholdRatio 0.8` 之前——模型自主折一次都不额外调用 LLM，比宿主自动摘要更省。ACP 在 `agent/request-error` 上回 `next()`（无可折区、预算用尽、折完仍放不下）时，waterfall 落到 basic，即"插件失效时宿主接管"。minimal 与不带 compaction realm 的预设直接使用 host 的 ACP 引擎。

### 2a-2. 可选：关掉某个模式的宿主自动压缩（纯模型驱动）

这是**放弃该 realm 的宿主兜底**的形态：shipped 预设（standard / code / cordis）的 realm 里仍挂着一份 `dsh-compaction-basic` 兜底，其 `auto` 默认开启——上下文压力超阈值时会**自动摘要**，与 ACP 的"模型驱动"理念并存但不一致。若你希望某个模式完全由模型决定压缩时机（代价：该模式下没有自动兜底，溢出只能靠 ACP 的 `compactForOverflow`），可以复制该预设并关闭自动压缩（shipped 安装不可直接编辑，复制是唯一正路；`auto: false` 是 `dsh-compaction-basic` 的原生配置）：

```bash
# 1) 复制 shipped 预设到用户目录（以 standard 为例）
mkdir -p ~/.dsh/.agent-presets/standard-np
cp <deepseek-harness>/apps/cli/config/agent-presets/standard/{agent.cordis.yml,preset.yml} \
   ~/.dsh/.agent-presets/standard-np/
```

```yaml
# 2) 编辑 ~/.dsh/.agent-presets/standard-np/agent.cordis.yml，
#    在 compaction realm 组的 compaction-basic 行下加：
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
      config:
        auto: false        # 关闭系统自动压力压缩，只保留手动 /compact
```

保存后重启（或新开会话），GUI 里选择新的 `standard-np` 模式即可。该模式不再自动摘要，ACP 的 `compress` / nudge / 提示词段照常工作。挂载可用性是在旧宿主线上验证过的（复制 + `auto: false` 后预设能正常挂载）；当前 0.4.0 线上未复测，自证方式两条：新会话里跑 `/acp-prune status` 看 ACP 是否在位，再跑一次 `/compact` 确认宿主侧只剩手动通道。

- **standard / code**：可直接复制，无冲突。
- **cordis**：含 `tool-cordis` 行（进程全局 inspect provider），复制会与已挂载的 shipped cordis 冲突——除非同时删除该预设里的 `tool-cordis` 行（代价：失去 cordis 的插件开发工具）。要纯模型驱动的 cordis，建议保留 shipped 原版，接受其 realm 兜底，或从 standard 副本开始按需补行。

### 2b. 单模式生效（agent preset 的 `compaction` realm）——可选的完全接管

放进某个 preset 的 `compaction` isolate realm，并**用本引擎替换该 realm 的 `dsh-compaction-basic`**：这是**放弃该模式宿主兜底**的做法（同 realm 两个后端同时 provide `ctx.compaction` 会抛错并 dispose fiber，所以必须替换而不是并存）——不做这一步时该 realm 的 basic 继续做默认兜底，ACP 只提供工具与 nudge。要接管：先禁用（或删除）realm 内原有的 `dsh-compaction-basic` 行，再插入本引擎：

```yaml
# 先禁用 realm 内默认后端（或直接删掉这一行）
- id: compaction-basic
  disabled: true

# 再插入本引擎
- id: compaction-acp
  name: 'billion-context-dsh'
  config:
    # 同上：省略时自动探测模型真实窗口（并扣除每请求输出预留
    # defaultMaxTokens），显式配置优先且不扣减（默认 128000 按 128K 窗口）。
    modelContextLimit: 128000
```

只对该模式生效，不是全局。此时本引擎的 `compactIfNeeded` 成为该 agent 的自动压缩策略（返回 null = 只 nudge 不自动摘要）。

## 3. 重启

组合变更后，若你的 profile 开启了补丁热加载（如 `dsh --profile web` 对 `cordis.patch.yml` 的配置热更新）则立即生效，否则重启 dsh web 进程（你当前的启动方式，如 `pnpm run dev:web` 或 `dsh --profile web`）。重启后打开/新建一个会话。

## 4. 验证清单

| 步骤 | 命令/操作 | 预期 |
|---|---|---|
| 1. 工具注册 | 新会话里要求模型列出可用工具，或观察工具目录 | 出现 `compress`、`recall`、`acp_status` |
| 2. 状态可用 | 让模型调用 `acp_status`（或带钻取参数 `{"detail":"messages","limit":5}`） | 返回 CONTEXT BREAKDOWN（tool/text/summaries 占可见总量）、压缩块列表、nudge 状态行（不含上下文窗口信息）；钻取模式逐行/逐块列出体积，行 ref 为内核 mN——可直接作为 `compress` 的 `startSeq`/`endSeq`（自动映射为 live surface seq） |
| 3. 压缩闭环 | 在一个较长会话（消息多、上下文超过窗口时），模型按 nudge 或自行调用 `compress({ content: [{ startSeq, endSeq, summary }] })` | 返回 `Compressed N block(s)`；会话上下文明显缩小；`acp_status` 的 COMPRESSED BLOCKS 增加 |
| 4. 可恢复 | 调用 `recall({ blockId })`（大块按字符预算分页，用 `offset`/`pageLimit` + 续页提示走完全块） | 返回被压缩范围的原文 |
| 5. 可搜索 | 调用 `recall({ query })` | 命中被压缩块摘要/原文/可见消息 |
| 6. nudge | 持续对话到出现可压缩堆积。增长路径：某层 pending ≥ 5 万 token 且较上次检测增长 ≥ 2.25 万 token（无百分比下限，中前期就可能触发）；保证线：使用率 ≥ 70%；紧急：≥ 85% | 注入消息提示压缩，带 `seq a..b` 范围表 |
| 7. 持久性 | 重启后同一会话 | `acp_status` 仍能从日志重建块账本（block ledger 来自 `compaction/summary` 事件） |

## 5. 快速自检（不依赖真实模型）

```bash
cd <克隆下来的仓库根目录>
npm run typecheck && npm test && npm run build
```

套件覆盖：seam 挂载、窗口探测、CJK 感知 token 估算、消息投影、压缩事务（事件序列 + surface 遮蔽）、日志重建账本、模型工具与 `/acp-prune` 端到端、nudge 注入/去重/紧急绕过、可配置提示词模板与校验、**影子价格宿主词汇端到端**（真实 TokenMeter + SessionProjectionRegistry 复现 issue #54：claim == 宿主 meter 价、投影 messageTokens 非负、/acp-prune compress resolved 边界、prune 宿主定价）、**T2 蒸馏可用性**（issue #60：nudge tier seqs 首尾直接压成 tier-2 块端到端；每次压缩结果都报告 tier——含 tier 1，无静默降级）。测试条数每轮都在动，以 `npm test` 自己的输出为准，不要引用任何写死的数字。

## 6. 回滚

```bash
# 首选：让 dsh 自己拆掉 bundle 层
dsh --profile web plugin remove billion-context-dsh

# 手工安装路径的等价动作
rm ~/.dsh/profiles/web/node_modules/billion-context-dsh
# 若是在 cordis.patch.yml 里显式插过 compaction-acp 行，删掉该行即可。
# 现行 bundle 不会给 compaction-basic 加 disabled: true，所以不存在需要
# 恢复的宿主自动压缩行；只有你显式写过 disableBasic: true 才需要把它删掉。
# 视热加载/重启策略生效。
```
