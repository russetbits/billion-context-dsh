# billion-context-dsh

> **🔧 Maintained fork** — this is the DSH-specific adapter line, maintained under [matrikslee/billion-context-dsh](https://github.com/matrikslee/billion-context-dsh) and tracking the DSH host release line. The unified upstream [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context) covers pi / OpenCode / Claude Code and other hosts; the compression core lives in this repo as `src/kernel/`, so a kernel defect is an ordinary change here — there is no kernel upstream to file against.

> **⚠️ Beta notice** — this project (latest released tag: v0.3.1) and the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) are both in **public beta**: do not use in engineering / production environments.

**Model-driven context management (Active Context Pruning / ACP) for the DeepSeek Harness.** The model decides *when* and *what* to compress — not a hard limit. Ported from [billion-context-pi](https://github.com/ranxianglei/billion-context-pi) (by [ranxianglei](https://github.com/ranxianglei), MIT); the compression core started as [acp-kernel](https://github.com/ranxianglei/acp-kernel) and is now this repo's own source (`src/kernel/`, no dependency, no pin).

## 📚 Documentation

**[→ Documentation Index](README.md)** — installation guide, porting analysis, and the verification report (including the v0.1.1 long-session battle report).

## 🎬 Video — ACP 原理与哲学

*视频原作者：[裘香莲](https://space.bilibili.com/)（B 站 UP 主），非本项目制作。*

<iframe src="//player.bilibili.com/player.html?isOutside=true&aid=117032389444915&bvid=BV1qAMR6MEA4&cid=40568295167&p=1" scrolling="no" border="0" frameborder="no" framespacing="0" allowfullscreen="true" style="width:100%;aspect-ratio:16/9;border:0"></iframe>

[在 B 站打开原视频](https://www.bilibili.com/video/BV1qAMR6MEA4/) — 主动上下文压缩插件 opencode-acp 与 billion-context-pi（本项目理念的源头）。

## 🔗 Quick links

- **Repository**: [github.com/matrikslee/billion-context-dsh](https://github.com/matrikslee/billion-context-dsh)
- **npm**: [billion-context-dsh](https://www.npmjs.com/package/billion-context-dsh)（版本以仓库 tag 为准，不在此钉死）
- **Releases**: [matrikslee/billion-context-dsh/releases](https://github.com/matrikslee/billion-context-dsh/releases) — 本 fork 自己的发布；转手前的历史（含上游 issue/PR 编号）在 [Tyan66666/billion-context-dsh](https://github.com/Tyan66666/billion-context-dsh)
- **Upstream**: [billion-context-pi](https://github.com/ranxianglei/billion-context-pi) · [acp-kernel](https://github.com/ranxianglei/acp-kernel) · [opencode-acp](https://github.com/ranxianglei/opencode-acp) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
