/**
 * Test helpers — build detached sessions with realistic message logs.
 * Uses `Session.fromData` over an array-backed Session data (no DSH runtime needed).
 */

import { Context } from '@deepseek-ai/cordis'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionId, SessionLogOffset, buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData, SessionData, SessionDataCreateOptions, SessionDataReadOptions, SessionDataWriteOptions,
} from '@deepseek-ai/dsh-session-data'
import { Session as DetachedSession, SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createCore, type CompressionCore } from '../src/kernel/index.ts'

/**
 * A detached Session with an empty log — the 0.3.0 replacement for the
 * `Session.create(id)` static factory that DSH removed.
 *
 * DSH 0.3.0 constructs Sessions from writable Session data (`Session.fromData`)
 * and hands creation to the `sessionData` service. A unit test does not mount
 * that service: `ArraySessionData` only ever calls it for registered Session
 * state (`getState`/`getStates`), which this engine keeps in its own
 * `AcpStateStore`, so an empty stand-in is enough and keeps the fixture free of
 * a Cordis realm. If a future test reads registered Session state, it must mount
 * `@deepseek-ai/dsh-session-data-persisted` instead.
 *
 * `mode: 'create'` is what `Session.create` used to mean: a fresh Session that
 * replays its seed and appends the marker creation requires.
 *
 * Pass a `ctx` from {@link hostedContext} when the test reads REGISTERED Session
 * state (`session.requestContext()`): DSH 0.3.0 resolves that state through the
 * `sessionData` service, so the data must be bound to a real service instance
 * instead of the empty stand-in.
 */
export function createTestSession(id = 'test-session', ctx?: Context): Session {
  const sessionId = SessionId(id)
  const header = buildSessionHeader(sessionId)
  const log = checkSessionLog(sessionId, header, undefined, SessionLogOffset(0), 'create')
  const data = new ArraySessionData(log, ctx === undefined ? {} as never : ctx.sessionData)
  return DetachedSession.fromData(data, { mode: 'create' })
}

/**
 * In-memory `sessionData` service for fixtures that need registered Session
 * state. It owns the state registry (the fold `requestContext()` and every
 * projection cell read) and serves no stored Session: `open` refuses, so a
 * fixture never touches a persistence backend it does not have.
 */
class FixtureSessionDataService extends SessionDataService {
  protected async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    const log = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
    return new ArraySessionData(log, this)
  }

  open(_id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<never> {
    return Promise.reject(new Error('the test fixture serves no stored Session'))
  }
}

/** The host services a fixture reads through, mounted on one fresh {@link Context}. */
export interface HostedFixture {
  ctx: Context
  registry: SessionProjectionRegistry
  meter: TokenMeter
}

/**
 * Mount the real host services a fixture needs, in dependency order:
 * `sessionData` (state registry) → `sessionProjections` (injects `sessionData`)
 * → `tokenMeter` (injects `sessionProjections`, registers `tokenUsage` /
 * `contextBreakdown`) → `sessions` (registers `requestContext` / `requestHeader`
 * / `toolHistory` state definitions).
 *
 * DSH 0.3.0 made all of these `Service`s with declared injections, so mounting
 * the consumer alone leaves `ctx.<service>` undefined: the projection registry
 * silently does not install without `sessionData` under it.
 */
export async function hostedContext(): Promise<HostedFixture> {
  const ctx = new Context()
  await ctx.plugin(FixtureSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(SessionStore)
  return { ctx, registry: ctx.sessionProjections, meter: ctx.get('tokenMeter') as TokenMeter }
}

/**
 * The narrower fixture for tests that only read `requestContext()`: mount
 * `sessionData` (state registry) and `sessions` (which registers the
 * `requestContext` / `requestHeader` / `toolHistory` state definitions).
 *
 * Deliberately no `tokenMeter`: its `measure()` insists on a `step/start` event
 * before every `assistant/message`, and the compact fixtures here append
 * assistant messages without step boundaries. A test that prices claims mounts
 * {@link hostedContext} instead.
 */
export async function stateContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(FixtureSessionDataService)
  await ctx.plugin(SessionStore)
  return ctx
}

/**
 * A kernel for tests that are NOT about the benefit floor.
 *
 * `nudge.minFoldableTokens` (default 24,576) silences a nudge whose largest
 * pending tier cannot repay the interruption. That is the right default for a
 * real session and the wrong default for a fixture built from a dozen short
 * messages: the gate would swallow the very injection a pacing / tier /
 * territory test is trying to observe, and the test would fail for a reason it
 * does not claim to cover.
 *
 * The floor itself is covered explicitly by the CL-BF tests in
 * `tests/nudge.test.ts`, which set the value they mean to exercise.
 */
export function testCore(overrides: Parameters<typeof createCore>[0] = {}): CompressionCore {
  return createCore({ ...overrides, nudge: { minFoldableTokens: 0, ...overrides.nudge } } as never)
}

/** One message template: long enough to clear the kernel's min-compress gate
 *  (`compress.minCompressRange`, 1250 TOKENS since v0.3.0 — it used to be 5000 chars). */
const LONG = 'Authentication uses JWT access tokens with 15 minute expiry and refresh tokens stored in Redis with 30 day TTL, implemented in src/auth/login.ts with sliding-window rate limiting at 10 requests per minute. '.repeat(20)

export function longText(label: string, seed: number): string {
  return `${LONG} [${label} ${seed}]`
}

export function appendTurn(session: Session, turn: number): void {
  session.append('turn/start', { turn })
}

export function appendUser(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

/** A nudge row exactly as src/nudge.ts writes it (V4 producer kind). */
export function appendNudge(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:acp-nudge' },
  }), { surfaceOp: 'append' })
}
export function appendAssistant(session: Session, text: string, turn = 1, step = 1): void {
  session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
}

export function appendToolCall(session: Session, text: string, callId: string, turn = 1, step = 1, toolName = 'bash'): void {
  session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'text', text },
        { type: 'tool-call', id: callId, name: toolName, arguments: '{"command":"ls"}' },
      ],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
}

export function appendToolResult(session: Session, text: string, callId: string, turn = 1, step = 1): void {
  session.append('tool/result', {
    turn,
    step,
    message: {
      id: `res-${callId}`,
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }] }],
      source: { kind: 'tool', callId },
    },
  }, { surfaceOp: 'append' })
}

/**
 * An assistant message carrying MULTIPLE tool-call blocks in one content list —
 * the real DSH shape whose projection yields `${seq}#${callId}` CoreMessage
 * sub-ids (no bare `${seq}` ref; a legal range edge only on its START side —
 * issue #155).
 */
export function appendMultiToolCall(session: Session, text: string, callIds: readonly string[], turn = 1, step = 1): void {
  session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'text', text },
        ...callIds.map((id) => ({ type: 'tool-call', id, name: 'bash', arguments: '{"command":"ls"}' })),
      ],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
}

/**
 * A tool result with EMPTY content (e.g. a grep/glob that matched nothing) —
 * the real DSH shape whose projection yields NO CoreMessage at all, so it
 * carries no kernel ref of any kind (issue #155). dsh-session accepts the
 * empty nested content array.
 */
export function appendEmptyToolResult(session: Session, callId: string, turn = 1, step = 1): void {
  session.append('tool/result', {
    turn,
    step,
    message: {
      id: `res-${callId}`,
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: callId, content: [] }],
      source: { kind: 'tool', callId },
    },
  }, { surfaceOp: 'append' })
}

/** A session with `count` alternating user/assistant text messages inside one open turn. */
export function buildTextSession(count: number, id: string = 'test-session', ctx?: Context): Session {
  const session = createTestSession(id, ctx)
  appendTurn(session, 1)
  for (let index = 0; index < count; index += 1) {
    if (index % 2 === 0) appendUser(session, longText('msg', index))
    else appendAssistant(session, longText('reply', index), 1, index)
  }
  return session
}

/** Short (~87-char, fixed-length) counterpart to buildTextSession: small enough that several messages fit under one decompress page's char budget, so paging/limit assertions are stable (issue #112). Callers must size the session AND compressed range to clear the kernel's compress gates — see the tools.test.ts decompress-limit test. */
export function buildShortTextSession(count: number): Session {
  const session = createTestSession('test-session')
  appendTurn(session, 1)
  for (let index = 0; index < count; index += 1) {
    const line = `short line ${String(index).padStart(3, '0')} ${'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(2)}`
    if (index % 2 === 0) appendUser(session, line)
    else appendAssistant(session, line, 1, index)
  }
  return session
}

/**
 * A kernel range view that offers the WHOLE surface as one span.
 *
 * Production feeds the range table the kernel's own `compressibleRanges`
 * (translated to surface seqs through the same view type). These tests target
 * the FILTER layer on top of that geometry — instruction barriers, the
 * protected tail, checkpoints, the system node — so one spanning range isolates
 * it from how the kernel happens to group messages. The ref→seq mapping and the
 * kernel grouping have their own test (region.test.ts, kernel range source).
 *
 * The ref names are arbitrary: only the mapping through `refs.byRef` matters.
 */
export function wholeSurfaceRangeView(
  session: Session,
): { ranges: { startRef: string; endRef: string }[]; refs: { byRef: Record<string, string> } } {
  const nodes = session.surface.nodes
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (first === undefined || last === undefined) return { ranges: [], refs: { byRef: {} } }
  return {
    ranges: [{ startRef: 'm00001', endRef: 'm00002' }],
    refs: { byRef: { m00001: String(first), m00002: String(last) } },
  }
}
