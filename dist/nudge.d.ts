/**
 * M4 — ACP nudge: the kernel's compression recommendation, rendered as an
 * injected user message with a seq-based compressible-range table (D1:
 * "seq is the ref" — DSH has no in-memory message rewrite hook, so the model
 * targets ranges by surface seq rather than by <acp> tags).
 * @module billion-context-dsh/nudge
 */
import { type CompressionCore, type ContextBreakdown, type CoreMessage, type NudgeDecision } from './kernel/index.ts';
import { type UserMessage } from '@deepseek-ai/dsh-llm';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import { AcpStateStore } from './state.ts';
import { isCheckpointNode } from './messages.ts';
import { type FoldPricing, type KernelRangeView, type MediaPriceOf, type SeqCompressibleRange } from './region.ts';
import type { HostPressureFacts } from './host-pressure.ts';
import { type ProviderUsage } from './usage.ts';
import { type KernelConfigInput } from './config.ts';
import { type ResolvedPrompts } from './prompts.ts';
import { type ResolvedCallStyle } from './ptc.ts';
/**
 * B6 剥段集合。默认是四个 kernel 常量;有值槽覆盖时必须传【覆盖后的】值 ——
 * 宿主覆盖 `prompts.philosophy` 后模板里的 `{philosophy}` 填的是自定义哲学,
 * 按 kernel 常量剥会漏掉它,等于把哲学又塞回每一拍 nudge(B6 破功)。
 */
export declare function guidanceSet(prompts: ResolvedPrompts): string[];
export declare function stripNudgeGuidance(text: string, blocks?: readonly string[]): string;
/** Kernel inputs the nudge path shares with the compress tool. */
export interface NudgeEnvironment extends KernelConfigInput {
    readonly kernel: CompressionCore;
    readonly store: AcpStateStore;
    /** Resolved prompt templates (optional: falls back to DEFAULT_RESOLVED). */
    readonly prompts?: ResolvedPrompts;
    /** How the model can REACH these tools this step (src/ptc.ts); default `native`.
     *  `prompts` must already be the matching variant — the engine swaps both
     *  together in `applyToolCallStyle`. */
    readonly toolCallStyle?: ResolvedCallStyle;
    /** Append the one-shot direct-call correction (a leaked XML call was seen). */
    readonly ptcLeakNote?: boolean;
    /**
     * Where the HOST backend triggers on this session (src/host-pressure.ts). When
     * present the nudge prints one line naming that ceiling — the usage percentage
     * is printed against the host's own denominator (the raw window), which alone
     * would no longer tell the model who folds the session.
     */
    readonly hostPressure?: HostPressureFacts;
}
export interface NudgeOutcome {
    readonly message: UserMessage;
    readonly emergency: boolean;
}
/**
 * Resolve the best available token count for ACP pressure decisions.
 *
 * Priority chain:
 * 1. Provider-real prompt length: the newest billed request's
 *    `inputTokens + cacheReadTokens + cacheWriteTokens` (src/usage.ts
 *    `lastRequestUsage`), VERBATIM — no local movement added (the pressure figure is
 *    the bill, wherever one exists; every mixed figure shipped as a visible lie).
 *    says what the provider actually received, and the context window is measured
 *    against exactly that — an estimator-grade pressure (any tier below) underprices
 *    CJK-heavy text, so the |Δ| pacing gate reads roughly half the growth the session
 *    really carries and the nudge stays silent long past the point where the UI and the
 *    host backend both see pressure (live 2026-11-29: host UI read 81.6K/31% while the
 *    kernel reported `|change| 16862 < floor 22500`). The forward projection is left in
 *    OUR caliber on purpose: a shrink-then-grow surface within one turn must not be
 *    inflated by the tokenizer ratio that was fitted to the whole prompt (system prompt,
 *    tool registry and AGENTS.md included), or the change gate fires early.
 * 2. `sessionProjections.contextPressure.projectedTokens` — the host's own
 *    context-occupancy display (includes fixed overhead: system prompt, tool
 *    definitions, AGENTS.md, etc.); the fallback while no billed row exists yet.
 * 3. `tokenMeter.measure(session).surfaceTokens` — heuristic surface-only
 *    estimate (pure conversation messages, no fixed overhead). Falls back
 *    when sessionProjections is unavailable or has no provider anchor yet.
 * 4. `defaultCountTokens` character heuristic — last resort for tests and
 *    minimal hosts that lack the token-meter service.
 */
export declare function resolveTokenCount(agent: Agent, coreMessages: CoreMessage[]): number;
/**
 * A-9（2026-11-23）：批量口径汇总。
 *
 * 区间表每一行的 `fold ~N` 是「只折这一段要重读多少」，而折多段付的是同一笔
 * （rewrite point 由最早那段决定，保留量反而更少）。实测 2026-11-23 的真机
 * 区间表里，单段净收益全是负数（4426 − 46458），但把整片一起折却是 1.5 次请求
 * 回本 —— 只列单段 fold 等于把模型劝退。这里给出并集收益、共用的一次性成本与
 * 回本次数。
 *
 * `reclaimTokens` 取「不相交子集和」而不是简单相加：kernel 会给出不同粒度的
 * 重叠区间（如 881..951 与 907..941），直接相加会高估收益。按 end 升序贪心选
 * 不相交区间得到的是真实可折量的**下界**，对模型是安全的一侧。
 * `foldCostTokens` 取 union 末段的 suffix 价 —— 批量折的 re-prefill 由最后一段
 * 之后的内容决定，不是各行 fold 之和。
 */
export interface FoldPlan {
    readonly rows: number;
    readonly reclaimTokens: number;
    /** 一次性成本 = 折后**保留下来的**那部分要重读多少（不是折掉的部分）。 */
    readonly foldCostTokens: number;
    /** `foldCostTokens / reclaimTokens` — a REQUEST count, reported for display
     *  (M-3: payback is no longer a gate; the capacity gate is the only one). */
    readonly paybackRequests: number;
    /** The same election ranked by RECLAIM instead of payback — the figure the
     *  `condense` route actually lands, because condense takes the OLDEST prefix
     *  rather than the cheapest single row. Reported alongside the payback pick so
     *  the two directions cannot read as one recommendation (the table order is
     *  latest-first, the condense pick is oldest-first, and a lone "best batch"
     *  number made the tool look like it wanted the 3K row while 38K sat in the
     *  same table — live session 2026-12-10). */
    readonly maxReclaimTokens: number;
    /** Rows in the max-reclaim election. */
    readonly maxReclaimRows: number;
}
/** 手写摘要的常驻成本。2026-11-27 随信息优先口径放宽为 900（恢复对折叠收益的
 *  保守估计——note 是折掉的量里「省不回来」的部分，预算给大只会让 fold-plan
 *  更保守，不会压制 note 本身），与 src/condense-note.ts 的
 *  TYPICAL_HANDOFF_NOTE_TOKENS 保持同一依据。 */
export declare const TYPICAL_NOTE_TOKENS = 900;
/**
 * The row that CONTAINS `range`, if any. Kernel ranges are cut at user turns and at
 * protected rows, so one stretch of work can appear as both a wide span and a narrower
 * span inside it (live 2026-12-10: `82msg 38253t` contained `40msg 16708t`). Folding the
 * narrow row after the wide one pays a second fold for work already removed, so the table
 * marks it. A pure function so the test pins the same judgement the renderer makes.
 */
export declare function nestedContainerOf<T extends {
    readonly start: number;
    readonly end: number;
}>(ranges: readonly T[], range: T): T | undefined;
/**
 * A-9 / M-1（2026-11-23~24）：批量折叠计划。
 *
 * 判定口径是**比例**，不是「压了有没有收益」这种二元问题：
 *   保留下来的量 = suffix[start] − Σ(折掉) + note      ← 下一请求要重读的量
 *   每请求收益   = Σ(折掉) − note
 *   回本次数     = 保留量 / 每请求收益
 * 只要 Σ 足够大，保留量就足够小，回本很快；反过来，表面尾部一段小内容虽然
 * 重读成本接近 0，但也省不下多少。所以选段的标准是**回本次数最小**，而不是
 * 「折得最多」或「成本最低」。
 *
 * `suffix[start]` 用 `foldCostTokens + tokens` 还原：`foldCostTokens` 是
 * rewrite point（该段 end 之后）的价，加上该段自身的 tokens 正好是它 START
 * 之后的全部可见量。
 *
 * 候选必须来自**全部**可压段（调用方不要先 slice），否则最优下界可能落在被
 * 截掉的后半段里 —— 真机上最老 6 段恰好最碎、fold 价最高。
 */
export declare function foldPlanOf(ranges: readonly SeqCompressibleRange[], notesTokens?: number, pricing?: FoldPricing, session?: Session): FoldPlan | null;
/**
 * Lazy per-seq media price. The FIRST lookup triggers one meter measurement, so
 * the range walk only asks about seqs that really carry an attachment — a
 * media-free session never pays for the measurement (issue #117, issue #110).
 * Exported for the context-overflow recovery path, which ranks ranges with the
 * same vocabulary as the nudge table.
 */
export declare function meterMediaPriceResolver(agent: Agent, session: import('@deepseek-ai/dsh-session').Session): MediaPriceOf;
/**
 * Render the compressible-range table as seq refs for the model.
 *
 * The spans are the kernel's own (`compressibleRanges`, translated to surface
 * seqs) with the host guards applied on top — see buildCompressibleSeqRanges.
 * This function used to self-compute them from the surface as a labeled
 * `STOPGAP:` workaround for kernel ref-map drift; that drift is fixed in our kernel
 * (acp-kernel #207) and the workaround is gone (rule 11).
 */
export declare function rangeTable(session: import('@deepseek-ai/dsh-session').Session, kernelView: KernelRangeView, prompts?: ResolvedPrompts, mediaPriceOf?: MediaPriceOf, foldPricing?: FoldPricing): string;
/**
 * The checkpoint node's own text — the framed summary the request actually carries.
 *
 * Read structurally instead of through `eventsToCoreMessages`: that projector walks the whole
 * conversation to pair tool calls with results and classify kinds, which a single `user/message`
 * row carrying one text block does not need (and this runs on every `agent/pre-step`).
 */
export declare function checkpointNodeText(event: Parameters<typeof isCheckpointNode>[0]): string;
/**
 * Compute a SURFACE-ONLY context breakdown for display, aligned with
 * `acp_status` (kernel `buildStatusReport`/`renderOverview`).
 *
 * The kernel's own `computeContextBreakdown` (which the nudge text renders)
 * walks the message array it is fed — and `buildNudge` feeds it the FULL log
 * (`allLogMessages`, needed so T2/T3 distillation can anchor every block). So
 * a session with compressed blocks reports HISTORICAL totals there: every
 * original tool/text message already absorbed into a block is counted again,
 * e.g. `85.2K tool` for ~8.5K of live tool context. `acp_status` instead feeds
 * `buildStatusReport` the VISIBLE surface + active-block summaries, so its
 * breakdown reads the true current context. This function reproduces that
 * visible-surface reality for the nudge line so the two tools agree.
 *
 * Classification replicates kernel `computeContextBreakdown` (tool-call/
 * tool-result → tool, `system` role → system, `` code `` fence in text →
 * code, else text). SUMMARIES are the exception, twice over:
 *
 * - Kernel detects them by a `[Compressed conversation section]` text prefix, which never
 *   matches a DSH checkpoint node (ours carries `SUMMARY_FRAME_PREFIX` +
 *   `compactCheckpointSource`), so the kernel-side count reads 0 here.
 * - Counting them from kernel state (`state.blocks.filter(active)`) errs the other way:
 *   a block stays `active` even after a LATER fold folds its own checkpoint node away, so
 *   its summary is added although that text is no longer in the request at all. Live
 *   session 2026-11-29: 252 durable compactions, 215 of their carriers folded away, and
 *   the nudge printed `218K summaries` while the 37 carriers actually in the request were
 *   ~108K — which is essentially the whole billed prompt — and the sections summed to 253K
 *   against a 106K `total`.
 *
 * The only honest source is the checkpoint nodes the request itself carries, so the caller
 * passes their framed text in rather than a state object.
*/
export declare function computeSurfaceBreakdown(messages: readonly CoreMessage[], checkpointSummaries: readonly string[], total: number, change: number): ContextBreakdown;
/**
 * Max emergency nudge injections within a single user turn. Bounds the
 * positive-feedback loop where an unrelieved ≥emergency-threshold pressure
 * re-injects a durable emergency nudge on every pre-step forever (issue #108).
 * Mirrors billion-context-pi commit 414acd1 (cap emergency nudge injections per
 * user turn). Normal-pressure nudges remain limited to one per turn regardless.
 */
export declare const EMERGENCY_NUDGE_MAX_PER_TURN = 3;
/** TRUE when this session's emergency budget for its current user turn is spent. */
export declare function emergencyCapSpent(session: Session): boolean;
/**
 * 方案 D layer 1 — the HARD emergency nudge rider. The kernel's own emergency
 * copy ("compress now") is still phrased as a recommendation; once the host's
 * compaction-basic passive fallback is disabled, this line is the only thing
 * standing between a ≥emergency-threshold session and a provider 400. It is an
 * ACTION INSTRUCTION, not advice: the model must call compress with a condense
 * IN THIS STEP. Rendered after the kernel text (never replacing it) and passed
 * through the PTC call-shape rewrite like every other model-visible line, so
 * the call form matches the session's calling convention.
 */
export declare const EMERGENCY_ACTION_RIDER_NATIVE = "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ condense: { summary } }) NOW, before doing anything else in this turn \u2014 the next request may be rejected outright if you do not. Fold a row that STILL LEAVES the floor (a non-below-floor row in the table; if every row is below floor, pick the one the table says does not strand the working set).";
/**
 * The same rider for an emergency whose range table has NO row at all. The
 * normal rider closes by pointing at "a row in the table", and the kernel's
 * zero-row notice says there is no row to point at — three sentences arguing
 * with one another. This copy names the tool that works without a named row
 * (condense elects a span itself) instead of a table row that does not exist
 * (audit 2026-12-15, round 3).
 *
 * Deliberately NO cause clause: a zero-row table is not always a "chopped
 * surface" — `mergeRangesToThreshold` also drops every row when each sits under
 * `minCompressRange`, and protected-only surfaces print a row that cannot fold.
 * Naming one cause made the sentence false in the other cases (round-4 audit
 * 2026-12-15). Nor does it say "oldest": the cross-barrier fallback elects from
 * the last carrier backwards (`condense-elect.ts` `crossBarrierGeometry`).
 */
export declare const EMERGENCY_ACTION_RIDER_NO_ROWS = "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ condense: { summary } }) NOW, before doing anything else in this turn \u2014 the next request may be rejected outright if you do not. There is no foldable row in the range table right now; condense elects a span without naming one.";
/**
 * The rider for the third table shape: no plain row survives, but `rangeTable`
 * keeps its `distill: bN..bM` line (the fragmented-surface exception). The
 * table then names a BLOCK PAIR, and `condense` refuses to cross that barrier —
 * so a condense instruction here argues with the table it is printed beside
 * (round-4 audit 2026-12-15).
 */
export declare const EMERGENCY_ACTION_RIDER_DISTILL = "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) NOW, before doing anything else in this turn \u2014 the next request may be rejected outright if you do not. The table lists no plain row; distill the block pair it names.";
/**
 * Per-turn injection gate: WHICH turn the last normal nudge went out on, and at
 * what pressure tier.
 *
 * B-2（2026-11-23）：记 turn 而不记档位，会让「同一个 turn 内档位的升级」被自己
 * 吞掉 —— soft 档在 turn 开始时发一条，随后压力继续爬过 maxPct，真正的 hard
 * 催促却因为 `lastNudgeTurn === turn` 直接 return。存档位后只有「同 turn 且档位
 * 不升」才节流，升级仍能落地（acp-rs orchestrator.rs:532 同口径）。
 */
export interface NudgeGate {
    readonly turn: number;
    /** 0 = soft（minPct 以上）、1 = hard（maxPct 以上）、2 = emergency。 */
    readonly tier: number;
}
/**
 * The message list EVERY kernel path is fed — the one projection, shared by the nudge and
 * the compress paths so the two can never disagree about which history exists.
 *
 * It is the FULL log: T2/T3 distillation must anchor every block, and our own shadowed
 * originals stay for exactly that reason (`recall` still searches them).
 *
 * Rows a SECOND backend folded are NOT deleted here. Deleting them made the kernel feed
 * diverge from the compress feed (split-brain: two histories for one session) and, worse,
 * made `syncBlocks` see our block's messages as missing and DEACTIVATE our own block when
 * a foreign fold swallowed the stretch we had already folded. The foreign span instead
 * enters `state.blocks` as an OPAQUE block (src/state.ts, `native-<compactionId>`), so
 * `coveredMessageIds` keeps those rows out of the compressible geometry without ever
 * removing them from the feed — and `pendingByTier` refuses to recommend an opaque block,
 * which is what killed the live `ready: T1 816957` on a 98K surface.
 */
export declare function engineLogMessages(session: import('@deepseek-ai/dsh-session').Session): CoreMessage[];
/**
 * Same numbers as the frame line, exposed as template values so a host override of
 * `prompts.nudge.normal` can state the whole pressure picture in ONE line instead of
 * getting one percentage and guessing at the rest.
 *
 * ONE denominator: the raw window. `ceiling` (the host's trigger line) is offered as an
 * absolute token count only — a percentage over it is the second denominator that made a
 * live session read `58%（占可用预算）` against the host UI's 31% and conclude the
 * arithmetic was broken.
 */
export interface PressureFrameValues {
    readonly tokens: number;
    /** `tokens ÷ raw`, percent — the only occupancy percentage this frame prints. */
    readonly windowPct: number;
    readonly ceiling: number;
    readonly raw: number;
    readonly room: number;
    readonly change: string;
    /** Where the host line sits in the window (`ceiling ÷ raw`), percent. */
    readonly linePct: number;
    /** How much of the WINDOW is left before that line (`room ÷ raw`), percent. */
    readonly leftPct: number;
}
/** Build the frame values; without a host ceiling the ceiling IS the window. */
export declare function pressureFrameValues(facts: HostPressureFacts | undefined, tokenCount: number, changeK: string): PressureFrameValues | undefined;
/**
 * The pressure rows a nudge carries when a host ceiling is known: the billed length as a
 * share of the window, where the host line sits, and how much window is left to it.
 * `ceiling` still drives every DECISION; it only ever appears here as an absolute count.
 */
export declare function hostPressureLines(facts: HostPressureFacts, tokenCount: number, prompts?: ResolvedPrompts, snapshotSeq?: number): string;
/**
 * Signed thousands for the change rider: `+5` grew, `-5` shrank, `0` nothing moved.
 * A fold that dropped the surface is the same class of news as growth, so the sign
 * carries in both directions (the old `> 0` test hid it — that is what printed
 * `+0K since last nudge` at a host-triggering occupancy).
 */
export declare function signedK(tokens: number): string;
/**
 * Decide and build one nudge message for the agent's next pre-step. Returns
* null when the kernel recommends no nudge or the per-turn budget is spent:
* normal-pressure nudges fire at most once per user turn, and emergency nudges
* are capped at {@link EMERGENCY_NUDGE_MAX_PER_TURN} per user turn so an
* unrelieved ≥threshold pressure cannot re-inject a durable nudge on every
* pre-step forever (issue #108). Also advances the in-memory kernel state (ref
* assignment) so the compress tool can resolve seq → mNNNNN refs.
*
* `onEmergencyCapHit` (optional) fires when the kernel still wants an
* emergency nudge but the per-turn budget is spent — the host uses it to log
* why the model stops receiving nudges (issue #108 review).
*/
export declare function buildNudge(agent: Agent, env: NudgeEnvironment, lastNudgeTurn: Map<string, NudgeGate>, emergencyNudges: Map<string, {
    turn: number;
    count: number;
}>, onEmergencyCapHit?: () => void): NudgeOutcome | null;
/**
 * Render the nudge message text. DEFAULT (no `config.prompts.nudge` override)
 * calls the kernel's own `renderNudgeText` with `omitGuidance: true` —
 * EFFICIENCY_NOTE/EMERGENCY_HEADER, context breakdown, tier rules, and the batch tip all
 * come from the kernel verbatim (the kernel-alignment principle), minus the philosophy
 * and rule blocks the kernel would otherwise append (they live in the system prompt;
 * see `stripNudgeGuidance` above for the template-path half of B6). Only the
 * ref-ID-oriented segments are replaced with our seq-based equivalents,
 * because DSH has no `<acp>` ref tags — see docs/dsh-porting-verification.md:
 * - `rangesStr` (mNNNNN refs) → the surface-seq range table;
 * - the emergency JSON example (startId/endId) → a seq example;
 * - the tier trigger block (block ids bN) → our tier line with surface seqs.
 * When a host overrides any `prompts.nudge` slot, the template path is used so
 * `config.prompts` keeps full control (custom copy wins over kernel defaults).
 */
export declare function buildNudgeText(nudge: NudgeDecision, emergency: boolean, session: import('@deepseek-ai/dsh-session').Session, kernelView: KernelRangeView, prompts?: ResolvedPrompts, mediaPriceOf?: MediaPriceOf, style?: ResolvedCallStyle, leakNote?: boolean, usage?: ProviderUsage, foldPricing?: FoldPricing,
/** One line naming where the HOST backend triggers (see `NudgeEnvironment.hostPressure`). */
hostPressureLine?: string,
/** Same figures the frame line may interpolate (see `PressureFrameValues`). */
frameValues?: PressureFrameValues): string;
