/**
 * The `foldFloorPct` composition key, end to end.
 *
 * The regression this pins: `src/config.ts` has read `input.foldFloorPct` since the
 * working-set floor landed, README documents the key with its default and the
 * "0 disables the guard" behavior — but the engine never put the value into the tool
 * environment, so every composition that set it was silently ignored and the floor
 * stayed at 0.15. Both halves are asserted here: the config normalization, and the
 * value actually arriving in the env that `foldPricingFor` is called with.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import AcpCompactionEngine, { resolveAcpConfig } from '../src/index.ts'
import { foldPricingFor, WORKING_SET_FLOOR_MAX_TOKENS } from '../src/config.ts'

async function mountEngine(config: Record<string, unknown>): Promise<AcpCompactionEngine> {
  let engine: AcpCompactionEngine | undefined
  const root = new Context()
  await root.plugin((ctx) => {
    engine = new AcpCompactionEngine(ctx, config as never)
  })
  if (engine === undefined) throw new Error('engine did not mount')
  return engine
}

test('foldFloorPct normalizes: absent stays absent, 0 disables, garbage fails fast', () => {
  assert.equal(resolveAcpConfig({}).foldFloorPct, undefined, 'absent ⇒ the engine default is applied inside foldPricingFor')
  assert.equal(resolveAcpConfig({ foldFloorPct: 0 }).foldFloorPct, 0, 'explicit 0 is honored (guard disabled)')
  assert.equal(resolveAcpConfig({ foldFloorPct: 0.3 }).foldFloorPct, 0.3)
  assert.throws(() => resolveAcpConfig({ foldFloorPct: 1.5 }), /between 0 and 1/)
  assert.throws(() => resolveAcpConfig({ foldFloorPct: Number.NaN }), /between 0 and 1/)
  // NaN would make every floor comparison NaN — the guard would stop refusing
  // anything instead of failing loudly, so this is a hard rejection, not a clamp.
})

test('foldFloorPct reaches the fold floor the tools price against (README promise)', async () => {
  const engine = await mountEngine({ foldFloorPct: 0.3 })
  assert.equal(engine.env.foldFloorPct, 0.3, 'the composition value must survive into the tool environment')
  const priced = foldPricingFor(engine.env)
  assert.equal(priced.floorTokens, WORKING_SET_FLOOR_MAX_TOKENS, '0.3 of the default 128K window is clamped to the one-KV-block ceiling')

  const off = await mountEngine({ foldFloorPct: 0 })
  assert.equal(foldPricingFor(off.env).floorTokens, undefined, '0 disables the working-set floor entirely')

  const plain = await mountEngine({})
  assert.equal(plain.env.foldFloorPct, undefined, 'no composition value ⇒ nothing injected')
  assert.equal(foldPricingFor(plain.env).floorTokens, WORKING_SET_FLOOR_MAX_TOKENS, 'the engine default (0.15 of 128K) still applies, clamped to the ceiling')
})
