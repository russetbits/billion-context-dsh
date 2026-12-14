/**
 * billion-context-dsh — Active Context Pruning (ACP) for the DeepSeek Harness,
 * delivered as a `CompactionEngine` backend.
 *
 * The model decides when and what to compress (pure ACP semantics):
 *  - the `compress` tool durably shadows a surface range with the model-written
 *    summary (no second LLM summarization call — the ACP cost win);
 *  - the original events stay in the append-only session log, so `recall`
 *    (its search form and its read form) and replay always work;
 *  - refs are surface seqs carried by the injected nudge's range table (DSH
 *    has no in-memory message rewrite hook — see docs/dsh-porting-verification.md);
 *  - automatic policy never summarizes by itself: it nudges the model.
 *
 * Mount it wherever a compaction backend is expected:
 *
 * ```yaml
 * - id: compaction-billion-context
 *   name: 'billion-context-dsh'
 *   config:
 *     modelContextLimit: 128000
 * ```
 *
 * The package registers `ctx.compaction` plus the four model tools and the
 * `/acp-prune` command when the hosting composition provides `ctx.tools` /
 * `ctx.commands`.
 * @module billion-context-dsh
 */
import type { Context } from '@deepseek-ai/cordis';
import { CompactionEngine, type CompactionAgentContext, type CompactionResult, type CompactionTrigger, type ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction';
import { type CompressionCore } from './kernel/index.ts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CommandId } from '@deepseek-ai/dsh-commands/brand';
import { AcpStateStore } from './state.ts';
import { type ToolEnvironment } from './tools.ts';
import { type AcpPrompts, type ResolvedPrompts, type TextOverrides } from './prompts.ts';
import { type AcpWindow } from './window.ts';
import { type HostPressureMode } from './host-pressure.ts';
import { type ToolCallStyle } from './ptc.ts';
import { type SettingsCommandSurface } from './settings.ts';
import { type PresetName } from './presets.ts';
export { AcpStateStore } from './state.ts';
export { kernelConfigFor, type KernelConfigInput } from './config.ts';
export { PRESETS, PRESET_NAMES, isPresetName, resolvePreset, type NudgePreset, type PresetName, } from './presets.ts';
export { ACP_SYSTEM_PROMPT, ACP_SYSTEM_PROMPT_ORDER } from './system-prompt.ts';
export { DEFAULT_PROMPTS, DEFAULT_RESOLVED, applyTextOverrides, ableTextIds, renderSystemPrompt, renderTemplate, resolvePrompts, textById, textOverrideWarningLines, type TextOverrideReport, type TextOverrides, type AcpPrompts, type NudgePrompts, type PromptInput, type PromptOverride, type RangeTablePrompts, type ResolvedPrompts, type ToolPrompts, } from './prompts.ts';
export { makeTools, type ToolEnvironment } from './tools.ts';
export { acpCommand } from './commands.ts';
export { buildNudge, resolveTokenCount, EMERGENCY_NUDGE_MAX_PER_TURN, type NudgeEnvironment, type NudgeGate, type NudgeOutcome } from './nudge.ts';
export { DEFAULT_CONTEXT_WINDOW, detectContextWindow, projectedContextWindow, windowSourceLabel, type AcpWindow, } from './window.ts';
export { AlreadyCompressedRangeError, rebuildBlockLedger, resolveSurfaceRange, runCompactionTransaction, shadowedSeqsOf, findOpenTurn, assertNoActiveCompaction, blockRegistry, blockRefForSummarySeq, compactionIdsOfKernelBlocks, summarySeqOfKernelBlock, expandShadowedSeqs, hideCompressToolPair, stripOrphanedSurfaceToolMessages, type AcpBlockLedgerEntry, type CompactionTransactionInput, type ResolvedSurfaceRange, } from './region.ts';
export { eventsToCoreMessages, projectEvent, surfaceEventsOf, extractEventText } from './messages.ts';
export { ACP_SETTINGS_NAMESPACE, AcpPluginConfigSchema, AcpSettingsSchema, describeSettingsChange, filterSettingsEntry, isVolatileRef, liveSettingsFromRefs, makeSettingsCommandSurface, parseSettingValue, resolveAcpSettings, SETTINGS_KEYS, SETTING_DEFAULTS, unwrapVolatile, VOLATILE_WRITE, type AcpSettings, type AcpSettingsDescriptor, type AcpSettingsInput, type AcpSettingsService, type LegacySettingsService, type SettingsChangeEffect, type SettingsCommandSurface, type SettingsKey, } from './settings.ts';
/**
 * The slice of the cordis loader this plugin touches. The base
 * `@deepseek-ai/cordis` types do not declare a `loader` field — the loader
 * package extends the context at runtime and provides the service itself
 * (`cordis-plugin-loader/lib/index.js`, `ctx.reflect.provide("loader", …)`).
 * A module augmentation would make the loader a compile-time dependency of a
 * plugin whose peer set does not include it, so the service is reached through
 * one structural assertion in `disableBasicOnce` instead.
 */
export interface LoaderEntryLike {
    /**
     * The loader's TREE path (`parent:child`). A root-plane composition row has NO
     * separator, so this is what distinguishes a row the profile patch owns from an
     * entry a preset mounted inside its own `EntryTree` — see `disableBasicOnce`.
     */
    id?: string;
    options?: {
        id?: string;
    };
    update(options: Record<string, unknown>): Promise<unknown> | unknown;
}
export interface LoaderLike {
    entries(): Iterable<LoaderEntryLike>;
}
export interface AcpConfig {
    /**
     * The context window used for pressure decisions, in tokens. When omitted,
     * `autoModelContextLimit` (default true) resolves it automatically: the live
     * host session projection (`contextPressure.contextWindow`) is preferred,
     * then the model's real window is probed via
     * `agent.ctx.llm.resolveModelInfo(provider, model)`; an explicit value
     * always wins and disables both.
     */
    readonly modelContextLimit?: number;
    /** Auto-resolve the real context window: host session projection first, then the LLM runtime probe. Default true. */
    readonly autoModelContextLimit: boolean;
    /**
     * How ACP's pressure denominator relates to the HOST backend's own trigger
     * line. `detect` (default) reads the live realm's compaction provider and
     * caps the denominator at the host's trigger — the host is the fallback that
     * actually takes the session, so pressure must never look healthier than it
     * sees. `mirror` skips the lookup and uses the host's documented defaults
     * (for hosts whose provider is unreachable but known to run). `off` keeps the
     * window-minus-output-cap behavior.
     *
     * An explicit `modelContextLimit` always wins over all three: the operator
     * owns that denominator.
     */
    readonly hostPressureMode: HostPressureMode;
    /** Override the host backend's `headroomTokens` when the read value or the mirror is wrong. */
    readonly hostHeadroomTokens?: number;
    /** Override the host backend's `thresholdRatio` (a fraction in (0, 1]). */
    readonly hostThresholdRatio?: number;
    /** Nudge window lower bound (usage fraction; validation only — the growth-driven trigger has no percentage floor). Kernel default 0.45 — same as billion-context-pi. */
    readonly nudgeChangeFloorPct?: number;
    /**
     * Silence a nudge whose largest pending tier cannot reclaim this many tokens.
     * Kernel default 49,152; `0` disables the floor.
     *
     * This exists because a nudge's value is the amount it can actually free, not
     * the percentage of the window that is full: on a 1M window a 50%-of-window
     * silence line abandons two thirds of the usable session, while on a 128K one
     * the same line is about right. An amount of reclaimable context reads the
     * same at every window size.
     */
    readonly nudgeMinFoldableTokens?: number;
    /**
     * Nudge window upper bound — over-limit guarantee line: above this the
     * kernel injects a nudge regardless of growth or cadence. Engine default
     * 0.70 (deliberately BELOW the kernel/billion-context-pi default 0.75 and
     * the host compaction-basic auto-compaction line 0.80, so the forced nudge
     * always fires first); an explicit value wins over this default — a
     * same-name key in `coreOverrides.nudge` wins over both (it merges last).
     */
    readonly nudgeMaxContextLimitPct?: number;
    /**
     * Emergency nudge threshold (bypasses the per-turn dedup, but is capped at
     * EMERGENCY_NUDGE_MAX_PER_TURN = 3 injections per user turn — issue #108).
     * Engine default 0.85 (down from the kernel/billion-context-pi default 0.95:
     * 95% leaves the model no room to act before the API rejects, and the host's
     * 80% compaction-basic line shadows it in standard/code/cordis modes).
     */
    readonly nudgeEmergencyThresholdPct?: number;
    /**
     * Named bundle for the three nudge thresholds — how eagerly the model is
     * asked to compress, in one word. One of 'preserve' | 'relaxed' | 'balanced'
     * | 'efficient' | 'aggressive' (see src/presets.ts). It fills ONLY the nudge
     * thresholds you did not set explicitly, so precedence is explicit value >
     * preset > engine default and a partial override on top of a preset still
     * wins. An unknown name fails engine construction (fail-fast). No effect on
     * any other knob (`modelContextLimit`, `autoNudge`, prompts, coreOverrides).
     * An unknown name fails construction, and so does a merged window that ends up
     * inverted (min > max, max > emergency or min > emergency — the kernel itself
     * only warns about that, see `assertNudgeThresholdOrder`).
     */
    readonly preset?: PresetName;
    /**
     * Any other kernel Config override (billion-context-pi's `coreOverrides`
     * escape hatch). Merge order per section: kernel defaults → the engine pct
     * knobs above → these keys land LAST, so a same-name key here wins.
     */
    readonly coreOverrides?: Partial<import('./kernel/index.ts').Config>;
    /**
     * Custom token-count function for the kernel's internal estimation.
     * Defaults to the kernel's `defaultCountTokens` (CJK: 1 char = 1 token,
     * other: 4 chars = 1 token — aligns with billion-context-pi).
     * Can be overridden for provider-specific tokenization, e.g. DeepSeek's
     * official coefficient: 1 CJK char ≈ 0.6 tokens, 1 other char ≈ 0.3 tokens.
     * Only affects the kernel's internal estimation (compressible range sizing,
     * nudge text, growth branch pending); the `projectedTokens` reading from
     * `sessionProjections` (used for nudge pressure decisions and acp_status)
     * is provider-anchored and unaffected by this function.
     */
    readonly countTokens?: (text: string) => number;
    /**
     * Working-set floor as a fraction of the effective window: a fold that leaves less
     * than this stays flagged in the nudge range table and is refused by `condense` and
     * by an explicit `content` range unless `force: true`. Composition-row key ONLY —
     * deliberately not one of the six hot settings keys, because it is a PRICING input
     * that appears in numbers already shown to the model (range-row fold costs, the
     * `below floor` marks, the elected-span refusal); hot-editing it would make the tool
     * contradict its own earlier quotes. Absent ⇒ the engine default
     * `DEFAULT_FOLD_FLOOR_PCT` (0.15, clamped to 8K–16K); `0` disables the guard.
     */
    readonly foldFloorPct?: number;
    /** Register the four model tools on `ctx.tools`. Default true. */
    readonly autoTools: boolean;
    /** Register the `/acp-prune` command on `ctx.commands`. Default true. */
    readonly autoCommand: boolean;
    /** Inject the nudge into `agent/pre-step` when the kernel recommends it. Default true. */
    readonly autoNudge: boolean;
    /**
     * How many consecutive provider-confirmed context-overflow failures one
     * agent may answer with an emergency compaction + retry before the original
     * error is preserved (mirrors compaction-basic's `maxOverflowRetries`;
     * default 1, the host's own default). The budget resets when the agent
     * makes progress (an assistant message lands) or returns to idle, so a
     * request that cannot be repaired cannot retry forever.
     */
    readonly maxOverflowRetries?: number;
    /**
     * Per-result text budget (Unicode code points) for the tool-result middle
     * truncation pass (src/tool-result-truncate.ts), which runs at
     * `agent/pre-step` and borrows the HOST's own `ToolResultPruner` algorithm —
     * head 4096 + marker + tail 1024, byte-identical marker and slicing. New
     * over-budget `tool/result` nodes are truncated 1:1 (spilled rows skipped,
     * media blocks untouched); a default of 8192 keeps the host parity budget.
     * `0` disables the pass entirely.
     */
    readonly toolResultPruneChars?: number;
    /**
     * No-action degrade fold (方案 D layer 2): how many consecutive user turns a
     * session may sit at or above the emergency nudge threshold
     * (nudgeEmergencyThresholdPct, engine default 0.85) without a single
     * successful `compress` call before the engine folds the largest eligible
     * span itself in `agent/pre-step`. The counter increments once per
     * emergency nudge that actually reached the model and resets on a successful
     * compress. The degrade fires AT MOST ONCE per session (a loop guard), is
     * stamped with a FOLD PROVENANCE tag carrying its own cause, like the overflow path, and never
     * touches the overflow retry budget. Default 3; `0` disables the degrade
     * (the hard nudge copy remains). Mirrors what the host's compaction-basic
     * used to buy for free at its 80% line: a no-thought pressure reset.
     */
    readonly emergencyFoldAfterTurns?: number;
    /**
     * Optionally hand over the ROOT-PLANE compaction service. A host composition
     * that ALSO loads `compaction-basic` at the root keeps running that engine's own
     * `agent/pre-step` auto-compaction (its `auto` flag defaults to true), which
     * silently replaces the model's `compress` summaries with a host-written one
     * — measured on a live session: 121 messages / 77,280 tokens folded into a
     * 32-character summary that dropped every user constraint it covered.
     * **This is OFF by default (a review pass, policy: 插件适配宿主，不要修改
     * 或者注入代码改变宿主的行为，以最大化兼容性).** The plugin never reaches into
     * another bundle's loader entry: who owns the root `ctx.compaction` is decided by
     * the composition patch, which is the host's own mechanism. On the shipped web
     * line `dsh-web-app/cordis.patch.yml` already disables the root basic and mounts
     * basic realm-local inside each preset's `isolate: { compaction: true }` group, so
     * the host backend stays mounted as the DEFAULT FALLBACK (automatic pressure
     * compaction, `/compact`, the overflow recovery ACP declines by answering
     * `next()`), and ACP contributes its tools, nudge, priced folds and overflow
     * recovery from the host plane. Operators who want the root handoff explicitly set
     * `disableBasic: true` here or disable the row in their own `cordis.patch.yml`;
     * note the ownership rule both ways — one realm hosts one `ctx.compaction`
     * provider, and a `provide()` collision disposes the LOSING fiber. The reach is
     * deliberately narrow when enabled: ROOT PLANE composition rows ONLY — a preset
     * realm's basic is the only provider of its realm-local `compaction` service, so it
     * is never touched (the wider version broke all four presets, live-verified
     * 2026-11-27). The mount NEVER fails over this: an unreachable loader/entry logs
     * one warning and the plugin runs unchanged.
     */
    readonly disableBasic: boolean;
    /**
     * Escape hatch: disable the runtime-settings integration entirely
     * (composition-layer ONLY — deliberately not exposed through the settings
     * layer itself: a switch that turns off its own plumbing could not be
     * reached if the plumbing broke). Default: enabled.
     */
    readonly settingsEnabled?: boolean;
    /** Per-stage prompt template overrides (nudge / range table / system prompt / tool descriptions). See docs/configurable-prompts-design.md. */
    readonly prompts?: AcpPrompts;
    /**
     * Flat id-addressed FULL REPLACEMENT of any model-visible text (`nudge.*`,
     * `rangeTable.*`, `tool.*`, `systemPrompt`); ids come from `ableTextIds()`.
     * Unlisted ids keep the English default. Applied AFTER `prompts` and BEFORE
     * the PTC rewrite, so an override still adapts to the active calling
     * convention. Non-string or unknown ids are ignored with one warning line —
     * a typo must never stop the plugin from starting. See src/config.ts for the
     * token-cost caveat (translation makes the copy heavier, not cheaper).
     */
    readonly textOverrides?: TextOverrides;
    /**
     * How the model reaches the ACP tools. `auto` (default) detects PTC / code mode
     * from the assembled system prompt of each session every step; `native` or
     * `ptc` pin it (an operator override, or a host whose PTC copy changes).
     * Composition-layer only — deliberately NOT a settings knob, so the six-key
     * settings surface (AcpPluginConfigSchema) is untouched. See src/ptc.ts.
     */
    readonly toolCallStyle?: ToolCallStyle;
    /**
     * Language of the HOST backend's summary. `compaction-basic` deliberately stays
     * alive (the preset realm mounts it as its only `compaction` provider, and
     * `/compact` waits on that service — see the retirement note in `disableBasicOnce`), so its
     * `COMPACTION_INSTRUCTION` keeps writing English prose
     * (`@deepseek-ai/dsh-compaction-basic`'s `COMPACTION_INSTRUCTION` template) for every
     * fallback fold.
     * `nativeCompactLanguage: 'zh'` swaps that instruction's prose to Chinese on the
     * `llm/stream` waterfall — the one interception point, since the instruction is
     * appended as the final user message of a request the host builds
     * (`:330-337`). Section headings stay verbatim English (the host's prior-checkpoint
     * rule keys on them and a host-written checkpoint must stay readable), paths,
     * identifiers, error strings and values stay verbatim too. Default `'off'`: no
     * request is touched. `'zh'` is the only implemented rewrite.
     */
    readonly nativeCompactLanguage?: 'off' | 'zh';
}
export declare function resolveAcpConfig(config?: Partial<AcpConfig>): AcpConfig;
/**
 * The ACP compaction backend. Subclasses the seam exactly like
 * `dsh-compaction-basic`; swaps summarization-driven compaction for
 * model-driven block compression without touching the agent loop.
 */
export declare class AcpCompactionEngine extends CompactionEngine {
    /**
     * Static plugin config schema — cordis reads `plugin.Config` off the raw
     * plugin value at fiber start and validates the composition row against it
     * (`resolveConfig`). Class-shaped mounts carry this (the bundle/composition
     * row path); function-shaped mounts skip validation and receive plain
     * values. On dsh-settings ≥ 0.1.7 hosts this SAME schema is what SettingsForms
     * builds its form from — the volatile fields are exactly what `/acp-prune
     * config` exposes (see AcpPluginConfigSchema for why fields are volatile and
     * default-free).
     */
    static readonly Config: import("@deepseek-ai/schemastery").default<Schemastery.ObjectS<NoInfer<{
        modelContextLimit: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoModelContextLimit: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        nudgeChangeFloorPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeMaxContextLimitPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeEmergencyThresholdPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoNudge: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
    }>>, Schemastery.ObjectT<NoInfer<{
        modelContextLimit: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoModelContextLimit: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        nudgeChangeFloorPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeMaxContextLimitPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeEmergencyThresholdPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoNudge: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
    }>>, "plain">;
    /**
     * Marks this instance as OUR engine, for `hostPressureFor`'s self check. A
     * field, not a class-name comparison: `npm run build` bundles with tsup, which
     * minifies — `constructor.name` reads `_AcpCompactionEngine` in `dist/index.js`
     * (live, host 0.2.3), so the name test silently failed and ACP's own instance
     * was handed to the host-pressure reader as if it were the host backend.
     */
    readonly acpEngine = true;
    /** The framework-agnostic ACP compression core, reused verbatim. */
    readonly kernel: CompressionCore;
    /** Per-session kernel state. */
    readonly store: AcpStateStore;
    /** Resolved engine configuration. */
    readonly config: AcpConfig;
    /** Resolved prompt templates (validated at construction — fail-fast on template typos). */
    readonly prompts: ResolvedPrompts;
    /**
     * One-line diagnostics from `textOverrides` (unknown ids, oversized values).
     * Empty when nothing was overridden. Logged once at construction and echoed by
     * `acp_status`, because a composition-row config has no other visible surface.
     */
    readonly textOverrideLines: readonly string[];
    /** The prompt set ACTUALLY applied to the current step: `prompts` in native
     *  mode, its PTC variant in code mode (src/ptc.ts). `prompts` keeps the
     *  composition value so introspection and tests see what was configured. */
    private currentPrompts;
    /** The calling convention the currently registered surface was built for. */
    private appliedStyle;
    /** Disposers of the tool registrations this instance made — `tools.register()`
     *  returns the exact disposer, which is what lets a mode flip REPLACE the
     *  descriptions instead of stacking a second layer per flip. */
    private toolDisposers;
    /** Same, for the ACP system-prompt section (`systemPrompt.section()`). */
    private systemPromptDisposer;
    /** Per session: the newest leaked direct call already corrected, plus how many
     *  corrections were spent (the leak is silent on the host, so the nudge is the
     *  only channel — bounded to avoid a per-step nag). */
    private readonly ptcLeakNotes;
    /**
     * The environment wired into tools / command / nudge. Exposed so tests (and
     * introspection) can assert the forwarding actually happened: the config
     * chain user config → this.config → env → kernelConfigFor is all OPTIONAL
     * fields, so a dropped forwarding line fails typecheck silently and would
     * revive lost-config bugs with every unit test green.
     */
    readonly env: ToolEnvironment;
    /** Set once the host's own auto-compaction entry has been handled (or proven absent), so the lookup runs at most once. */
    private basicCompactionHandled;
    private readonly lastNudgeTurn;
    /** Per-session set of surface seqs already truncated by the tool-result middle-truncation pass (src/tool-result-truncate.ts) — a replaced node must never be re-truncated. */
    private readonly truncatedToolResults;
    /** Per-session emergency-nudge injection budget for the current user turn (issue #108). */
    private readonly emergencyNudges;
    /** Successful compress call ids awaiting their tool/result so the pair can be hidden. */
    private readonly compressCallIdsToHide;
    /** Per provider/model route the resolved window (probe failures cached too). */
    private readonly windowCache;
    /** Live settings snapshot thunk (composition → user settings layer); swapped when the settings provider attaches (installSection on ≤0.1.6 lines, volatile-ref re-read on the ≥0.1.7 forms line). */
    private readSettingsSource;
    /** Hot-apply driver: re-reads the live source and runs the change diff; called once per agent step, a no-op unless something changed. */
    private resyncSettings;
    /** The settings service, captured lazily for /acp-prune config (undefined in provider-less processes). Structurally typed — both host lines' real services satisfy it. */
    private settingsService;
    /** /acp-prune config read/write surface. */
    readonly settingsCommand: SettingsCommandSurface;
    /** Per route the adapter's per-request output cap (the output reservation); null = undisclosed. */
    private readonly outputReservationCache;
    /** Per-agent context-overflow recovery budget (mirrors the host's `overflowRetries`). */
    private readonly overflowRetries;
    /** Per-session overflow agents, so session progress can reset the recovery budget. */
    private readonly overflowSessions;
    /**
     * 方案 D layer 3 — per-session no-action counter. +1 whenever an EMERGENCY
     * nudge (≥ nudgeEmergencyThresholdPct) is actually injected and the session
     * has not yet degraded; reset to 0 whenever a successful compress lands (the
     * tool/result listener sees the call id that handleCompress queued for
     * hiding). The counter lives for the engine's lifetime, so an idle/overnight
     * resume at high pressure counts from where it left off — the cross-day
     * "first step after idle is already over the line" scenario degrades after
     * the configured K turns, not after K fresh turns.
     */
    private readonly noActionTurns;
    /** Sessions that already took the one-time no-action degrade fold (loop guard). */
    private readonly degradedSessions;
    /**
     * The USER TURN the no-action counter was last incremented on. `agent/pre-step`
     * runs per AGENT STEP and an emergency nudge may inject up to
     * `EMERGENCY_NUDGE_MAX_PER_TURN` (3) times inside one turn, so counting
     * injections would let `emergencyFoldAfterTurns: 3` fire inside a single turn
     * (cross-review 2026-11-28: both reviewers, independently). One increment per
     * turn is what the knob's documented unit means.
     */
    private readonly noActionCountedTurn;
    /** The turn the degrade fold was last ATTEMPTED on — one attempt per turn, whatever the outcome. */
    private readonly degradeAttemptTurn;
    /**
     * Hand over the host's own compaction entry ON THE ROOT PLANE, at most once per
     * plane. This is a handoff, not a deletion of the host policy (a review pass:
     * the host backend is the DEFAULT FALLBACK) — only the root-plane row is
     * touched, so preset realms keep their `compaction-basic` and everything the
     * fallback provides.
     *
     * A composition may load BOTH engines. `compaction-basic` runs its own
     * `agent/pre-step` auto-compaction (`config.auto` defaults to true) and
     * writes a summary that never read the ACP note contract — measured on a
     * live session: 121 messages / 77,280 tokens folded into a 32-character
     * summary with every user constraint in that span gone. Disabling its loader
     * entry is a RUNTIME action: `Entry.update({ disabled: true })` writes the
     * option and then disposes that entry's fiber
     * (`cordis-plugin-loader/lib/index.js`, `Entry.update` → `fiber.dispose()`),
     * so no restart is involved.
     *
     * ONE plane is touched, deliberately:
     * - the loader ROOT plane — the composition row the profile patch disables at
     *   rest; found through `loader.entries()` and disabled the same way.
     *
     * The other plane exists but is NEVER reached, and that is the whole safety of
     * this feature: the cordis preset (dsh-web-app `presets/cordis.patch.yml`)
     * mounts its compaction group inside the agent preset's own `EntryTree`
     * (`dsh-agent-preset-registry` PresetTree, `isolate: { compaction: true }`),
     * which the root loader's `entries()` can NEVER see (measured against loader
     * 1.2.0: a preset tree is a separate `EntryTree` rooted at the agent's scope
     * fiber, not a subtree of the main loader). Those realm rows are reachable
     * through the global service store (`ctx.reflect.store`, keyed by the realm's
     * own Symbol — `impl.ctx.fiber.entry` hands back the owning loader Entry), and
     * a store walk over them was tried and RETIRED — see the retirement note in
     * this method's body for why it must never come back.
     *
     * Fail-open in every direction — no loader service, no matching entry, or a
     * throwing dispose each log ONE warning and leave the plugin running. A mount
     * failure here would cost the session its only compression path, which is
     * strictly worse than two engines competing.
     */
    private disableBasicOnce;
    constructor(ctx: Context, config?: Partial<AcpConfig>);
    /**
     * Register (and remember the disposer of) the four ACP tools for the CURRENT
     * prompt set. `tools.register()` returns the exact disposer, which
     * {@link applyToolCallStyle} uses to replace the surface on a mode flip.
     */
    private registerToolSurface;
    /** Register (and remember the disposer of) the ACP system-prompt section. */
    private registerPromptSurface;
    /**
     * Swap the model-visible calling convention (src/ptc.ts). Runs from
     * `agent/pre-step`, i.e. before the step builds its request, so the very next
     * request carries the new descriptions and section text.
     *
     * Dispose-then-register: `register()` on a name that is already registered
     * would stack a second layer contribution, so the old contributions go first.
     * A failed re-registration is not fatal — the registration self-heal
     * (`src/registration.ts`) restores whatever is missing on the next pre-step.
     */
    private applyToolCallStyle;
    /**
     * Resolve the calling convention for this step: a pinned config always wins,
     * otherwise the assembled system prompt of the session decides (`auto`).
     */
    private resolveToolCallStyle;
    /** Per-session cap on direct-call corrections (a nag on every step would be
     *  noise; three covers a model that keeps trying the direct shape). */
    private static readonly PTC_LEAK_NOTE_MAX;
    /**
     * True when the model just emitted a direct ACP call as TEXT — in PTC mode the
     * host rejects the name and the markup lands in the assistant text with no call
     * and no error result, so nothing tells the model it failed. The next nudge
     * carries the correction. Scans only the recent tail (a leak is a fresh event),
     * and reports once per distinct leaked seq.
     */
    private takePtcLeakNote;
    /**
     * Resolve the effective context window for an agent. An explicitly
     * configured `modelContextLimit` always wins (no probe). Otherwise the live
     * session projection (`contextPressure.contextWindow`) is preferred when it
     * discloses one — it tracks the session's CURRENT route, so a mid-session
     * model switch repairs itself without a restart or config (see
     * projectedContextWindow). Falls back to probing the model's real window
     * via `agent.ctx.llm.resolveModelInfo` (cached per provider/model route,
     * probe failures cached too) and finally to DEFAULT_CONTEXT_WINDOW when
     * auto-detection is disabled or unavailable. On the auto-detected paths the
     * adapter's per-request output cap is then SUBTRACTED from the window
     * (applyReservation): the RESULT is the sustainable input budget (window
     * minus output reservation) — it still governs whether a request physically
     * fits (emergency truncation, terminal floor) and bounds the change floor.
     * The nudge's PRESSURE figure and band thresholds measure against the RAW
     * window instead (`modelContextRawLimit`): the provider bills the raw
     * window, and a percentage printed against the raw window beside a verdict
     * computed at a fraction of a smaller number was two calibers in one text
     * (live 2026-12-07). The host's own compaction trigger line rides along as
     * `hostCeilingComputed` (applied or not) so the emergency band can keep a
     * margin in front of it. An explicit limit keeps the operator's exact
     * value (they own the denominator); a failed probe keeps the raw fallback.
     */
    windowFor(agent: Agent): Promise<AcpWindow>;
    /**
     * Cap the resolved window at the HOST backend's own trigger line, so the
     * denominator ACP measures against is the one the host will act on:
     * `min(raw × thresholdRatio, raw − outputReserve − headroomTokens)` — the
     * arithmetic in compaction-basic's `resolveCompactSpec`, with the reservation
     * taken from THIS request's header first (a hand-raised output cap beats the
     * adapter default) and the policy read off the realm's live provider rather
     * than guessed.
     *
     * Applied only on the auto-detected paths, and only when it makes the limit
     * SMALLER: a host that triggers later than our output reservation implies no
     * extra urgency, and an explicit `modelContextLimit` never gets rewritten.
     * A ceiling below a tenth of the raw window is refused as arithmetic nonsense
     * (a mis-typed headroom would put every session permanently in emergency).
     */
    private applyHostCeiling;
    /**
     * Diff handler for runtime settings changes: drop the window cache when a
     * window-related key changed (probe FAILURES are cached too — clearing is
     * what lets the next pre-step re-probe after a fix), clear the per-turn
     * nudge dedup when nudges come back on, and warn on order anomalies
     * (accepted, never rejected — rejecting a write cannot fix an externally
     * edited settings.yaml, and an invalid stored section would fail the next
     * boot loud anyway).
     */
    private onSettingsChanged;
    /**
     * The adapter's per-request output cap for a route, from one
     * probeModelWindow call (a local catalog lookup — no request is sent),
     * cached per route like the window itself.
     */
    private outputCapFor;
    /**
     * Subtract the output reservation from a resolved window: `limit` becomes
     * the SUSTAINABLE input budget (`rawLimit - outputReserved`) — the budget
     * requests must physically fit into (emergency truncation, terminal floor,
     * the change floor's denominator). The nudge's pressure figure and band
     * thresholds read `rawLimit` instead (see kernelConfigFor's caliber fields).
     * No-op when the cap is unknown or not smaller than the window
     * (degenerate config) — the raw-window behavior is preserved.
     */
    private applyReservation;
    /**
     * Best-effort emergency compaction for one provider-confirmed context
     * overflow: pick the largest eligible (guarded, tool-pairing-balanced)
     * surface range and land the normal durable transaction with a fixed
     * engine-written marker summary. No LLM call — the provider just rejected
     * the request for being too large, so there is no model turn available to
     * write a summary; the originals stay in the append-only log, so
     * recall still indexes and restores them, and the
     * model can re-run the compress tool over the marker later to write a real
     * summary. Returns null when nothing eligible exists (nothing to reclaim).
     */
    private compactForOverflow;
    /**
     * 方案 D layer 2 — the no-action degrade fold. The session has been riding at
     * or above the emergency nudge threshold for `emergencyFoldAfterTurns`
     * consecutive turns with no successful `compress` call; the model has been
     * reminded (the hard rider made the nudge an action instruction) and did not
     * act, so the engine executes ONE marker fold itself — the same durable
     * transaction the overflow path runs (largest guarded eligible span,
     * engine-written marker summary, runCompactionTransaction ledger, no LLM
     * call), but NOT through `agent/request-error`: no retry is consumed and the
     * overflow budget is untouched. Runs at most once per session
     * (`degradedSessions`) so a still-ignored fold cannot loop into barrier spam.
     * The marker carries a FOLD PROVENANCE tag naming the no-action reason and
     * the reminder count, so a later reader knows the loss of semantic detail was
     * procedural, not model-written. The calibration anchor is re-pointed at the
     * folded surface exactly like `compactForOverflow` does.
     * Returns null when nothing eligible exists (nothing to reclaim).
     */
    private emergencyNoActionFold;
    /**
     * The ONE engine-written marker fold both procedural paths share: elect the
     * largest guarded eligible span on the surface, fold it through the same
     * durable transaction `compactForOverflow` runs (engine-written marker
     * summary, runCompactionTransaction ledger, no LLM call), and re-point the
     * calibration anchor at the folded surface. The caller owns WHEN — overflow
     * recovery, the no-action degrade, and `/compact` each pass their own topic
     * and provenance — while this method owns HOW, so the three paths cannot
     * drift into three different guard sets.
     * Returns null when nothing eligible exists (nothing to reclaim).
     */
    private foldLargestEligibleSpan;
    /** ACP is model-driven: automatic pressure policy never summarizes by itself. */
    compactIfNeeded(_agent: CompactionAgentContext, _trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null>;
    /**
     * Explicit idle-session compaction (`/compact`): an EXPLICIT user instruction
     * is not the automatic policy this engine declines — automatic summarization
     * stays off (`compactIfNeeded` returns null), but the command layer reports
     * `null` as "No compactable history yet.", which on a session full of
     * foldable history is a LIE the user sees. So the explicit path runs the ONE
     * procedural fold this engine already owns (foldLargestEligibleSpan, the same
     * guarded geometry the overflow recovery and the no-action degrade use, no
     * LLM call), labeled with its own provenance; `null` means exactly what the
     * command copy says — nothing eligible. `runMaintenance` serializes the fold
     * against active turns, per the seam contract on `ManualCompactAgentContext`.
     */
    compactNow(agent: ManualCompactAgentContext, signal: AbortSignal, sourceCommandId?: CommandId): Promise<CompactionResult | null>;
    /**
     * The model-driven path lands through the `compress` tool, which runs the
     * full durable transaction directly. This seam method rejects with guidance:
     * automatic summarization is exactly what ACP replaces.
     */
    compactRegion(_start: number, _end: number, _agent: CompactionAgentContext, signal?: AbortSignal): Promise<CompactionResult>;
}
export default AcpCompactionEngine;
