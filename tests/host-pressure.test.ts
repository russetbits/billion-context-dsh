/**
 * HP — the host backend's pressure line, read rather than guessed.
 *
 * Why these numbers matter in the wild: a 262144-window route with the host's
 * 65536 headroom default and NO request-level output cap triggers the host at
 * 196608 (75% of the window), while the engine's own denominator used to be
 * 262144 — pressure read as 30% when the host was about to take the session.
 * Raise the output cap to 65536 by hand and the host line drops to 131072 (50%),
 * which is exactly the number an operator had to write into `modelContextLimit`
 * by hand before this existed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  HOST_HEADROOM_DEFAULT,
  HOST_THRESHOLD_RATIO_DEFAULT,
  hostPressureCeiling,
  hostPressureFor,
  hostPressureDiag,
  liveRequestMaxTokens,
} from '../src/host-pressure.ts'

type FakeAgent = {
  ctx?: { get?: (key: string) => unknown }
  session?: { snapshotEvents?: () => readonly unknown[] }
}

function agentWithCompaction(provider: unknown): FakeAgent {
  return { ctx: { get: (key: string) => (key === 'compaction' ? provider : undefined) } }
}

function agentWithEvents(events: readonly unknown[]): FakeAgent {
  return { session: { snapshotEvents: () => events } }
}

const BASIC = { constructor: { name: 'BasicCompactionEngine' } }

test('HP-1: a mounted compaction-basic answers with its own numbers', () => {
  const agent = agentWithCompaction({
    ...BASIC,
    config: { headroomTokens: 16384, thresholdRatio: 0.7 },
  })
  assert.deepEqual(
    hostPressureFor(agent as never, 'strata', 'm', 'detect'),
    { headroomTokens: 16384, thresholdRatio: 0.7, source: 'provider' },
  )
})

test('HP-2: an exact modelPolicies entry beats the defaults for that route only', () => {
  const provider = {
    ...BASIC,
    config: {
      headroomTokens: 65536,
      thresholdRatio: 0.8,
      modelPolicies: [
        { provider: 'other', model: 'm', headroomTokens: 8192, thresholdRatio: 0.5 },
        { provider: 'strata', model: 'm', headroomTokens: 32768, thresholdRatio: 0.9 },
      ],
    },
  }
  const agent = agentWithCompaction(provider)
  assert.deepEqual(
    hostPressureFor(agent as never, 'strata', 'm', 'detect'),
    { headroomTokens: 32768, thresholdRatio: 0.9, source: 'provider' },
  )
  assert.deepEqual(
    hostPressureFor(agent as never, 'other', 'x', 'detect'),
    { headroomTokens: 65536, thresholdRatio: 0.8, source: 'provider' },
    'a route with no entry falls back to the service defaults',
  )
})

test('HP-3: our own engine answering `compaction` is not the host', () => {
  const agent = agentWithCompaction({
    constructor: { name: 'AcpCompactionEngine' },
    config: { headroomTokens: 65536, thresholdRatio: 0.8 },
  })
  assert.equal(hostPressureFor(agent as never, 'p', 'm', 'detect'), null)
})

test('HP-4: a compaction provider we cannot read yields no ceiling', () => {
  assert.equal(hostPressureFor(agentWithCompaction({ constructor: { name: 'Foreign' } }) as never, 'p', 'm', 'detect'), null)
  assert.equal(hostPressureFor(agentWithCompaction(undefined) as never, 'p', 'm', 'detect'), null)
})

test('HP-5: off refuses to look, mirror answers the host defaults without a provider', () => {
  const agent = agentWithCompaction({ ...BASIC, config: { headroomTokens: 1, thresholdRatio: 0.1 } })
  assert.equal(hostPressureFor(agent as never, 'p', 'm', 'off'), null)
  assert.deepEqual(
    hostPressureFor(agentWithCompaction(undefined) as never, 'p', 'm', 'mirror'),
    { headroomTokens: HOST_HEADROOM_DEFAULT, thresholdRatio: HOST_THRESHOLD_RATIO_DEFAULT, source: 'mirror' },
  )
})

test('HP-6: operator overrides beat both the read value and the mirror', () => {
  const agent = agentWithCompaction({ ...BASIC, config: { headroomTokens: 65536, thresholdRatio: 0.8 } })
  assert.deepEqual(
    hostPressureFor(agent as never, 'p', 'm', 'detect', { headroomTokens: 4096, thresholdRatio: 0.6 }),
    { headroomTokens: 4096, thresholdRatio: 0.6, source: 'provider' },
  )
})

test('HP-7: the ceiling reproduces the host formula, both measured calibers', () => {
  const p = { headroomTokens: 65536, thresholdRatio: 0.8, source: 'provider' as const }
  // No output cap (the profile dropped maxTokens): min(209715, 196608) = 196608.
  assert.equal(hostPressureCeiling(262144, 0, p), 196608)
  // A hand-raised 65536 output cap: min(209715, 131072) = 131072 — the host UI's 50%.
  assert.equal(hostPressureCeiling(262144, 65536, p), 131072)
  // The ratio term wins when headroom is small enough to leave it the tighter
  // constraint: min(262144×0.5, 262144−8192) = 131072.
  assert.equal(hostPressureCeiling(262144, 0, { headroomTokens: 8192, thresholdRatio: 0.5, source: 'provider' }), 131072)
  // A short window whose headroom eats the whole message budget answers null —
  // the host would throw TargetPressureConfigError there, and the engine must
  // keep its own denominator rather than invent one.
  assert.equal(hostPressureCeiling(8192, 1024, p), null)
  // Degenerate reservations answer null, and the caller keeps its own math.
  assert.equal(hostPressureCeiling(262144, 262144, p), null)
  assert.equal(hostPressureCeiling(262144, 65536, { ...p, headroomTokens: 262144 }), null)
  assert.equal(hostPressureCeiling(262144, 0, null), null)
})

test('HP-8: the newest request header names this request\'s output cap', () => {
  const events = [
    { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm', maxTokens: 65536 } } } },
    { type: 'assistant/message', data: {} },
    { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, adapterDefaults: { maxTokens: true } } } },
  ]
  // Walk back to the newest header, so a later request that dropped the cap
  // (the profile deleted maxTokens) is what the reservation reflects.
  assert.equal(liveRequestMaxTokens(agentWithEvents(events) as never), null)
  assert.equal(
    liveRequestMaxTokens(agentWithEvents([events[0]]) as never),
    65536,
    'a header that carries the cap must be read, not re-probed',
  )
  assert.equal(liveRequestMaxTokens(agentWithEvents([{ type: 'developer/message', data: {} }]) as never), null)
  assert.equal(liveRequestMaxTokens({} as never), null, 'a session with no event reader degrades, never throws')
})

test('HP-9: the diag names WHICH object a detection found — the two silent failures look identical', () => {
  // ACP answering its own service and the host backend being unreachable from
  // this scope both end as "no ceiling"; only the diag tells them apart.
  assert.match(
    hostPressureDiag(agentWithCompaction({ constructor: { name: 'AcpCompactionEngine' } }) as never, 'detect'),
    /ACP answers compaction in this scope, and no host backend is mounted/,
  )
  assert.match(
    hostPressureDiag(agentWithCompaction(null) as never, 'detect'),
    /no compaction provider in this scope or in any realm/,
  )
  assert.match(
    hostPressureDiag(agentWithCompaction({ ...BASIC, config: { headroomTokens: 65536, thresholdRatio: 0.8 } }) as never, 'detect'),
    /BasicCompactionEngine in this scope \(exact\)/,
  )
  assert.match(
    hostPressureDiag(agentWithCompaction({ constructor: { name: 'BasicThing' }, config: {} }) as never, 'detect'),
    /carries neither headroomTokens nor thresholdRatio/,
  )
  // A provider whose class name no longer contains "Basic" but whose config is
  // readable: the lookup refuses to assume, and the diag must say exactly that.
  assert.match(
    hostPressureDiag(agentWithCompaction({ constructor: { name: 'RenamedBackend' }, config: { headroomTokens: 1 } }) as never, 'detect'),
    /not recognised as compaction-basic/,
  )
  assert.match(hostPressureDiag(agentWithCompaction(undefined) as never, 'mirror'), /mirrored host defaults/)
  assert.match(hostPressureDiag(agentWithCompaction(undefined) as never, 'off'), /^off/)
})

/**
 * The web-app shape: the caller's scope answers `compaction` with OUR engine
 * (the root plane took the service when `dsh-web-app` disabled the root basic),
 * while the host backend is mounted realm-local inside the preset group. cordis
 * refuses to fall back across that isolation boundary, so the only read channel
 * is the process-wide registry — which is what cordis' own `reflect.notify`
 * walks.
 */
function agentWithRegistry(scopeAnswer: unknown, provisions: readonly unknown[]): FakeAgent {
  return {
    ctx: {
      get: (key: string) => (key === 'compaction' ? scopeAnswer : undefined),
      registry: { values: () => [{ fibers: [{ provisions }] }] },
    },
  }
}

const SELF = { constructor: { name: 'AcpCompactionEngine' }, config: { headroomTokens: 65536, thresholdRatio: 0.8 } }

test('HP-10: a realm-local host backend is found through the registry when the scope answers with ACP', () => {
  const basic = { ...BASIC, config: { headroomTokens: 24576, thresholdRatio: 0.7 } }
  const agent = agentWithRegistry(SELF, [
    { name: 'compaction', value: SELF },
    { name: 'tools', value: {} },
    { name: 'compaction', value: basic },
  ])
  assert.deepEqual(
    hostPressureFor(agent as never, 'strata', 'qwen3.8-flash', 'detect'),
    { headroomTokens: 24576, thresholdRatio: 0.7, source: 'provider' },
    'the non-self provision is the host backend',
  )
  assert.match(hostPressureDiag(agent as never, 'detect'), /BasicCompactionEngine via the process registry \(exact\)/)
})

test('HP-11: a registry holding only ACP is still "no host backend" — absence is not a guess', () => {
  const agent = agentWithRegistry(SELF, [{ name: 'compaction', value: SELF }])
  assert.equal(hostPressureFor(agent as never, 'p', 'm', 'detect'), null)
  assert.match(hostPressureDiag(agent as never, 'detect'), /no host backend is mounted in any realm/)
  // A registry we cannot read degrades instead of throwing.
  assert.equal(hostPressureFor({ ctx: { registry: {} } } as never, 'p', 'm', 'detect'), null)
})

/**
 * The minify trap that made the whole detection read as "no host backend" on the
 * live host: `dist/index.js` is a tsup bundle, so `constructor.name` is
 * `_AcpCompactionEngine` and the old `=== 'AcpCompactionEngine'` test missed,
 * handing ACP's own instance to the reader as the host's backend. The marker
 * field is the check that survives minification.
 */
test('HP-12: a minified class name must not let our own engine pass as the host', () => {
  const minifiedSelf = {
    constructor: { name: '_AcpCompactionEngine' },
    config: { hostPressureMode: 'detect', modelContextLimit: undefined },
  }
  assert.equal(hostPressureFor(agentWithCompaction(minifiedSelf) as never, 'p', 'm', 'detect'), null)
  const markedSelf = {
    constructor: { name: 'WhateverTheBundlerRenamedItTo' },
    acpEngine: true,
    config: { headroomTokens: 65536, thresholdRatio: 0.8 },
  }
  assert.equal(
    hostPressureFor(agentWithRegistry(markedSelf, [{ name: 'compaction', value: markedSelf }]) as never, 'p', 'm', 'detect'),
    null,
    'the marker wins even when the name is unrecognisable',
  )
  assert.match(hostPressureDiag(agentWithCompaction(minifiedSelf) as never, 'detect'), /ACP answers compaction in this scope/)
  // A minified HOST class is still recognised: the name test is case-insensitive
  // and substring-based, so `_BasicCompactionEngine` qualifies.
  const minifiedBasic = {
    constructor: { name: '_BasicCompactionEngine' },
    config: { headroomTokens: 16384, thresholdRatio: 0.8 },
  }
  assert.deepEqual(
    hostPressureFor(agentWithCompaction(minifiedBasic) as never, 'p', 'm', 'detect'),
    { headroomTokens: 16384, thresholdRatio: 0.8, source: 'provider' },
  )
})
