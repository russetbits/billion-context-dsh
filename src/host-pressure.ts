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

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AcpWindow } from './window.ts'
import { sessionEventsOf } from './session-events'

/**
 * The host's own defaults, used only when no compaction provider is readable.
 * They mirror `DEFAULT_THRESHOLD_RATIO` and the `config.headroomTokens ?? 65_536`
 * fallback in `@deepseek-ai/dsh-compaction-basic/src/config.ts` — a mirror is a
 * guess by construction, so a caller that gets `source: 'mirror'` must treat the
 * ceiling as approximate, and an operator who knows better overrides it.
 */
export const HOST_HEADROOM_DEFAULT = 65_536
export const HOST_THRESHOLD_RATIO_DEFAULT = 0.8

/** One host pressure line, already reduced to the two numbers ACP needs. */
export interface HostPressure {
  /** Tokens the host keeps free for its own summary round. */
  readonly headroomTokens: number
  /** Window fraction the host triggers at, capped by the headroom arithmetic. */
  readonly thresholdRatio: number
  /**
   * `'provider'` — read off the mounted host backend (exact, including a
   * route-specific `modelPolicies` override). `'mirror'` — the host defaults,
   * because nothing readable was mounted. Never trust `'mirror'` as the host's
   * real number; it is the assumption that the backend still ships defaults.
   */
  readonly source: 'provider' | 'mirror'
}

/** How to obtain the ceiling. `off` reproduces the pre-mirror behavior exactly. */
export type HostPressureMode = 'off' | 'detect' | 'mirror'

/** Structural view of a mounted compaction provider — only the fields we read. */
interface CompactionProviderProbe {
  /** Self marker set by `AcpCompactionEngine` (see the field's comment there). */
  acpEngine?: boolean
  config?: {
    headroomTokens?: unknown
    thresholdRatio?: unknown
    modelPolicies?: unknown
  }
  constructor?: { name?: string }
}

/** A `modelPolicies` entry, structurally. */
interface ModelPolicyProbe {
  provider?: unknown
  model?: unknown
  headroomTokens?: unknown
  thresholdRatio?: unknown
}

/** True only for a positive integer — the shape `resolveConfig` guarantees. */
function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** A fraction in (0, 1] — what `validateRatioRetention` enforces upstream. */
function ratio(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && value <= 1
}

/**
 * The exact-route `headroomTokens` / `thresholdRatio` of one policy entry, when
 * that entry names this route and carries usable numbers.
 */
function policyOf(
  entry: unknown,
  provider: string,
  model: string,
): { headroomTokens: number, thresholdRatio: number } | null {
  const policy = entry as ModelPolicyProbe | null | undefined
  if (policy === null || policy === undefined) return null
  if (policy.provider !== provider || policy.model !== model) return null
  return positiveInt(policy.headroomTokens) && ratio(policy.thresholdRatio)
    ? { headroomTokens: policy.headroomTokens, thresholdRatio: policy.thresholdRatio }
    : null
}

/**
 * The compaction service visible from the caller's own scope, if any.
 *
 * This is the cheap first probe, not the answer: on the shipped web-app
 * composition it returns OUR OWN engine (the root plane answers `compaction`
 * because `dsh-web-app/cordis.patch.yml` disables the root basic and mounts
 * basic realm-local inside each preset's `isolate: { compaction: true }`), and
 * cordis' `locate()` deliberately does not fall back across an isolation
 * boundary — the preset realm's basic is unreachable from here.
 */
function realmCompactionProvider(agent: Agent): CompactionProviderProbe | null {
  try {
    const found = (agent.ctx as { get?: (key: string) => unknown } | undefined)?.get?.('compaction')
    return (found ?? null) as CompactionProviderProbe | null
  } catch {
    return null
  }
}

/**
 * Our own engine answering the same service name. It can happen on the root
 * plane and in a profile that disables the host backend; treating it as the
 * host would make ACP reserve headroom from itself.
 */
function isSelf(provider: CompactionProviderProbe | null): boolean {
  if (provider?.acpEngine === true) return true
  // `endsWith`, not `===`: tsup minifies, so the shipped class name is
  // `_AcpCompactionEngine`. The marker above is the real check; this keeps a
  // stand-in instance (tests, a re-exported engine) recognizable too.
  return (provider?.constructor?.name ?? '').endsWith('AcpCompactionEngine')
}

/**
 * Structural view of what `ctx.registry` exposes. `RegistryService.values()` is
 * documented public API ("exposes map-like inspection over active plugin
 * callbacks"), and walking `runtime.fibers` → `fiber.provisions` is exactly what
 * cordis' own `reflect.notify` does — so this traversal uses the host's own
 * pattern rather than a private field.
 */
interface RegistryProbe {
  values?: () => Iterable<{
    fibers?: Iterable<{ provisions?: Iterable<{ name?: string, value?: unknown }> }>
  }>
}

/**
 * Every compaction implementation mounted anywhere in this process, including
 * the realm-local ones a scope-local `ctx.get` cannot reach. An `Impl` record is
 * `{ name, value, ctx, isolate, ... }` — the instance is `value`.
 */
function* mountedCompactionProviders(ctx: unknown): Generator<CompactionProviderProbe> {
  const registry = (ctx as { registry?: RegistryProbe } | undefined)?.registry
  if (typeof registry?.values !== 'function') return
  for (const runtime of registry.values()) {
    for (const fiber of runtime?.fibers ?? []) {
      for (const impl of fiber?.provisions ?? []) {
        if (impl?.name === 'compaction' && impl.value !== undefined) yield impl.value as CompactionProviderProbe
      }
    }
  }
}

/** Where a host provider was found: its realm answered the scope lookup, or only the process-wide registry saw it. */
interface HostProviderFound {
  probe: CompactionProviderProbe
  via: 'scope' | 'registry'
}

/**
 * The host's trigger line, already reduced to the numbers a nudge can print.
 * Built from an `AcpWindow` so the nudge never has to re-derive the ceiling.
 */
export interface HostPressureFacts {
  /** The model's full window — the denominator the host's own UI prints. */
  readonly rawLimit: number
  /** Where the host's automatic compaction actually triggers. */
  readonly ceiling: number
  /** Which side of `min(raw × ratio, raw − reserved − headroom)` bound it. */
  readonly byRatio: boolean
  readonly thresholdRatio: number
  readonly headroomTokens: number
  readonly outputReserved: number
  readonly source: 'provider' | 'mirror'
}

/**
 * The host's backend for this session: same-scope lookup first, then the
 * process-wide registry. Our own engine is never a candidate — on the host plane
 * it IS the `compaction` service, and reserving headroom from ourselves would
 * invent a ceiling nobody enforces.
 */
function findHostProvider(agent: Agent): HostProviderFound | null {
  const direct = realmCompactionProvider(agent)
  if (direct !== null && !isSelf(direct)) return { probe: direct, via: 'scope' }
  for (const candidate of mountedCompactionProviders(agent.ctx)) {
    if (!isSelf(candidate)) return { probe: candidate, via: 'registry' }
  }
  return null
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
export function hostPressureFor(
  agent: Agent,
  provider: string,
  model: string,
  mode: HostPressureMode,
  overrides?: { headroomTokens?: number, thresholdRatio?: number },
): HostPressure | null {
  if (mode === 'off') return null

  const read = mode === 'detect' ? findHostProvider(agent)?.probe ?? null : null
  // detect with NO provider mounted: nothing will ever auto-compact this
  // session, so reserving host headroom would shrink the denominator for a
  // ceiling nobody enforces. Absence is information — do not guess.
  if (mode === 'detect' && read === null) return null

  // Structural identity, not `instanceof`: the host package is a peer we do not
  // bundle, and a minified build could rename the class. `config` with two
  // finite policy fields is what `resolveConfig` guarantees; the class name is
  // only a second opinion for a foreign provider that shares the service key.
  const config = read?.config
  const looksLikeBasic = config !== undefined
    && (positiveInt(config.headroomTokens) || ratio(config.thresholdRatio))
    && (read?.constructor?.name ?? '').toLowerCase().includes('basic')

  if (looksLikeBasic && config !== undefined) {
    const routed = Array.isArray(config.modelPolicies)
      ? config.modelPolicies.map(entry => policyOf(entry, provider, model)).find(Boolean)
      : undefined
    const headroomTokens = overrides?.headroomTokens
      ?? routed?.headroomTokens
      ?? (positiveInt(config.headroomTokens) ? config.headroomTokens : HOST_HEADROOM_DEFAULT)
    const thresholdRatio = overrides?.thresholdRatio
      ?? routed?.thresholdRatio
      ?? (ratio(config.thresholdRatio) ? config.thresholdRatio : HOST_THRESHOLD_RATIO_DEFAULT)
    return { headroomTokens, thresholdRatio, source: 'provider' }
  }

  if (mode === 'detect' && read !== null) {
    // A compaction provider exists but we cannot read a policy from it — assume
    // nothing about its line, and keep the raw (output-reservation-only) math.
    return null
  }

  return {
    headroomTokens: overrides?.headroomTokens ?? HOST_HEADROOM_DEFAULT,
    thresholdRatio: overrides?.thresholdRatio ?? HOST_THRESHOLD_RATIO_DEFAULT,
    source: 'mirror',
  }
}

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
export function hostPressureDiag(agent: Agent, mode: HostPressureMode): string {
  if (mode === 'off') return 'off (window minus output reservation)'
  if (mode === 'mirror') return 'mirrored host defaults (provider not probed)'
  const scope = realmCompactionProvider(agent)
  const found = findHostProvider(agent)
  if (found === null) {
    return scope === null
      ? 'no compaction provider in this scope or in any realm'
      : 'ACP answers compaction in this scope, and no host backend is mounted in any realm'
  }
  const name = found.probe.constructor?.name || 'anonymous'
  // The channel matters as much as the object: "registry" is the web-app shape
  // (host basic lives in a preset realm, only the process-wide registry sees it).
  const where = found.via === 'registry' ? ' via the process registry' : ' in this scope'
  const config = found.probe.config
  if (config === undefined) return `provider ${name}${where}: no readable config property`
  if (!positiveInt(config.headroomTokens) && !ratio(config.thresholdRatio)) {
    return `provider ${name}${where}: config carries neither headroomTokens nor thresholdRatio`
  }
  if (!name.toLowerCase().includes('basic')) return `provider ${name}${where}: not recognised as compaction-basic`
  return `provider ${name}${where} (exact)`
}

/**
 * The output cap THIS request actually carries, from the newest `request/header`
 * event. The host's own reservation is `header.config.maxTokens ?? defaultMaxTokens
 * ?? 0` — a request-level cap (a UI or per-call override) beats the adapter's
 * default, and the adapter records in `adapterDefaults` that it filled the value
 * itself. Reading the header rather than the probe is what keeps ACP's
 * denominator honest when the operator raises the output cap by hand.
 *
 * Walks the log backwards (the newest header wins) and caches per session until
 * the log grows, because this runs inside `agent/pre-step` on every step and
 * the log can hold tens of thousands of events.
 */
const headerCache = new WeakMap<object, { logLength: number, maxTokens: number | null }>()

export function liveRequestMaxTokens(agent: Agent): number | null {
  let events: readonly { type: string, data?: unknown }[]
  try {
    events = sessionEventsOf(agent.session) as readonly { type: string, data?: unknown }[]
  } catch {
    return null
  }
  const cached = headerCache.get(agent.session as unknown as object)
  if (cached !== undefined && cached.logLength === events.length) return cached.maxTokens

  let maxTokens: number | null = null
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'request/header') continue
    const header = (event.data as { header?: { config?: { maxTokens?: unknown } } } | undefined)?.header
    const value = header?.config?.maxTokens
    maxTokens = positiveInt(value) ? value : null
    break
  }
  headerCache.set(agent.session as unknown as object, { logLength: events.length, maxTokens })
  return maxTokens
}

/**
 * The host's trigger line for one route, in tokens — the number ACP should use
 * as its pressure denominator. Returns null when there is no ceiling to apply
 * (mode off, or an unreadable provider), so callers keep the previous math.
 *
 * `reserved` is the output reservation the provider charges to the same window
 * (request-level cap first, then the adapter default); `rawLimit` is the total
 * model window before any subtraction.
 */
export function hostPressureCeiling(
  rawLimit: number,
  reserved: number,
  pressure: HostPressure | null,
): number | null {
  if (pressure === null) return null
  const messageBudget = rawLimit - reserved
  if (messageBudget <= 0) return null
  const pressureBudget = messageBudget - pressure.headroomTokens
  if (pressureBudget <= 0) return null
  return Math.floor(Math.min(rawLimit * pressure.thresholdRatio, pressureBudget))
}

/**
 * Read the ceiling back out of a resolved window, for the nudge line.
 *
 * The window is the only place the arithmetic survives (see `applyHostCeiling`),
 * so a caller that wants to TELL the model where the host will take the session
 * derives its facts here rather than re-probing the provider.
 */
export function hostPressureFacts(window: AcpWindow): HostPressureFacts | null {
  if (window.hostHeadroom === undefined || window.hostThresholdRatio === undefined) return null
  return {
    rawLimit: window.rawLimit ?? window.limit,
    ceiling: window.limit,
    byRatio: window.hostCeilingByRatio === true,
    thresholdRatio: window.hostThresholdRatio,
    headroomTokens: window.hostHeadroom,
    outputReserved: window.outputReserved ?? 0,
    source: window.hostPressureSource ?? 'mirror',
  }
}
