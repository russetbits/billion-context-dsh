# billion-context-dsh

[English](./README.en.md) | [中文](./README.md)

> **This repo is a self-maintained fork**
> The upstream [Tyan66666/billion-context-dsh](https://github.com/Tyan66666/billion-context-dsh) stopped being maintained in 2026-10 and points to the unified upstream [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context). This fork keeps maintaining the **DSH-specific adapter layer**, updating the peer range and dependencies to the DSH host line; links to `Tyan66666/…` issues/PRs remain historical records of the upstream repo (those numbers do not exist here).
> **⚠️ Beta notice — not for production use**
> This project (latest released tag: **v0.3.6**) is a work-in-progress beta. The [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) itself is also in **public beta**. **Do not use either in engineering / production environments** — expect breaking changes and rough edges.

<p align="center">
<strong>Built with gratitude on top of these projects</strong> — please give them a ⭐:
<br />
<a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> ·
<a href="https://github.com/ranxianglei/billion-context-pi">billion-context-pi</a> ·
<a href="https://github.com/ranxianglei/acp-kernel">acp-kernel</a> ·
<a href="https://github.com/ranxianglei/opencode-acp">opencode-acp</a>
</p>

<p align="center">
<strong>Billion-Context</strong> for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>
<br />
The model decides <em>when</em> and <em>what</em> to compress — not a hard limit.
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

## Why?

When conversations get long, the model runs out of context. Most tools hard-truncate — silently dropping earlier messages. **billion-context-dsh** gives the model a `compress` tool: the LLM decides **when** and **what** to compress into high-fidelity summaries, preserving critical details (file paths, decisions, error strings) while reclaiming context space.

Unlike DSH's built-in auto-compaction (which replaces a range with an automatically generated summary), billion-context-dsh:

- **Model-driven** — the model writes the summary itself; there is no second LLM summarization call
- **Advisory, never imperative** — automatic policy only *nudges*; the model decides whether and when to compress (two exceptions, both writing an engine-generated marker summary: a provider-confirmed context overflow lets the engine recover once — see `maxOverflowRetries`; and after several emergency turns with no action it folds once by itself — see `emergencyFoldAfterTurns`)
- **Durable & recoverable** — a compressed range becomes a checkpoint node, the originals stay in the append-only session log; `recall` both finds information inside blocks (keyword search) and reads the originals back by block or seq (two mutually exclusive forms per call)
- **Long tasks hold steady** — every step builds on the results before it; key conclusions stay usable and compound, so very long tasks actually finish
- **Context stays lean** — every request rides on a small, distilled slice of context with only the key information; no bulk compression of large ranges, so details don't decay with it — and tokens stay low

This is the DeepSeek Harness port of [billion-context-pi](https://github.com/ranxianglei/billion-context-pi) (the Pi coding-agent adapter): the compression core derives from [acp-kernel](https://github.com/ranxianglei/acp-kernel) and now lives in this repo as `src/kernel/` (our own source, trimmed to what this plugin imports), and the adapter layer was rewritten against DSH's durable-surface model — see [docs](https://github.com/russetbits/billion-context-dsh/tree/main/docs) for the verified mapping.

## Install

> 💡 **Want DeepSeek Harness to install it for you?** This repo itself runs on DSH: hand [docs/INSTALL.md](docs/INSTALL.md) to an agent in a session and it will read the guide, inspect your profile, wire the composition, and verify the mount. Two preconditions: ① the config lives under `~/.dsh`, so you approve one file-permission prompt; ② afterwards ask it to call `acp_status` as proof.

**Path A (recommended): one-command install via the DSH store / `dsh plugin` (bundle) — globally active right after install, zero configuration.**

Click install in DSH's plugin store, or run:

```bash
dsh plugin --profile web add billion-context-dsh
```

The command installs the package and automatically layers this package's bundle patch ([cordis.patch.yml](cordis.patch.yml)) into the profile's composition. The patch does exactly one thing:

- **Mounts the ACP engine at the HOST plane** — the three model tools (`compress` / `recall` / `acp_status`), the `/acp-prune` command, the advisory nudge, and the ACP guidance section reach **EVERY mode** of the profile (standard / code / minimal / cordis / custom presets). Window auto-detection and the tools/command/nudge defaults are all on — **no manual configuration needed**.

The patch **no longer disables the host `compaction-basic`**: the host's compaction is the **DEFAULT FALLBACK**, and the plugin does not delete it. Two reasons the old `compaction-basic disabled: true` row is gone — it read as "the plugin replaces the host's compaction", which is not the policy, and that row never decided ownership anyway: modern DSH web bundles ship the root-plane disable themselves, and the root-plane handoff is an OPTIONAL runtime act (the same-named `disableBasic` knob, **default `false`** — the plugin must not inject a change into the host's composition, for maximum compatibility; when enabled its reach is limited to root-plane composition rows, i.e. `entry.id` without a `:`). Rows inside a preset realm are never touched — basic is the only provider of that realm's `compaction` service, and disposing it reported "waiting for compaction" on all four presets and killed `/compact` with it. The shipped web line needs neither: `dsh-web-app` disables the root basic itself and mounts basic inside each preset realm. Set `disableBasic: true` only for a composition where the host neither disables the root row nor has a preset realm, and ACP should own the root `ctx.compaction` (or disable that row in your own patch).

Restart `dsh` afterwards (bundle layers are composed at startup), open a new session, and verify: ask the model to call `acp_status`, or run `/acp-prune status`. Shipped presets (standard / code / cordis) keep their realm-local `compaction-basic` fallback (automatic pressure compression still runs there; the ACP tools and nudge coexist); minimal and presets without a compaction realm use this engine directly. The division of labour: **ACP is the earlier and cheaper path** — a nudge plus a model-written summary costs ZERO extra LLM calls, with thresholds deliberately below the host's `thresholdRatio 0.8` line — and **the host is what catches a plugin failure**: when ACP answers `agent/request-error` with `next()` (nothing eligible, budget spent, or a fold that still cannot fit), the waterfall reaches `compaction-basic`.

The two compressors keep separate books with a contract in between: history a host `/compact` folded (a *native* block) is recognized by the engine as opaque — zero data loss (the originals stay in the log, `recall` reads them back, including the `native-<id>` spelling `acp_status` prints), the nudge stays silent for one generation — but the host fold also swallows the plugin's own undistilled checkpoint nodes (those blocks degrade to read-only archives and can no longer be distilled). The reverse holds too: on presets like minimal, `/compact` is answered by this engine — it folds the largest guarded span itself (an engine-written marker summary, no LLM call) and only reports "no compactable history" when nothing is eligible. Details and measurements: [docs/host-compact-interop-design.md](docs/host-compact-interop-design.md).

> **DSH version compatibility.** The package declares all seven runtime seam
> packages (`dsh-compaction` / `dsh-session` / `dsh-llm` / `dsh-tools` /
> `dsh-settings` / `dsh-token-meter` / `dsh-compaction-tool-result-pruner`) as peer
> dependencies, sharing the range `>=0.3.0-0 <0.4.0-0` — **the 0.3.0 line only**, with the current development baseline at the pinned devDep line `0.3.0-rc.1`. The host's install gate semver-checks every `@deepseek-ai/dsh*` peer against the running host version, so a single peer floored above this band rejects the whole install on an older line (the pruner package was floored that way; it now shares the band). Verification follows how the code actually reads the host: `DSH_HOST_MODULES=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules npm test` makes the host-compat probes bite the **installed host** instead of skipping silently.
>
> **The 0.2.x line and everything before it are no longer supported.** The 0.3.0 host refactored the session API: `Session.append` changed from `append(type, data, opts?)` to `append([type, data, opts?][])` (the runtime still tolerates the old shape, but the types admit the new signature only), the `Session.create` static factory was deleted, and the `Session` value moved from `@deepseek-ai/dsh-session` to `@deepseek-ai/dsh-session-store`. The engine's own source is written against the new signature, so it cannot run on a 0.2.x host at all — a deliberate break with the earlier policy of keeping the last two host lines runnable at once.
>
> The explicit bounds (instead of a caret) are deliberate: node-semver sorts the `0.3.0-0` floor ahead of ANY `0.3.0-x` prerelease (a numeric identifier precedes an alphanumeric one), so every 0.3.0 alpha / rc / final falls inside the band while every 0.2.x version falls outside it; the `-0` suffix is also what makes plain semver and the host gate's `{ includePrerelease: true }` agree. The `<0.4.0-0` ceiling keeps the next unverified line rejected (house rule; the ceiling widens only after a round of per-line verification). The replace protocol inside the band has been the strict `{ op, startSeq, endSeq }` form since the `0.1.5` line (exactly those three keys, issue #136) and the engine emits that shape only; older lines now sit below the floor as well. Declaring all seven seam packages
> as peers (not just `dsh-compaction`) ensures that, even under pnpm's
> hoisted/linked layout, installations resolve them to the **host's own** copy
> rather than a stale nested copy inconsistent with the host.
>
> Behavior note (from 0.1.5 on): the host no longer permits invisible
> replacement nodes, so when the engine cleans up orphaned tool messages it
> leaves one short visible placeholder message in their place; the host-owned
> system prompt node (surface node 0) is excluded from compressible ranges.

**Path B: plain `npm install` (package only — a composition row is required).**

```bash
npm install billion-context-dsh
```

This only installs the package into your project/global store; it does **not** touch any profile — add a composition row as shown below or the engine never mounts.

**Install from the git source (`github:` spec — the form the plugin store shows).** Since 2026-11-30 the `dist/` artifacts are NO LONGER committed to this repository (history stripped), so a git-source install **requires a build first**: clone, run `npm install && npm run build`, and place the artifacts into your profile (or fork and push your own tag carrying `dist/`). The npm package remains install-and-go (it ships the built artifacts); pnpm 11's default build-script blocking (`allowBuilds`) only affects the from-source path:

```bash
dsh plugin --profile web add github:russetbits/billion-context-dsh#v0.3.6
```

Prefer a `#<tag>` ref to get artifacts identical to that npm release; without a ref you get the latest default-branch build. Only building the repo yourself (`npm run build`) requires approving build scripts. Background and trade-offs: [docs/git-source-install-design.md](docs/git-source-install-design.md) (issue #92).

## Scope & customization

Two audiences: ① Path B (plain npm install) users, who must write a composition row; ② Path A users who want custom `config` (the bundle already ships sane defaults — override them with a SAME-ID row).

**Custom `config` (Path A bundle users).** Append a `compaction-acp` row with `config:` to your profile patch (e.g. `~/.dsh/profiles/web/cordis.patch.yml`) — the same-id row overrides the bundle's default row:

```yaml
- id: compaction-acp
  name: 'billion-context-dsh'
  config:
    modelContextLimit: 128000   # optional; omit to auto-detect the model's real window (fallback 128000)
```

**Global — host plane, every mode** (recommended). This is what Path A's bundle already does; plain-npm users only need the row below:

```yaml
# ACP as the global compaction backend: three model tools + `/acp-prune` command +
# nudge + ACP guidance section for EVERY mode
# (standard / code / minimal / cordis / custom presets).
# One realm can host exactly one provider of `ctx.compaction` (a second provide()
# throws and disposes that fiber), so the root-plane handoff is done at RUNTIME by
# the engine (`disableBasic`, default off, root-plane rows only when you opt in). Writing an
# explicit disable row just states the same act in the composition — optional.
- insert:
    - id: compaction-acp
      name: 'billion-context-dsh'
      config:
        modelContextLimit: 128000   # optional; omit to auto-detect the model's real window (fallback 128000)
```

**(Optional) Custom prompt copy — `config.prompts`.** Every model-visible prompt (normal/emergency nudge opener, context breakdown, change line, batch tip, fold-cost line, context-length line, host pruning-line line, snapshot note, tier line, range table, the ACP system-prompt section, the three tool descriptions) defaults to **the kernel's own `renderNudgeText`** — the efficiency-note opener, the context breakdown, and the batch tip all come from the kernel as-is (the philosophy and compression-rule blocks are not appended to the nudge at all; they are injected once into the system prompt); only the range table is swapped for the surface-seq version (the kernel uses mNNNNN refs, and DSH has no `<acp>` tags; the seq range table likewise carries a `[tool X% | text Y%]` composition share and oldest-first ordering, matching the kernel's display semantics). Overriding any nudge slot switches to template rendering. Templates support named placeholders (e.g. `{pct}` and `{philosophy}` for nudges, `{surface}` for the range table) and are **validated at construction**: a misspelled placeholder fails engine startup (fail-fast) instead of leaking a literal `{pct}` into the model context:

```yaml
      config:
        modelContextLimit: 128000
        prompts:
          nudge:
            normal: 'This is an efficiency nudge to compress early and keep context lean.'  # custom nudge opener
            # Every percentage divides by ONE denominator: the raw window. {windowPct} = length ÷ {raw},
            # {linePct} = host trigger line ÷ {raw}, {leftPct} = room to that line ÷ {raw}. Never phrase a
            # percentage against the trigger line ("58% of the budget") — two denominators in one sentence
            # read as a broken gauge (measured: our row said 58%, the host UI said 31%).
            caliber: 'Context: {tokens}t ({windowPct}% of the {raw}t window).'
            hostPressure: 'Host pruning line: {linePct}% of the window, {leftPct}% of the window left to it.'
            snapshot: 'Figures are the billed prompt at injection time; they do not refresh in place.'
          tools:
            acpStatus: 'Report the ACP block ledger: compressed blocks, reclaimed tokens, and current context pressure.'  # custom tool description
```

See [docs/configurable-prompts-design.md](docs/configurable-prompts-design.md) for the full slot list, per-slot placeholders, and the empty-string/`null` semantics. Deployments that omit `prompts` use the kernel rendering directly (aligned with kernel/pi; see design doc v6).

**(Optional) Runtime settings — edit `~/.dsh/settings.yaml` or use `/acp-prune config`; no restart.** Six scalar keys (`modelContextLimit`, `autoModelContextLimit`, `nudgeChangeFloorPct`, `nudgeMaxContextLimitPct`, `nudgeEmergencyThresholdPct`, `autoNudge` — the rows marked “runtime-adjustable” in the Configuration table) have a hot-editable copy in the host settings layer: editing the settings file or `/acp-prune config` takes effect **immediately on running sessions** (the composition-row `config:` stays the starting point — the layering is schema default → composition row → user settings section):

```yaml
# ~/.dsh/settings.yaml
compaction-acp:
  nudgeMaxContextLimitPct: 0.72   # saved → live, no restart
```

```text
/acp-prune config                                  # list the six keys + source layer (user / base / default)
/acp-prune config set nudgeMaxContextLimitPct 0.72 # change one key live
/acp-prune config set autoNudge false              # boolean keys accept false
/acp-prune config reset nudgeMaxContextLimitPct    # back to the composition row / engine default
/acp-prune config reset all
```

Changing a window key (`modelContextLimit` / `autoModelContextLimit`) clears the window-probe cache — the next pre-step re-probes under the new values (probe failures are cached too, so this is also how a fixed gateway gets re-probed). In provider-less plain-npm compositions `/acp-prune config` degrades to advice text; on DSH lines ≥0.1.7 the write path runs against the renamed `SettingsForms` service (addressed by profile entry id, the six keys marked `.volatile()` in the engine's static Config schema, committed values take effect from the next read plus per-step snapshot resync for diagnostics); hosts whose service matches neither API shape degrade cleanly — one startup warning, engine and tools unaffected (issues #173/#193); `settingsEnabled: false` disables the integration entirely (composition-row-only — the switch is deliberately NOT part of the settings layer: it cannot turn itself off). Design details: [docs/settings-integration-design.md](docs/settings-integration-design.md).

**Per-mode — an agent preset's `compaction` realm.** This is the OPTIONAL full-takeover shape: two backends cannot coexist in one realm, so to let ACP alone decide when compression happens in that mode, first *disable (or delete) the realm's existing `dsh-compaction-basic` row*, then mount this engine. Without that step the realm's host basic keeps acting as the DEFAULT FALLBACK (automatic pressure compaction plus `/compact`) while ACP contributes its tools and the nudge:

```yaml
# First disable the realm's default backend (or just delete this row)
- id: compaction-basic
  disabled: true

# Then mount this engine
- id: compaction-acp
  name: 'billion-context-dsh'
  config:
    modelContextLimit: 128000   # optional; omit to auto-detect the model's real window (fallback 128000)
```

> **One context manager per agent.** Two backends providing `ctx.compaction` collide — never run both in the same realm. Full install & verification guide: [docs/INSTALL.md](docs/INSTALL.md).

## How it works

DSH derives every model request from its append-only session log (the *surface*). ACP semantics map onto that model directly:

| ACP concept | DSH implementation |
|---|---|
| `compress` tool shadows a range | durable `surfaceOp: { op: 'replace' }` — the model-written summary becomes a checkpoint node; the originals stay in the log |
| refs (`m00001` tags) | surface seqs, carried by the nudge's compressible-range table |
| Three honesties of the range table | The table can only offer rows that are foldable ALONE (a row under `MIN_CONDENSE_SPAN_TOKENS` is refused on its own, so listing it is a dead row) — but silence is not absence. Since 2026-12-10: (1) the cheapest single step (`Best batch here`, ranked by payback) and the OLDEST prefix `condense` actually takes (`maxRows` / `maxReclaim`) print together — with one number, a table holding a 76K row reported only 6.6K and the model read the small figure as the best move; (2) rows can NEST (kernel cuts at user turns and protected rows, so one stretch appears as both a wide and a narrow row) and the narrow one is marked `⊂ inside seq A..B (folding that row already takes this one)`, otherwise folding both pays twice for the same content; (3) spans under the floor are counted as `below-floor: N span(s), ~Xt` and `condense` is named — it absorbs them into the oldest-prefix batch, so no span is unreachable. `acp_status` prints line (3) too, counted engine-side because the kernel only sees its own recommendations |
| nudge ("efficiency note — compress early and keep context lean") | injected at `agent/pre-step` by the kernel's pressure decision — efficiency note + context breakdown + compression rules, tone aligned with kernel/pi; never an order |
| `recall` | Two mutually exclusive forms: `query` scores a unified doc set (block summaries + shadowed originals + the still-visible surface) rebuilt from the log — cached per log snapshot, so repeated searches before the next append reuse it (issue #133) — via acp-kernel `searchBlocks` (hybrid: stemming + CJK bigrams + char n-gram fuzzy); hits link back to the owning block |
| `acp_status` | CONTEXT BREAKDOWN (tool/text/summaries shares of the visible total) + compressed-block ledger (blocks are listed by their `topic`; a compress call that gave none is labelled from the first meaningful line of the summary it just wrote, so a long session does not turn into a wall of `(no topic)` rows) + nudge decision line + a `Checkpoint seqs` row mapping each ACTIVE block's kernel ref (`bN`) to its checkpoint summary seq — compressing a checkpoint seq distills that block (issue #60); no context-window rows; `detail` drilldown (compressed / visible / messages, no arg = overview) plus `tool`/`sort`/`limit` |
| block state | in-memory kernel state + **log-rebuilt ledger** (no sidecar files) |
| tiered distillation (T2/T3) | re-compressing a block's summary node distills that block (tier 2); distilling a tier-2 block yields tier 3. Tier + kernel block ids are persisted to the log, so kernel state rehydrates from the log after a restart and stays distillable |
| compression accounting (shadow price) | `shadowedTokenCount` (what the host occupancy display deducts) is priced with the **host token-meter's fixed-heuristic price** (`ctx.tokenMeter.measure` preferred, reading the `heuristicTokens ?? tokens` fixed-heuristic basis; exact mirror in `src/host-tokens.ts` as fallback) — never the plugin's internal CJK-aware estimate (that is display currency; mixing it into the host ledger can drive `messageTokens` negative and brick a CJK-heavy session, issue #54), and never the route-repriced `node.tokens` either (under 0.1.2+ image route pricing that is request-pressure currency; summing it overstates an image range's claim and folds the same ledger negative, issue #103) |
| image/file block visibility | `image`/`file` blocks carry no characters, and the projection used to drop them silently — so they had no ref in the compressible-range table, could not act as a boundary, were invisible to the kernel's "last user message" protection, and were priced at 0 tokens (on a screenshot session the last question could be compressed away entirely; issue #117). `extractText` now renders a deterministic one-line placeholder from durable attachment metadata (`[image image/png shot.png 800x600 4.2KB]`, `[file notes.txt 1.0KB]` — the same idea as the host's own handle-text projection for files), the media price is the difference between the host token-meter node's two prices (`tokens` − `heuristicTokens`: the second is the route-independent fixed heuristic, the first carries the adapter's declared visual price for a media occurrence, so the difference is exactly what the route charged on top) **plus** the fixed structural price the host heuristic charges for a media reference (`hostMediaStructuralPrice`, a mirror of the host's own `estimateStructuralBlock`) — no adapter declares a visual price today, so the difference alone would leave pictures looking free again, and range rows carry `[+N images]`; a session with no media pays nothing extra |
| injected-instruction hygiene | the host injects policy files (AGENTS.md etc.) onto the session surface; compressing the **current copy** of one makes the host re-inject the same file immediately — a compress → re-inject → compress loop (issue #71). The compressible-range table treats injected rows as barriers: never offered, never part of a span; a manual compress — the model's compress tool AND the human /acp-prune compress command alike — that covers a file's current copy is **rejected outright** (the error names the seq(s) and points out that stale copies are fine to compress) — compressing a current copy reclaims nothing because the host always re-pastes it. Rows are grouped by `source.changes[].scope` (= one file) and only each group's newest copy is protected — older copies superseded by an update stay safely compressible. The skill catalog (`<available_skills>`, injected by dsh-tool-skill) is in the same protection set for a different reason: its resend gate is the catalog DIGEST, so it cannot see that its visible copy was folded away — once compressed it is never re-sent, and the model loses skill discovery permanently (issue #185). The newest visible catalog is hard-rejected alike (recognized by direct kind, legacy plugin wrapper, V4 producer kind, or — when the source field is missing entirely — the `<available_skills>` marker in the text), and a superseded older catalog stays safely compressiblecompressible. Since issue #196 the **newest real user turn** (the active question) is likewise hard-rejected: a span covering it is refused with the compressible slices named (the reason explains that the active user message must stay live, separately from the re-injection story), while older user turns superseded by a newer one stay compressible |

The load-bearing compression guidance (tools, philosophy, summary rules, tier rules) is registered as a one-time system-prompt section; each nudge carries a condensed version (the efficiency-note opener + context breakdown + range table + batch tip). There is deliberately **no automatic summarization**: automatic policy only nudges the model (`compactIfNeeded` returns null).

## Video

A walkthrough of the ACP philosophy this project inherits — how active context compression keeps a session lean at ~200K tokens (opencode-acp & billion-context-pi). *Video credit: the original author, [裘香莲](https://space.bilibili.com/) on Bilibili — not ours.*

[![Watch on Bilibili](https://i1.hdslb.com/bfs/archive/083a77fede77502cbd6b2e206f8aadcc4dacc7ea.jpg)](https://www.bilibili.com/video/BV1qAMR6MEA4/)

## Model-facing tools

| Tool | What it does |
| --- | --- |
| `compress` | Replace a seq range with a dense summary you write (edges auto-balanced to tool-pair boundaries); re-compressing a block's summary node distills it (tier 2/3). Each range may carry `verifiedReadings: string[]` — the files/sections you actually read and verified in that range; persisted with the summary and echoed back in the compress result as `verified: …`, so later turns know what was checked without re-reading. `compress({ condense: { summary } })` is the **engine-elected** fold: the engine picks the largest feasible contiguous stretch (protected rows, fold barriers, working-set floor all accounted for) and lands it in one replace; you only write the handoff note (`## Task` / `## Now`; a missing heading warns but lands). The note is capped at 35% of the folded span; `force: true` is the operator's own escape from the working-set floor and carries no stamp. A below-floor refusal names which of three situations happened |
| `recall` | **One entry point, two mutually exclusive forms** (passing `query` together with `blockId`/`seq` is refused, and the refusal names which field to drop):<br>① `recall({ query })` searches the block summaries, the shadowed originals and the still-visible surface (the kernel's hybrid retrieval: stemming + CJK bigrams + fuzzy); hits link back to the owning block or the visible seq, `maxResults` caps the list (default 5);<br>② `recall({ blockId })` restores a previously compressed block's original content (read-only; accepts the `bN` ref shown by acp_status or a compaction id; large blocks are paged by size — each page stays under the host tool-result trim budget, ~7K chars and up to 100 messages, so a normal page comes back intact; pass `offset`/`pageLimit` and follow the continue hint to walk a very large block), and `recall({ seq })` reads ONE event's original text (`chars` caps the length: default 20000, max 100000) |
| `acp_status` | CONTEXT BREAKDOWN (tool/text/summaries shares of the visible total) + compressed-block ledger (blocks are listed by their `topic`; a compress call that gave none is labelled from the first meaningful line of the summary it just wrote, so a long session does not turn into a wall of `(no topic)` rows) + nudge decision line + a `Checkpoint seqs` row mapping each ACTIVE block's kernel ref (`bN`) to its checkpoint summary seq (the distill entry point, issue #60); no context-window rows. Two engine-appended model-side rows: `Request input sizes: live | peak | window N (P% used) | host takes the session at N (P% of the window) | room N to that line (P% of the window)` (`live`/`peak` come from the provider's billing header — the prompt length of the newest billed request, not our own estimate; `window` is the raw route window and EVERY percentage divides by it, while the usable input budget and the host's own pruning line are separate labelled rows on the same denominator — the same session once read 59% here and 21% in the host UI, because one sentence mixed two denominators. A fold costs AT MOST one re-prefill of everything after its rewrite point, so a pressure percentage alone cannot tell you whether it pays) — and `Fold barriers: N`: every fold leaves a permanently un-foldable summary node, so N is a SPENT allowance and the larger it is, the smaller the stretches left for later folds. It prints no unlock number: a later sweep removed the fold-count gate (a fold count never measured the barrier debt it claimed — see the `condense` row above) and a below-floor fold no longer exists at all: the model path refuses it and `force: true` is the operator’s own escape. A third row, `Fold floor: …`, names the floor that REFUSES a fold — it was previously visible only inside a nudge, and a nudge fires only above the pressure threshold, so on a mid-pressure session the model called `condense` blind; the number comes from the same `foldPricingFor` the gate applies, and near the floor it points at the SMALLER span: a fold leaves exactly the room it does NOT remove, so widening walks into the refusal. The top condense candidate is deliberately not printed: computing it runs `buildCompressibleSeqRanges`, whose orphan strip APPENDS durable prune events, and `acp_status` is a READ-ONLY tool — a status call must not change the surface it reports. Drilldown supported: `detail:"compressed"` per block, `detail:"visible"` for the merged foldable ranges, `detail:"messages"` per message, no arg = overview; `tool` filter (`detail:"messages"` only), `sort` order and `limit` cap. Drilldown row refs are kernel ids (mN) — feed them straight to `compress` as `startSeq`/`endSeq` (auto-mapped to the live surface seq); `Surface:` seqs work too |
| `/acp-prune` | status / compress / decompress / config from the command bar; status also shows human-side window info (estimated context, window source, compressed-block ledger, and **nudge arbitration** — `nudge: idle/ACTIVE — reason` plus how many tokens remain until the next nudge, decided by the same kernel turn as the nudge path) |

- **Summary source framing**: every compaction summary is prefixed at write time with `[Model-written summary — not user words; re-verify any obligations before relying on them]` — written into BOTH the durable summary event and its checkpoint node (one identical text), with an idempotent projection-time safety net for legacy blocks. Purpose: stop the model from executing obligation-like sentences inside a summary as if they were the user's own words.
- **Slim nudges**: the compression philosophy/rules sections are no longer repeated in every nudge body (they already live in the system prompt) — the kernel render omits them outright (`renderNudgeText(…, { omitGuidance: true })`); a nudge carries only the trigger frame + context breakdown + range table + batch tip. The template path (`config.prompts.nudge`) still strips them, since `{philosophy}` remains accepted for compatibility with existing overrides. Design background: [docs/injection-governance-design.md](docs/injection-governance-design.md).
- **Not ported yet — `acp_rule` (persistent rules layer)**: upstream billion-context-pi ships a fifth model tool, `acp_rule` (opt-in via `"rules": true`), for recording short principle-level reminders mid-conversation that **survive compaction**. This port does not include it yet. **Nothing exists on the kernel side**: the rules API (`RULE_TOOL_NAME` / `addRule` / `removeRule` / `clearRules` / `formatRulesForPrompt` / `formatRulesList` / `resolveRuleLimits`, upstream `acp-kernel`'s `dist/rules.js`) was never carried over when the kernel was vendored into this repo. The thin shell left behind — the rule record types, the rules section of `Config` with its shape validation, and the rule counters on the state — was deleted in the same dead-code sweep: no code could ever write a rule, and their presence only suggested an interface was waiting to be wired. `tests/kernel-protected-tools.test.ts` additionally keeps `acp_rule` out of the kernel's protected-tool list (this engine never registers it, so that entry matched nothing). Porting `acp_rule` therefore means writing that module inside the kernel from scratch, not wiring an existing one. Porting plan: the previous fork's [issue #189](https://github.com/Tyan66666/billion-context-dsh/issues/189) (that repo is unmaintained; kept as historical reference only). Workarounds until then: put standing agreements in AGENTS.md (injected instruction rows are barrier-protected and survive compression), or inject them statically via `config.prompts.systemPrompt` — neither supports registering, listing, or revoking rules mid-conversation.

## Upstream & credits

This project is a **port/derivation** and stands on the shoulders of the following upstream work — all MIT licensed. **Thank you** to [ranxianglei](https://github.com/ranxianglei) and the DeepSeek Harness team for building these projects and making them open source:

| Upstream | Author | Role |
|---|---|---|
| **[billion-context-pi](https://github.com/ranxianglei/billion-context-pi)** | [ranxianglei](https://github.com/ranxianglei) | The Pi coding-agent adapter this project ports to DeepSeek Harness; source of the adapter design, tool semantics, and this project's default configuration |
| **[acp-kernel](https://github.com/ranxianglei/acp-kernel)** | [ranxianglei](https://github.com/ranxianglei) | Framework-agnostic context-compression engine — the kernel derives from it and is now this repo's own source (`src/kernel/`: refs, blocks, tiers, nudge decisions, search, status) |
| **[opencode-acp](https://github.com/ranxianglei/opencode-acp)** | [ranxianglei](https://github.com/ranxianglei) | Origin of the ACP ("model decides when and what to compress") design |
| **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** | DeepSeek AI | The host platform this project extends (compaction capability seam, agent presets, durable session log) |

This project's compression core derives from `acp-kernel` and its default behavior from `billion-context-pi`; the kernel is now this repository's own source (`src/kernel/`), and the DSH adapter layer (session-event projection, durable surface transaction, model tools, nudge, config) is original work in this repository. Upstream copyright and licenses remain with their respective authors; see [LICENSE](LICENSE) for this project's terms.

## The `/acp-prune` slash command

Four subcommands; running it with no argument is the same as `status`:

- `/acp-prune status` — the panel: where the context window came from and how much output reservation was subtracted, the live nudge verdict (`nudge: idle/ACTIVE — reason` plus the distance to the next nudge), the block ledger and the compression history. Read-only; it never writes state.
- `/acp-prune compress <startSeq> <endSeq> <summary…>` — fold a range by hand. Same T1 range transaction and the same guards the model's `compress` tool enforces (protected rows, live checkpoint carriers are refused); you write the summary instead of the model.
- `/acp-prune decompress <blockId> [offset] [limit]` — read a folded block's original text back. Accepts `bN` and a block-id prefix; long dumps page and tell you how to continue. The model-side counterpart is the `recall` tool.
- `/acp-prune config [list | set <key> <value> | reset <key>|all]` — read and write the six hot-editable scalars (table below). Changes apply immediately, no restart; `reset` returns a key to its composition-row value.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `modelContextLimit` | auto-detected (fallback `128000`) | Context window used for the kernel's pressure decisions; an explicit value wins and skips detection. When omitted, the host session projection `contextPressure.contextWindow` is read first — the capacity disclosed for the **current real route** (a session that switched models follows automatically, no restart needed) — and the model API is probed only when the projection discloses no window; an explicit value also skips the output-reservation subtraction (the operator owns the denominator) (runtime-adjustable: `/acp-prune config`) |
| `autoModelContextLimit` | `true` | Resolve the real context window automatically: the host projection first (`windowFor` → `projectedContextWindow`, `src/window.ts`), then the model API probe (`agent.ctx.llm.resolveModelInfo`); both are skipped when `autoModelContextLimit: false`. On probe failure it falls back to the default, and the `/acp-prune` command shows the window source (the `acp_status` model tool carries no window info). A failed probe is surfaced in the host log and the `/acp-prune` panel (`restart to re-probe`) — the failure is cached like a success, so fixing the gateway requires a restart or an explicit `modelContextLimit` before the probe retries. On a successful probe the adapter's per-request output cap (`defaultMaxTokens` — the output reservation the provider guarantees at the end of the window) is SUBTRACTED, so every downstream pressure decision (nudge tiers, truncate, growth) measures usage against the SUSTAINABLE input budget (window − reservation): a 96K window with a 16K cap carries at most 80K of input, and the raw denominator understated usage by cap/window (≈17% there — and the ratio is far higher on short-window models, where the same cap is a quarter or more of the window). When the cap is undisclosed, the limit is explicit, or the probe fails, the raw-window behavior is kept; `/acp-prune status` shows the subtraction (raw − reservation). Changing `modelContextLimit`/`autoModelContextLimit` via `/acp-prune config` clears the window cache so the probe re-runs immediately |
| `hostPressureMode` | `detect` | Caps the pressure denominator at the HOST backend's real trigger line: `min(raw window × thresholdRatio, raw window − output reserve − headroomTokens)` — the arithmetic of the host's `compaction-basic` `resolveCompactSpec`. `detect` (default) reads the live realm's compaction provider instance: its resolved config is a plain property (`this.config`, not a `#`-private field), so the real `headroomTokens`/`thresholdRatio` and any exact provider/model `modelPolicies` override are readable; `mirror` skips the lookup and uses the host's documented defaults (65536 / 0.8 — an assumption, and the status panel says so); `off` restores window-minus-output-cap. No provider found (no basic, or that service is ACP itself) means no guessing — the previous behavior stands. **Read-only**: the host's compaction stays the fallback and the plugin never edits another bundle's row (AGENTS rule 8). An explicit `modelContextLimit` always wins. Measured case: a 262144-window route with no request-level output cap triggers the host at 196608 (75% of the window) while the old denominator was the raw 262144, so nudges fired at 30% real usage and the emergency line sat past the point where the host simply took the session. A ceiling below 10% of the raw window is refused as arithmetic nonsense and warned about. Composition-row only, not in the settings layer |
| `hostHeadroomTokens` | (unset) | Overrides the read / mirrored host `headroomTokens`. The host deep-freezes it in its own config, the plugin cannot write it, and there is no host-wide setting — this is the only way to tell us the host's value |
| `hostThresholdRatio` | (unset) | Overrides the read / mirrored host `thresholdRatio` (a fraction in (0, 1]) |
| `nudgeChangeFloorPct` | kernel default `0.10` | **The nudge line**: after a nudge was shown, the provider-billed prompt length must move (in either direction — growth or a fold's shrink) by `window × this fraction` before the next one. Before the first nudge the record is 0, so the delta is the current length and one nudge is certain (runtime-adjustable: `/acp-prune config`) |
| `nudgeMinFoldableTokens` | kernel default `49152` | **The benefit floor**: stay silent while the largest pending tier cannot reclaim this many tokens — the fold plus the model decision it costs (~1.5K of injected text) cannot repay less than that. An absolute amount rather than a window percentage, because the same fraction means very different things across windows (50% of a 1M window abandons two thirds of the session). `0` disables the floor; the emergency band ignores it. |
| `nudgeMaxContextLimitPct` | engine default `0.70` (kernel/pi default `0.75`) | Over-limit line: above this the nudge fires regardless of growth — deliberately below the host compaction-basic 80% auto-compaction line so the forced nudge fires first; an explicit value wins (a same-name key in `coreOverrides.nudge` outranks it — see below) (runtime-adjustable: `/acp-prune config`) |
| `nudgeEmergencyThresholdPct` | engine default `0.85` (kernel/pi default `0.95`) | Emergency nudge (bypasses the per-turn dedup, but is capped at 3 injections per user turn — issue #108) — lowered from `0.95`: at 95% the model has no room to act and the 80% auto-compaction line shadows it; an explicit value wins (a same-name key in `coreOverrides.nudge` outranks it — see below) (runtime-adjustable: `/acp-prune config`) |
| `foldFloorPct` | `0.15` | Share of the window that must stay **visible on the surface** after a fold (kept rows, the host's re-injected copy, block summaries and the new note all count), **clamped to 8K–16K tokens**. Below it ⇒ the range row is labelled `below floor` and both `condense` and an explicit range are refused (unless `force: true`; `force` bypasses only this floor, never the protected rows). Based on arXiv 2611.05306 Appendix D: open-weight models collapse at shallow working-set levels (Qwen 3 Coder Next 53.0→3.6); set `0` to turn the guard off. The 16K ceiling is exactly one KV block: a larger resident floor is paid on **every later request** (measured 16K → 69.9 tok/s, 127K → 58.1), while a smaller floor only means folding one more time per step, which is the dearer option in a long session; the fold frequency is a derived value, not measured. **The guard is skipped when the whole surface is smaller than the floor** — there is no room to keep anything then, and guarding it would refuse every compress in a short session. The ceiling is the single constant `KV_BLOCK_TOKENS` (exactly one KV block) and is deliberately not a knob either, because a knob invites tuning an unmeasured quantity (fold frequency). The model path enforces the floor and the automatic overflow path does not — a **deliberate asymmetry**: the automatic fold runs after the host already reported `CONTEXT_WINDOW_EXCEEDED`, where a shallow remainder is far better than a hard-rejected request, while the model path can still pick a larger span or read narrowly from files, so it would rather not fold at all |
| `preset` | — | (optional) Pick the nudge aggressiveness in one word: `preserve` / `relaxed` / `balanced` / `efficient` / `aggressive` (see “Presets” below). Fills ONLY the three nudge thresholds you did not set explicitly; precedence is explicit value > `preset` > engine default. An unknown name fails construction, and so does a merged window that ends up inverted (wrong `min` / `max` / `emergency` order). Does not touch any other knob (`modelContextLimit` / `autoNudge` / `prompts` / `coreOverrides`) (composition-only: not yet wired into `/acp-prune config` — a follow-up on issue #75) |
| `coreOverrides` | — | Any other kernel `Config` override (billion-context-pi's `coreOverrides` escape hatch). Merge order: kernel defaults → top-level pct knobs → `coreOverrides.nudge` lands last — same-name keys take its value (read-only: composition-row-only, not exposed through settings). **Units**: `compress.minCompressRange` counts **TOKENS** (fork #511 in this repo's own kernel, on main, not yet published under any tag; default `1250` — the token equivalent of the old 5000-character floor on latin text); if you overrode that key explicitly, re-derive it in tokens |
| `countTokens` | — | (optional) Inject a custom token counter `(text: string) => number`, replacing the kernel's default `defaultCountTokens` estimate. It only changes the estimate used for display and decisions — event pricing stays on the host's vocabulary (rule 12). It is a function, so it cannot be written in a YAML composition row: pass it when constructing the engine in code (`src/index.ts`, AGENTS.md §4b) |
| `autoTools` | `true` | Register the three model tools on `ctx.tools`; `false` also switches off the self-heal that re-registers them after the host rebuilds its registry (if `autoNudge` stays on, the nudge still points at tools that are not there — turn it off too) |
| `autoCommand` | `true` | Register the `/acp-prune` command on `ctx.commands`; `false` covers the self-heal as well |
| `autoNudge` | `true` | Inject the nudge into `agent/pre-step` (runtime-adjustable: `/acp-prune config`) |
| `maxOverflowRetries` | `1` | Budget for automatic recovery from a provider-confirmed context overflow (`CONTEXT_WINDOW_EXCEEDED`): the engine hides the largest eligible range with a marker summary it writes itself (no model call — the request was just rejected, so there is no model turn to write one; every original stays in the session log and `recall` finds it again), then answers the host's `agent/request-error` so the request is retried. The budget counts per request and resets once the model makes progress (an assistant message lands) or the agent goes idle; `0` disables the automatic action (the error surfaces unchanged). This is the **overflow** path's automatic action; the pressure side has one further degrade action — `emergencyFoldAfterTurns` folds by itself when reminders keep going unanswered — and otherwise stays nudge-only, the model decides (composition-only, not in the settings layer; rationale and trade-offs in [docs/overflow-recovery-design.md](docs/overflow-recovery-design.md)) |
| `emergencyFoldAfterTurns` | `3` | When the model sits at or above the emergency threshold for K consecutive USER TURNS without a successful `compress`, the engine folds the largest eligible range itself (also a marker summary it writes, no model call, at most once per session) instead of injecting yet another reminder — the nudge's range table is computed from the pre-fold surface, so appending it after a fold would hand the model stale seqs. It runs the same durable transaction and shadow pricing as the overflow recovery, but NOT through `agent/request-error`, so it never spends `maxOverflowRetries`; when nothing is eligible the protection is not burned, and a span that becomes foldable later in the same session can still be folded; `0` disables it (composition-only, not in the settings layer; see [docs/overflow-recovery-design.md](docs/overflow-recovery-design.md) §8) |
| `toolResultPruneChars` | `8192` | Character cap on ONE tool result before it enters the surface: past it the middle is replaced with the host's `TRUNCATED` marker, applied as a 1:1 in-place `replace` on that single node plus a `compaction/prune` shadow-price event in the host's token vocabulary (rule 12). Rows the host already spilled to a file are skipped — their bytes were never in the context, truncating them again is pure loss; `image`/`file` blocks never take the text branch; `0` disables the pass (composition-only, not in the settings layer) |
| `disableBasic` | `false` | (optional) With `true`, yields the root-plane composition row so ACP takes over the root `ctx.compaction`. The reach is deliberately narrow: a preset realm's basic is that realm's only `compaction` provider and `/compact` waits on it, so it is never touched (the wider version broke all four presets, live-verified 2026-11-27). Default is hands-off — the host's compaction stays the fallback; an unreachable loader or entry logs one warning and the plugin still mounts (composition-row-only, not in the settings layer; see INSTALL.md path C) |
| `settingsEnabled` | `true` (enabled when unset) | (optional) Disable the runtime-settings integration entirely (composition-row-only, deliberately NOT in the settings layer — the switch cannot turn itself off; with it off the composition-row `config:` stays the only effective channel) |
| `textOverrides` | — | (optional) Full replacement of any model-visible text by dotted id path: `<group>.<key>` → the complete replacement text (`ableTextIds()` lists every overridable id; `system.<key>` overrides a system-prompt value slot, `<tool>.<arg>` a tool-argument description). Orthogonal to `prompts` — that changes templates, this changes the values fed into them. Unknown ids and size anomalies print a one-time diagnostic (composition-row-only, not in the settings layer; see [docs/configurable-prompts-design.md](docs/configurable-prompts-design.md) R9) |
| `toolCallStyle` | `auto` | (optional) How the model REACHES the three tools: `auto` detects PTC / code mode each step from the host's assembled system prompt (the host's own marker constants, matched in the TS and Python SDK alike) and rewrites call shapes in place into `await tools.compress({…})`; `native` / `ptc` pin it when detection is ever wrong. In PTC mode a direct call neither errors nor produces a call (the markup lands as bare text), so the copy's shape is the only learnable signal (composition-row-only, not in the settings layer; see `src/ptc.ts` and "Fixed issues") |
| `nativeCompactLanguage` | `'off'` | (optional) Language of the host `compaction-basic` **fallback summary**. basic is kept mounted on purpose (it is the preset realm's only `compaction` provider, and `/compact` waits on it), and its instruction hard-requires English (`Write concise English engineering prose.` inside `COMPACTION_INSTRUCTION`), so every fallback summary comes out in English. `'zh'` swaps that instruction's body to Chinese upstream of `llm/stream`: section headings stay verbatim English (the host's prior-checkpoint merge rule keys on them, and checkpoints the host wrote must stay readable to a model that knows nothing about this plugin), and file paths, function names, identifiers, error text, numbers and commands also stay verbatim English. The rewrite happens at request construction, so replayed session prefixes stay byte-identical (the provider's hot cache keeps applying); `'off'` touches no request at all (composition-row only, never enters the settings layer; see `src/native-compact.ts`) |
| `prompts` | — | (optional) Custom prompt copy: per-slot overrides for nudge / range table / system prompt / tool descriptions (template + named placeholders, validated at construction; see “Custom prompt copy” above and [docs/configurable-prompts-design.md](docs/configurable-prompts-design.md)) |

## Presets

If you do not want to tune three percentages by hand, pick the nudge aggressiveness in one word — five tiers from “keep context as long as possible” to “compress early and often”:

| `preset` | change floor | max | emergency | Trade-off |
|---|---|---|---|---|
| `preserve` | 0.20 | 0.78 | 0.93 | Keep context as long as possible — nudge only close to the limit |
| `relaxed` | 0.15 | 0.75 | 0.90 | Light-touch compression — nudges a little earlier than preserve |
| `balanced` | 0.10 | 0.70 | 0.85 | Default balance — the same thresholds the plugin ships with (choosing this changes nothing) |
| `efficient` | 0.08 | 0.60 | 0.78 | Trim more often — favors low token usage over keeping full history |
| `aggressive` | 0.05 | 0.50 | 0.70 | Lean context — compresses early and frequently |

- **Fills only what you left unset**: `preset` fills ONLY the `nudge*ContextLimitPct` values you did not set explicitly; if you set both a `preset` and one of those thresholds, your explicit value wins (precedence: explicit > preset > default).
- **Presets reach the runtime settings layer too**: the threshold values a composed preset fills are registered as the settings layer's `base` — `/acp-prune config list` attributes them to `source: base`, and `/acp-prune config reset <key>` returns them to the **preset value**, not the engine default (a runtime reset restores what the composition chose). Without a preset, nothing changes.
- **No other knob is touched**: `modelContextLimit`, `autoNudge`, `prompts`, and `coreOverrides` are unaffected; `coreOverrides.nudge` still lands last and its same-name keys outrank everything.
- **See the active tier**: `/acp-prune status` prints the effective `preset` and the three thresholds **actually in force** — the line mirrors `kernelConfigFor`'s merge order, so any explicit override you made on top of the preset AND any same-name key in `coreOverrides.nudge` are shown as they really apply.
- **A typo fails loudly**: an unknown name throws at engine construction and lists the valid tiers (the same fail-fast contract as custom prompt templates) — it never silently falls back to the defaults. The bundle row itself carries no `config`, so a `preset` can only come from your own same-id `compaction-acp` row; if that row fails to construct, the profile stays down until you fix it (intended fail-fast, not a defect).
- **Runtime hot-swap**: presets are set at composition time today (install / `cordis.patch.yml`); once #75's settings.yaml hot-reload lands they can be changed from `/acp-prune config`. This PR makes them available at the composition layer first.
**Two knobs deliberately left out**: the original request also named `protectedLastMessages` (≈ kernel `preserveRecentMessages`), which is not a first-class engine knob here. `growthRatio` was DELETED from the kernel — `resolveAdaptiveGrowth` clamped it between `growthFloor`/`growthCap` into a constant (measured 50000 across four window sizes), and window relativity is now expressed directly by `nudgeChangeFloorPct`. Configuring either key in `coreOverrides` has no effect.
 **An inverted window is rejected**: if merging with explicit thresholds produces `min > max`, `max > emergency` or `min > emergency` (e.g. `preset: 'preserve'` with `nudgeMaxContextLimitPct: 0.5`), the engine throws at construction and lists the three values. The kernel only warns about such a config, so this check is added by the engine in `resolveAcpConfig`.
 **`max` is the value that races the host's 80% line**: each tier's onset is decided by `max`; the `preserve` / `relaxed` emergency values (0.93 / 0.90) sit above the host compaction-basic 80% line and act only as a label upgrade past it, so they are never reached when the host compacts first.
 **Two occupancy lines**: `max` is the OVER-LIMIT line (`usage ≥ max` ⇒ nudged regardless of delta, label `OVER-LIMIT`), `emergency` is the EMERGENCY line (`usage ≥ emergency` ⇒ nudged every step inside the band, label `EMERGENCY`, immune to delta and `min`); the five tiers differ mainly in these two lines, while `change floor` only decides how much movement is needed between reminders. An occupancy percentage is still not a need signal — it appears only on these two lines. The T2/T3 **block-count triggers** default to **1000/2000** blocks (`tiers.tier2Trigger` / `tier3Trigger`; the engine never overrides `tiers`), so the block-count path is dead in practice and T2/T3 nudges arrive only through the quality path.

## Fixed issues

> Each item below is a real failure this project ran into (every entry below was a real failure; the version in a heading is the tag that shipped the fix — entries with no tag number, or dated after 2026-11-15, live only on main and are not published under any tag. The later entries here come from live-session measurements (an argument-gate mismatch read out of session logs) and from a config key README had documented long before the engine actually wired it (`foldFloorPct`).)

### Long sessions hitting the kernel's ref cap: `ref capacity exhausted: cannot allocate beyond m99999` (fixed)

After an extremely long session (tens of thousands of message-level events), a whole turn can fail outright:

```text
ref capacity exhausted: cannot allocate beyond m99999
```

This is the compression kernel’s (our own `src/kernel/`, derived from the upstream acp-kernel) 5-digit ref space (`m00001`–`m99999`) being exhausted by the CUMULATIVE number of messages ever seen — ref numbers are never reused within a session (#176's slot recycling was reverted by #191 because reused refs let stale tags in summary text silently point at another message; #191 established the invariant), so it is unrelated to current context size. Back then it was confirmed on kernel 0.0.29, on the version pinned here at the time (0.0.63) and on the then-latest npm release (0.0.98) — every line carried `const MAX_INDEX = 99999`. **Fixed in acp-kernel 0.0.101**: the constant measured `99999` → `9999999` across the two `dist/index.js` builds. This repo raised its pin to that version at v0.2.27 — **upgrade to v0.2.27 or later and the cap is gone; existing sessions keep working**. The kernel has since been vendored into `src/kernel/` (commit `4c5fdaa`) and the dependency deleted, so every build from here carries the 7-digit ref space — there is no pin left to raise and no upgrade step to take.

### Every call answered `unknown tool` in the first steps of a resumed session (fixed in v0.2.29)

When an interrupted agent loop was resumed, the first steps ran with a tool surface that had no `compress` / `recall` / `acp_status`, so every model call came back `unknown tool`; it healed itself only once a fresh plugin instance mounted (measured: a 2-step gap). Cause: `tools.register()` is a host `layers.effect(ctx, …)` call — the contribution lives on the REGISTRY INSTANCE that received it. When the host rebuilds an agent realm the registry is replaced by an empty instance while this plugin instance stays mounted, and the activation-time `done` guard forbids a second attempt. `agent/pre-step` now verifies the step's own surface (`tools.get(name, agent)` AND the global view both empty = really gone) and re-registers in the same step. A scope-local `tools.restrict()` mask is not mistaken for a lost registration, so nothing is re-inserted every step. Implementation `src/registration.ts`, regression `tests/registration-heal.test.ts`.

### `compress` no longer rejects boundaries given in reverse order (v0.2.29)

`startSeq > endSeq` is a model slip, not an illegal span — the same content with the edges swapped is what the caller meant. Measured: 8 `reversed range` rejections inside one live window, each one burning a retry turn. The tool and `/acp-prune compress` now swap the edges and say so (`seqs X..Y were reversed — swapped to Y..X`); `resolveSurfaceRange` keeps its `start ≤ end` invariant. Regression `tests/tools.test.ts`.

### `compress` emitted raw text and did nothing in PTC (code) mode (fixed in v0.2.30)

With a PTC executor mounted, the host collapses the tool surface to ONE bus: `run_code` is the only directly callable tool, and everything else is reachable only through the SDK inside a `run_code` program (`await tools.compress({ … })`). Our prompt copy is written in direct-call shape, so the model copied it into a direct `compress` call — and the engine parsed the unknown function name as plain TEXT: no `tool/call` event, no error result, nothing to learn from (measured: the leaked markup sat in a lone `text` block and the model concluded on its own that compression was broken and stopped trying; the session's other 75 PTC dispatches all succeeded, so the bus was fine — only our path was broken). Now: the mode is detected from the host's own constants (`is the only tool you can call directly`, `## Writing code for run_code`, matching in the TS and Python SDK alike), every model-visible call shape is REWRITTEN in place into the SDK form (not appended — every byte is billed on every request), `agent/pre-step` resolves the mode and, on a flip, disposes then re-registers the tools and the system-prompt section (`register()` / `section()` each return their own disposer, so a flip replaces instead of stacking a layer), and a detected leak gets one correction line on the next nudge (≤3 per session). Native copy stays byte-identical. Pin it with `toolCallStyle: auto|native|ptc`. Implementation `src/ptc.ts`, regression `tests/prompts-ptc.test.ts`.

### A finished code-mode fold left its whole call row resident (fixed)

In PTC / code mode every `compress` runs inside a `run_code` program, and the only durable call row on the log is that one `run_code` line: it carries the model's whole program, its arguments and the echoed result. The hiding rule used to ask only "is this row a compress?", so after every fold those bytes stayed on the surface and cancelled out a large share of what was reclaimed. Measured across 75 local sessions: of the 154 `run_code` blocks that call `tools.compress`, **114 (74%) call nothing else**, and those blocks together hold 323,524 characters that should have gone away with the fold. The rule is now two-state (`isCompressExclusiveRunCode`, `src/region.ts`): a program that reaches only `tools.compress` / `acp.compress` → its call row hides together with its result, and the model still sees the fold result text; a program that also calls another tool, or cannot be read at all (invalid JSON, no `code` field, a fake call inside a comment) → the row stays verbatim. A third option (keep the row but stub its arguments) was ruled out by the same census: it buys about 20K extra characters and would require AST parsing plus non-overlapping-offset validation. The second half of this fix: the host's estimator prices a `tool-call` block from `arguments.length`, but the host logs the executor's arguments as a PARSED OBJECT, so that read is `undefined`, the whole message price becomes `NaN`, and `dsh-session` rejects the `compaction/prune` event that follows with `non-JSON-serializable` — the fold died inside its own transaction and that pair stayed on the surface forever. Pricing now normalizes that field into the wire shape the estimator reads (the same JSON text the provider received), still a host-vocabulary number and never `defaultCountTokens` (rule 12); anything that still cannot be read as a finite number claims 0, and a meter node poisoned by the same `NaN` counts as a sequence the meter did not answer for, falling through to the host estimator. Regressions `tests/ptc-pair-hiding.test.ts` (PTC-HIDE-5..8) and `tests/shadow-price.test.ts`.

### `ready` was a cross-barrier pending sum, not a foldable volume (fixed)

Measured live: `ready: T1 816957` printed over a 98K-token visible surface. The kernel sums pending tokens across EVERY compressible fragment, while the barriers — the newest injected copy of each scope, the newest skill catalog, checkpoint carriers, the active user turn — chop the area into runs under the election minimum, and the widest candidate would strand the working set below the floor. A model that folds against that figure is always refused, and files the plugin as "room available, refuses to compress". `acp_status` now appends one `Actionable fold volume` line: it walks the surface with the SAME guard set and the SAME pricing function and reports what ONE compliant `condense` can actually take (at or above the election minimum, net-positive after the host's re-injection, and still above the working-set floor once that re-injection is added back), plus how many of the N candidate runs clear the gates. Read-only by construction — it never calls `buildCompressibleSeqRanges`, whose orphan strip appends durable prune events. Implemented as `actionableFoldVolume()` (src/region.ts), pinned by `tests/actionable-volume.test.ts` (AV-1..AV-4).

### The fold price charged the re-prefill side only — not the copies the host puts back (fixed)

After a `surfaceOp: replace` the host re-injects the CURRENT copy of every identity (one instruction baseline, one skill catalog), and that copy lands AFTER the rewrite point: it must be paid once in the fold price and it is NOT a saving. Measured live, a batch quoted `re-prefill ~49,341t / folded ~71,244t` of which 65,577t were injected rows, and the next request billed 116,731t uncached. `foldSpanPricing()` (src/region.ts) is now the ONLY fold price — `foldCost = suffix[end+1] + reinject`, `netSaving = folded − reinject` — read by all four condense geometries, the batch plan and both result lines, with payback divided by the net saving — it now only ORDERS the nudge range rows, because the price itself is no longer printed there (see docs/fold-quote-staleness.md). Re-injection is charged per identity against the copy the host treats as current, so folding a SUPERSEDED injected copy costs nothing (`tests/reinject-allowance.test.ts` RA-5..RA-7).

### A durable shrink left the nudge owing a debt; a second backend's folds counted as still-foldable (fixed)

Pacing keeps ONE record: `state.nudge.lastNudgeShownTokens` — the prompt length the provider billed at the last injected nudge. Every provider response computes `delta = current length − record`, and a nudge fires when `|delta| ≥ the change line` (`window × nudgeChangeFloorPct`, default 10%, configurable); the record then moves to the current length. Growth and shrink count equally: a fold that drops the billed figure by 55K reads `-55K since last nudge`. The old one-way growth gate was necessarily silent right after a fold — the exact moment the model needs to decide whether to keep folding — and on the live host (0.2.3, ceiling 196608) a session pinned there reported `+0K since last nudge` step after step. The only edge case is the first turn: the record is 0, so the delta IS the current length and one nudge is certain — no first-sight gate needed. The one exception to the movement gate is the emergency line: inside `nudgeEmergencyThresholdPct` the nudge fires on EVERY step, because silence near the ceiling is the failure. Deleted along the way: `resolveAdaptiveGrowth` (three keys clamped each other into a constant 50000, so every window got the same floor), the `minGrowthFloor` / `minGrowthRatio` / `minGrowthFloorWindowRatio` anti-thrash stack, `minPressureBenefitTokens` (it read "the largest single foldable gap" as the benefit, so a surface chopped by 217 fold barriers silenced the kernel at 84% occupancy), `firstSightMassReady`, per-tier cadence (`lastShownByTier`), and `reanchorNudgeState`. `minContextLimitPct` no longer exists: an occupancy percentage was never a need signal, it was only ever used as a floor for the gate. The list fed to the kernel (`engineLogMessages`) still excludes rows shadowed by `native` ledger entries (a foreign block carries no kernel ref, so counting its hidden bytes as compressible was fake — `ready: T1 816957`); our own shadowed originals stay, so T2/T3 distillation anchors and `recall` still searches the full log. The prompt slot is `nudge.change` (`{change}`) with no alias, so a stale id surfaces as unknown in `acp_status`. Pinned by `tests/nudge.test.ts` (F1–F5) and `tests/native-backend.test.ts` (NB-7..NB-9).

**Only the provider's bill is a real number; everything else is an estimate.** `resolveTokenCount` now returns the newest `assistant/message` usage verbatim (input + cacheRead + cacheWrite) as its first priority — nothing added, nothing converted. The nudge renders in the pre-step, before the next request exists, so the figure is naturally one step behind, and that lag is honest: the number IS the last request. The behavior after a fold follows from the caliber: between the two bills the figure rests on the pre-fold bill and does not move (delta 0, the pacing gate stays quiet, no false trigger during the freeze), the compress tool's own result already told the model what the fold reclaimed, and the next bill moves the figure to the folded reality in one step. The two earlier failures were both mixed arithmetic: bill plus a local surface movement printed a fold as GROWTH (session e5e60ad5, 2026-11-30), and the post-fold caliber conversion printed a total smaller than its own breakdown (`Context: 92,656t` against parts summing to 112.8K). Mixing is banned outright. Regression: `tests/usage-pair.test.ts`.

**The emergency line skips one step inside the freeze window.** Under the pure-bill caliber, a pre-fold bill above the emergency line (kernel default 95%) keeps being read every step between the fold and the next bill — and the emergency gate judges the absolute figure, so it would order the model to repeat the fold it just performed (which the compress tool would refuse as already-folded). The render path now skips the emergency nudge while the newest bill is older than the re-pointed anchor: a stale bill cannot produce a NEW emergency, it can only repeat the one being handled; the next real bill re-opens the band honestly. Regression: `tests/nudge.test.ts` (F4-freeze).

### The figures the model read were in two calibers (fixed)

Range rows were `defaultCountTokens` estimates while `live`/`peak`/`window` are provider-billed counts — two different "tokens" in one sentence — and the refusal copy printed the LOCAL floor next to converted rows. Every MODEL-facing figure now converts by the same `billedRatioOf` and carries a caliber label: `local-est` with no paired sample (never a guessed haircut), `provider-est (×N)` once a pair exists. Gates and geometry stay local; only the printed number converts, so a printed live and a printed floor satisfy the same inequality the gate applies. The overflow projection keeps its own inflation and is never multiplied by the print-side ratio (measured: inflating the fixed overhead a second time refused the one fold that could save the request). Pinned by `tests/caliber.test.ts` (CL-1..CL-5).

### The fold floor compared only the real rows — a summary-heavy surface read as empty (reverted 2026-11-29)

What the floor compares is now the **whole visible surface** (`liveAfter = total − folded + reinject + note`). It used to count only rows `classifySurfaceEvent` calls `real`, excluding injected copies, the skill catalog and block summaries on both sides. That looked principled (a 20–65K catalog must not satisfy a floor meant to protect real conversation, arXiv 2611.05306 Appendix D) but the failure it produced was worse: on a long session the real conversation is *already* folded away by earlier folds, so the surviving `real` rows sit far below the floor while the prompt is stuffed with summaries nobody can fold again. Every ordinary span then read `below floor`, `Actionable fold volume` printed `0t`, and the only shape left open was the cross-barrier distillation — the OLDEST possible rewrite point, measured at 13,416t reclaimed against a 127,253t cold re-prefill (2026-11-29). A fold only removes what the model can no longer read; everything that stays visible still occupies every later request, so the honest denominator is everything that stays visible. `workingSetTokens` / `workingSetSuffixTokens` remain as a **diagnostic** of how much of that is real conversation — they gate nothing. Refusal copy says `~N tokens stay on the surface (kept rows, re-injected copy and the note included)`. Pinned by `tests/actionable-volume.test.ts` (AV-5), `tests/fold-floor.test.ts`, `tests/condense-election.test.ts`.

### The host's compaction was framed as something to replace, not as the default fallback (fixed)

The bundle patch used to carry `- id: compaction-basic disabled: true`, which reads as "the plugin replaces the host's compaction". It was neither the policy nor the thing that decides ownership: one realm can host exactly one provider of `ctx.compaction` (a second `provide()` throws and disposes that fiber), the root-plane handoff is an engine runtime act you can opt into (`disableBasic`, default off), and `dsh-web-app`'s own bundle patch disables the root row already. The real fallback has been living in the preset realm the whole time — a realm with `isolate: { compaction: true }` has basic as its ONLY provider, so every preset agent's automatic pressure compaction and `/compact` are the host's (live: a native fold removed 111,730t from the surface). The division is now stated as a contract: the host's compaction is the DEFAULT FALLBACK, ACP is the earlier and cheaper path (a nudge plus a model-written summary costs ZERO extra LLM calls, thresholds deliberately below the host's `thresholdRatio 0.8` line), and when the plugin path cannot act (`agent/request-error` answered with `next()`: nothing eligible, budget spent, or a fold that still cannot fit) the waterfall reaches basic. The row is deleted; `tests/bundle-patch.test.ts` now pins "the patch disables no composition row and must declare DEFAULT FALLBACK + the runtime handoff still exists".

**Neither compression nor a restart recovers it**: this plugin feeds the FULL LOG (including everything shadowed by summaries) to the kernel on every turn (T2/T3 distillation requires the complete log, not just the visible surface — see the comment on `allLogMessages` in src/messages.ts), and the FIRST node of the kernel pipeline is `assign-refs`, which numbers every message in that log before any compression decision. So:

- **compression cannot help**: the throw happens before any compression decision, and the `compress` tool itself goes through the same path;
- **restarting dsh cannot help either**: kernel state is pure in-memory and never persisted, so after a restart the very first turn must renumber the ENTIRE log from scratch — if the log already holds more than ~100k message-level events, it hits the cap again immediately.

On kernels before 0.0.101, **"a log above ~100k message-level events = the session is permanently unusable under ACP" was a hard wall** for this plugin. The proper fix is widening the ref space from 5 to 7 digits: requested in [acp-kernel#483](https://github.com/ranxianglei/acp-kernel/issues/483) and released in **0.0.101** (tracked in [docs/upstream-tracker.md](docs/upstream-tracker.md); issue [#187](https://github.com/Tyan66666/billion-context-dsh/issues/187) is now resolved).

**What to do**:

1. **Upgrade to the current release** — the kernel was vendored into this repo in commit `4c5fdaa`, so every build carries the 7-digit ref space and there is no pin left to raise. The cap no longer triggers and the **existing session stays usable**, no need to start over.
2. Only if you are still on a build older than v0.2.27: **fall back to rule-based compaction** — disable `compaction-acp` and enable the host's built-in `compaction-basic` in your profile, which bypasses the code path (the session itself stays usable); or **start a fresh session** — carry over what you need manually; the new session's ref count starts from zero and the wall only returns when its own log approaches ~100k events.

### A malformed `compress` call died at the host's argument gate, where the plugin's repair code could never run (fixed)

The host validates every model-issued call against the parameter sheet BEFORE the tool runs (`validateArgs` in `@deepseek-ai/dsh-tools`), so a rejected shape answers `invalid arguments: …` without the plugin's handler ever seeing it. Measured over 75 live sessions: 22 of 742 `compress` calls died at that gate (2.96%), 8 of them with `"condense" must be an object` — upstream had parsed the call markup into text carrying `<parameter=summary>`, so `condense` arrived as that text instead of an object. The repair that reads such shapes back (`coerceCompressShape`) already existed but could never execute on this path, so the model paid a fresh ~900-token handoff note every time. The sheet now declares what is tolerated: `content` may be an array, a single range object, or that list as JSON text, and `condense` may be an object or a plain-text note (leaked `<parameter=…>` markup is read back out there). Genuinely wrong shapes are still refused, and now named field by field by the handler (`validateContentItems` / `validateCondenseShape`, keeping copy like `missing required property "content[0].summary"`). What widened is only which shapes reach the handler, not what gets refused. Regression: `tests/compress-shape-gate.test.ts`, run against the host's real compiler and validator rather than a mock.

### The `foldFloorPct` composition key README promised never reached the engine (fixed)

`foldPricingFor` in `src/config.ts` had been reading `input.foldFloorPct` all along, and README's config table documented the key with its `0.15` default and "set `0` to turn the guard off" — but the engine never put the composition-row value into the tool environment, so `config: { foldFloorPct: … }` was silently ignored and the floor stayed at the default. A key like this fails no test and reports no error; the operator simply believes they changed something. `AcpConfig` now declares the key (documented as a PRICING input, deliberately outside the hot-editable settings layer: it appears in numbers already shown to the model, so changing it mid-session would make the tool contradict its own earlier quotes), `resolveAcpConfig` requires a finite number in 0–1 — a string or `NaN` would make every floor comparison `NaN` and the guard would stop refusing anything, so it fails at construction instead of being quietly clamped — and the value then reaches the environment. Pinned by `tests/config-fold-floor.test.ts` (mounts the engine on a real cordis root, reads `engine.env`, feeds `foldPricingFor`: `0.3` clamps to 16384, `0` disables, unset keeps the default). `tests/docs-config-table.test.ts` was added at the same time: both README config tables must equal the `AcpConfig` key set plus the kernel `*Config` keys, and match each other across languages — that check is exactly what caught this key.

## Development

```bash
npm install
npm run typecheck   # strict TS
npm test            # node --import tsx --test tests/*.test.ts tests/kernel-upstream/*.test.ts
npm run build       # tsup bundle (inlines acp-kernel) + .d.ts
npm run test:e2e   # end-to-end host regression: real agent loop + scripted fake LLM (see below)
```

The end-to-end regression suite (`scripts/e2e/`) assembles the real DSH host in-process (cordis + agent-loop + the DeepSeek adapter), points it at a scripted fake LLM server, mounts this engine as the compaction backend, and asserts the persisted event log: compaction start/end pairing, the durable replace node, strict tool-call/result pairing, and the nudge injection rhythm — plus the request bodies the fake LLM **actually received** (wire-level prompt-cache byte-stability: envelope, `tools` array, leading message, and append-only turns for scenarios without compaction). Since issue #183, every scenario runs on the **real JSONL persistence writer** (`JsonlSessionPersistence`, sessions landing on disk under a fresh temp root per run): the runner decodes each scenario's on-disk file through a fresh read-only handle — lossless round-trip, replayed surface equal to the live one, zero retired source shapes — so admission-level defects that only surface during durable encoding can no longer sail through a fully green suite (the #163/#181 class of blind spot). Background and trade-offs: [docs/e2e-harness-design.md](docs/e2e-harness-design.md) (issues #120/#183).

A unit-level durable-row admission net (`tests/durable-admission.test.ts`, issue #183) additionally round-trips every persisted row shape the engine writes through the real released JSONL storage (append → read back → row-by-row comparison, plus negative controls), pinning that every row we write encodes and reads back under the writers our declared peer range ships.

`dist/index.js` is self-contained except for the `@deepseek-ai/*` seam packages, which the hosting deployment provides.

## Architecture

(excerpt — the full module map lives in [AGENTS.md](AGENTS.md) §2, which is the authority)

```
src/
├── index.ts        # AcpCompactionEngine (CompactionEngine backend) + wiring
├── messages.ts     # M1: session events ↔ acp-kernel CoreMessage projection
├── state.ts        # M2: per-session kernel state
├── region.ts       # M5: durable region transaction + log-rebuilt block ledger
├── block-ledger.ts # M5 support: tier/lineage fields encoded inside compaction/summary rawOutput, never top-level (issue #141)
├── tools.ts        # M3: compress / recall / acp_status
├── nudge.ts        # M4: kernel pressure decision → injected advisory nudge
├── system-prompt.ts# M4: one-time ACP guidance section (keeps nudges short)
├── config.ts       # kernel config assembly (thresholds + coreOverrides)
├── window.ts       # auto context-window detection (session projection first, LLM runtime probe fallback, default 128000) + output-reservation probe (defaultMaxTokens, subtracted in windowFor)
└── commands.ts     # M4: /acp-prune slash command
```

## License

MIT
