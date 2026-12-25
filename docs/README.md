# billion-context-dsh — Documentation Index

[English](./README.md) · [简体中文](../README.md) · [项目主页](https://github.com/russetbits/billion-context-dsh)

> **🔧 Maintained fork** — this is the DSH-specific adapter line, maintained under [russetbits/billion-context-dsh](https://github.com/russetbits/billion-context-dsh) and tracking the DSH host release line. The unified upstream [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context) covers pi / OpenCode / Claude Code and other hosts; the compression core lives in this repo as `src/kernel/`, so a kernel defect is an ordinary change here — there is no kernel upstream to file against.

> **⚠️ Beta** — this project (latest released tag: v0.3.8) and the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) are both in **public beta**: do not use in engineering / production environments.

Model-driven context management (Active Context Pruning / ACP) for the DeepSeek Harness, ported from [billion-context-pi](https://github.com/ranxianglei/billion-context-pi). The compression core started as [acp-kernel](https://github.com/ranxianglei/acp-kernel) and is now this repo's own source (`src/kernel/`).

## 📚 Documents

| Document | What it covers |
|---|---|
| [Home (web)](index.md) | GitHub Pages landing page — intro, philosophy video, quick links |
| [Installation & verification](INSTALL.md) | Mount in a real DSH deployment; step-by-step verification checklist; rollback |
| [Porting feasibility analysis](dsh-porting-analysis.md) | Initial study: Pi ↔ DSH API mapping, the core difficulty (no in-memory message rewrite hook), three porting paths |
| [Porting verification report](dsh-porting-verification.md) | The verified evidence behind every claim, plus the **v0.1.1 long-session battle report** (6 bugs found and fixed in real use) |
| [Configurable prompts design](configurable-prompts-design.md) | Design review draft: per-stage prompt overrides (nudge / range table / system prompt / tool descriptions) via `config.prompts`, template + named placeholders, build-time validation |
| [Presets design](presets-design.md) | One-word nudge aggressiveness (`config.preset`): five tiers (preserve / relaxed / balanced / efficient / aggressive) resolved into the three nudge thresholds, precedence explicit value > preset > default, display-only in `/acp-prune status`; composition-row key only — `preset` is NOT one of the six hot settings keys (`SETTINGS_KEYS` in `src/settings.ts`), so switching a tier requires a restart; exposing it to `/acp-prune config` is an open follow-up |
| [Shadow-price host-vocabulary design](shadow-price-host-vocabulary-design.md) | Why `shadowedTokenCount` claims must speak the host token-meter's fixed-heuristic vocabulary (issue #54: CJK sessions bricked when priced with the CJK-aware `defaultCountTokens`; issue #103: image sessions bricked when priced with the route-repriced `node.tokens` — the claim reads `heuristicTokens ?? tokens`); meter-first pricing with an exact mirror fallback; L2 upstream direction |
| [Runtime settings integration design](settings-integration-design.md) | The six scalar knobs hot-editable without a restart, across BOTH host seams — `installSection` + `~/.dsh/settings.yaml` on ≤0.1.6, the entry-addressed `SettingsForms` service with `.volatile()` Config fields on ≥0.1.7 (issues #173/#176/#193); layering (schema default → composition row → user section), base-filtering rationale, window-cache invalidation, kill switch, /acp-prune config parse rules |
| [E2E host harness design](e2e-harness-design.md) | Why the host-integration regression suite (`scripts/e2e/`) assembles the real DSH agent loop in-process against a scripted fake LLM (issue #120); scenario schema, the honest-usage projection-anchor trap, the rc.6 peer-closure pin, phase-2 notes |
| [Injection governance design](injection-governance-design.md) | Why model-written summaries get a source frame written once at creation (B1), why unchanged-injection elision (B2) was dropped (host evidence: no visible-time re-injection; the stub would steal #93's newest-row pin; the whitelist matched ≤1 real frame kind), how verifiedReadings ride the rawOutput ledger yet stay readable (B3), why nudge bodies stay slim (B6), and how the skill-catalog protection keeps the newest visible `<available_skills>` row out of compression (issue #185 — its resend gate is the catalog digest, so folding it is a permanent loss) |
| [Media visibility design](media-visibility-design.md) | Why image/file blocks must stay visible to the engine (issue #117): the deterministic placeholder projection, the host-meter media price, the range-row marker, the rejected alternatives, and the mutation-verified tests |
| [Status report alignment design](acp-status-align-design.md) | Why `/acp-prune status` and the model tool `acp_status` render from the kernel's `buildStatusReport` instead of hand-written copy (rule 9), the idle/ACTIVE nudge arbitration line, and what the drilldown modes expose |
| [Tool UX fix plan](acp-tools-ux-fix-plan.md) | The tool-description and result-echo wording fixes behind issues #43/#44 (semantic timing, actionable summary, search-first guidance) and how they were proven via `config.prompts` overrides before promotion |
| [Git-source install design](git-source-install-design.md) | Why `dist/` is committed to the repo (issue #92), how it is kept fresh now that the refresh workflow is gone, why no `prepare` script is ever allowed, and the alternatives that were rejected |
| [Hard-won rules archive](hard-won-rules.md) | The verbatim text of every rule and named ruling — reasoning, measurements, issue numbers and the failure that taught it. AGENTS.md carries only the index |
| [Output reservation design](output-reservation-design.md) | Why pressure runs against window minus the adapter's per-request output cap (`defaultMaxTokens`) rather than the raw window (rule 9), the route source, and what `/acp-prune status` shows |
| [Summary-layer reclaim design](summary-layer-reclaim-design.md) | Why the model-written summary layer is currently unreachable for reclamation (the T2 trigger arithmetic), the three candidate gates, and their status — documented, NOT implemented, pending a ruling |
| [Upstream tracker](upstream-tracker.md) | The ledger of upstream/fork changes this repo carries, their verification state, and what is still pending |
| [Overflow recovery design](overflow-recovery-design.md) | Why the engine performs exactly ONE automatic compaction — a provider-confirmed context overflow (`CONTEXT_WINDOW_EXCEEDED`) hides the largest eligible range with an engine-written marker summary and answers `agent/request-finish` with `{kind:'retry'}`, while the pressure side stays nudge-only; the `maxOverflowRetries` budget (default 1, `0` disables), why the marker is exempt from `SUMMARY_FRAME_PREFIX` by CONTENT rather than a caller flag, and the known limits |
| [Host compact interop design](host-compact-interop-design.md) | How the engine coexists with the host's `/compact` and `compaction-basic` — `/compact` is backend-agnostic, one `ctx.compaction` provider per scope, the durable surface-replace shape the foreign fold leaves behind, what the engine measured when a real host `/compact` hit a session (opaque native blocks, no data loss, the one-nudge silence), the fixed `native-<id>` recall mismatch, the implemented (unreleased) `/compact` honest fold in ACP-owned scopes, and the one remaining follow-up (the swallowed-carrier fallback, documented rather than fixed) |
| [Fold quote staleness](fold-quote-staleness.md) | Why the fold cost a range table offers the model can be several times smaller than what the same fold actually pays — the table is priced once at turn start and every tool call made afterwards sits past the rewrite point it folds (measured 6,608t quoted vs 51,102t paid for one span inside one turn); what the fix does (name both numbers in the fold result), what it deliberately does NOT do (no new gate, no re-priced decision), and the noise guards |

## 🗂 Source layout

The module map lives in exactly one place: [AGENTS.md §2](../AGENTS.md). Duplicating it here only drifts — it was a 12-file snapshot of a 22-file tree.


## 📦 Releases

本 fork 的发布历史（每版的变更记录与致谢）见 [russetbits/billion-context-dsh/releases](https://github.com/russetbits/billion-context-dsh/releases)；转手前的历史与上游 issue/PR 编号在 [Tyan66666/billion-context-dsh](https://github.com/Tyan66666/billion-context-dsh)。仓库文档不再维护历史镜像，避免与发布页不一致。

## 🔗 Quick links

- Repository: [github.com/russetbits/billion-context-dsh](https://github.com/russetbits/billion-context-dsh)
- npm: [billion-context-dsh](https://www.npmjs.com/package/billion-context-dsh)
- Upstream: [billion-context-pi](https://github.com/ranxianglei/billion-context-pi) · [acp-kernel](https://github.com/ranxianglei/acp-kernel) · [opencode-acp](https://github.com/ranxianglei/opencode-acp) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
