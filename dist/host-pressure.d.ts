/**
 * The host backend's own pressure line, read off the live compaction provider.
 *
 * Why this exists: ACP's pressure denominator used to be
 * `window − adapter output cap`, while the host's automatic compaction triggers
 * at `min(window × thresholdRatio, window − outputReserve − headroomTokens)`
 * (`@deepseek-ai/dsh-compaction-basic` `resolveCompactSpec`). On a 262144-window
 * route with the host's 65536 headroom default and no request-level output cap,
 * the two numbers are 262144 and 196608 — ACP would keep nudging at a usage the
 * host had already passed, and its emergency line landed above the point where
 * the host simply took the session. The fix is to stop guessing the host's
 * policy and READ it: the mounted `compaction-basic` instance keeps its
 * resolved config as a plain property (`this.config`, never a `#`-private
 * field), so the same realm's agent can hand us the real numbers, including any
 * `modelPolicies` entry that overrides them for this exact provider/model.
 *
 * What this module deliberately does NOT do: it never writes to the host
 * provider. AGENTS rule 8 keeps the host backend as the fallback and forbids a
 * plugin editing another bundle's loader entry — aligning our denominator to
 * the host's line is a read, not a mutation.
 * @module billion-context-dsh/host-pressure
 */
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { AcpWindow } from './window.ts';
/**
 * The host's own defaults, used only when no compaction provider is readable.
 * They mirror `DEFAULT_THRESHOLD_RATIO` and the `config.headroomTokens ?? 65_536`
 * fallback in `@deepseek-ai/dsh-compaction-basic/src/config.ts` — a mirror is a
 * guess by construction, so a caller that gets `source: 'mirror'` must treat the
 * ceiling as approximate, and an operator who knows better overrides it.
 */
export declare const HOST_HEADROOM_DEFAULT = 65536;
export declare const HOST_THRESHOLD_RATIO_DEFAULT = 0.8;
/** One host pressure line, already reduced to the two numbers ACP needs. */
export interface HostPressure {
    /** Tokens the host keeps free for its own summary round. */
    readonly headroomTokens: number;
    /** Window fraction the host triggers at, capped by the headroom arithmetic. */
    readonly thresholdRatio: number;
    /**
     * `'provider'` — read off the mounted host backend (exact, including a
     * route-specific `modelPolicies` override). `'mirror'` — the host defaults,
     * because nothing readable was mounted. Never trust `'mirror'` as the host's
     * real number; it is the assumption that the backend still ships defaults.
     */
    readonly source: 'provider' | 'mirror';
}
/** How to obtain the ceiling. `off` reproduces the pre-mirror behavior exactly. */
export type HostPressureMode = 'off' | 'detect' | 'mirror';
/**
 * The host's trigger line, already reduced to the numbers a nudge can print.
 * Built from an `AcpWindow` so the nudge never has to re-derive the ceiling.
 */
export interface HostPressureFacts {
    /** The model's full window — the denominator the host's own UI prints. */
    readonly rawLimit: number;
    /** Where the host's automatic compaction actually triggers. */
    readonly ceiling: number;
    /** Which side of `min(raw × ratio, raw − reserved − headroom)` bound it. */
    readonly byRatio: boolean;
    readonly thresholdRatio: number;
    readonly headroomTokens: number;
    readonly outputReserved: number;
    readonly source: 'provider' | 'mirror';
}
/**
 * Read the host's pressure line for one route.
 *
 * `detect` reads the mounted provider and falls back to the host defaults when
 * nothing is mounted; `mirror` uses the defaults without probing (for hosts
 * whose provider is unreachable but whose backend is known to run); `off`
 * returns null so callers keep the window-minus-output-cap behavior.
 *
 * A `compaction` service that is not `compaction-basic` (a foreign engine that
 * happens to share the service name) yields null rather than a guessed ceiling:
 * an unknown provider's threshold is not ours to assume.
 */
export declare function hostPressureFor(agent: Agent, provider: string, model: string, mode: HostPressureMode, overrides?: {
    headroomTokens?: number;
    thresholdRatio?: number;
}): HostPressure | null;
/**
 * One sentence naming what `detect` actually found, for `/acp-prune status`.
 *
 * Why it exists: a failed detection used to be silent, and silence is the worst
 * possible answer here — the two live shapes (our own engine answering the
 * service on the root plane, versus the host backend living in a preset realm
 * the plugin cannot see from the caller's scope) produce the SAME symptom (no
 * ceiling, denominator falls back to the raw window) and need opposite fixes.
 * Naming the object distinguishes them without a log file.
 */
export declare function hostPressureDiag(agent: Agent, mode: HostPressureMode): string;
export declare function liveRequestMaxTokens(agent: Agent): number | null;
/**
 * The host's trigger line for one route, in tokens — the number ACP should use
 * as its pressure denominator. Returns null when there is no ceiling to apply
 * (mode off, or an unreadable provider), so callers keep the previous math.
 *
 * `reserved` is the output reservation the provider charges to the same window
 * (request-level cap first, then the adapter default); `rawLimit` is the total
 * model window before any subtraction.
 */
export declare function hostPressureCeiling(rawLimit: number, reserved: number, pressure: HostPressure | null): number | null;
/**
 * Read the ceiling back out of a resolved window, for the nudge line.
 *
 * The window is the only place the arithmetic survives (see `applyHostCeiling`),
 * so a caller that wants to TELL the model where the host will take the session
 * derives its facts here rather than re-probing the provider.
 */
export declare function hostPressureFacts(window: AcpWindow): HostPressureFacts | null;
