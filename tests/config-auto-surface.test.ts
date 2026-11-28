/**
 * `autoTools` / `autoCommand` are the operator's opt-out for the two surfaces
 * the plugin contributes (README config table: "register the three model tools
 * on `ctx.tools`" / "register the `/acp-prune` command on `ctx.commands`").
 *
 * They stopped working in d28e8cc: that commit rewrote the activation blocks to
 * survive the cold-start registration race and dropped the `if (config.autoX)`
 * guards, so both surfaces were registered unconditionally ever since — and the
 * `agent/pre-step` self-heal re-added them on every step after a realm rebuild,
 * which is worse than the activation bug because a deliberately opted-out
 * surface came back to life on its own.
 *
 * These tests mount the engine against stub registries that record every insert.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { AcpCompactionEngine } from '../src/index.ts'
import { buildTextSession } from './helpers.ts'

/** Recording stand-in for `dsh-tools`: `register()` returns a disposer, `get()` says "nothing present". */
class RecordingTools {
  inserted: string[] = []
  register(definition: { name: string }) {
    this.inserted.push(definition.name)
    return () => {}
  }
  get(): undefined {
    return undefined
  }
}

class RecordingCommands {
  inserted: string[] = []
  register(definition: { name: string }) {
    this.inserted.push(definition.name)
    return () => {}
  }
  find(): undefined {
    return undefined
  }
}

async function mount(config: Record<string, unknown> = {}) {
  const tools = new RecordingTools()
  const commands = new RecordingCommands()
  const root = new Context()
  root.provide('tools' as never, tools as never)
  root.provide('commands' as never, commands as never)
  let engine: AcpCompactionEngine | undefined
  const fiber = root.plugin((ctx) => {
    engine = new AcpCompactionEngine(ctx, config as never)
  })
  await fiber
  if (engine === undefined) throw new Error('engine did not mount')
  return { root, fiber, tools, commands }
}

/** One `agent/pre-step` pass; `next()` returns a plain enter so the nudge path is not exercised. */
async function runPreStep(root: Context, agent: unknown): Promise<void> {
  await root.waterfall(
    'agent/pre-step' as never,
    { agent } as never,
    async () => ({ kind: 'enter', messages: [] }) as never,
  )
}

test('the default composition registers both surfaces', async () => {
  const { fiber, tools, commands } = await mount()
  try {
    assert.deepEqual(tools.inserted.sort(), ['acp_status', 'compress', 'recall'])
    assert.deepEqual(commands.inserted, ['acp-prune'])
  } finally {
    await fiber.dispose()
  }
})

test('autoTools: false registers no model tools (the command still lands)', async () => {
  const { fiber, tools, commands } = await mount({ autoTools: false })
  try {
    assert.deepEqual(tools.inserted, [], 'autoTools: false must not insert any tool')
    assert.deepEqual(commands.inserted, ['acp-prune'])
  } finally {
    await fiber.dispose()
  }
})

test('autoCommand: false registers no slash command (the tools still land)', async () => {
  const { fiber, tools, commands } = await mount({ autoCommand: false })
  try {
    assert.deepEqual(commands.inserted, [], 'autoCommand: false must not insert the command')
    assert.deepEqual(tools.inserted.sort(), ['acp_status', 'compress', 'recall'])
  } finally {
    await fiber.dispose()
  }
})

test('the pre-step self-heal honours the opt-out instead of resurrecting the surface', async () => {
  // The stub registries answer "nothing present", which is the signature of a
  // realm the host rebuilt — with the guards gone the heal re-registers the
  // whole surface on every step.
  const { root, fiber, tools, commands } = await mount({ autoTools: false, autoCommand: false })
  try {
    await runPreStep(root, { session: buildTextSession(4) })
    await runPreStep(root, { session: buildTextSession(4) })
    assert.deepEqual(tools.inserted, [], 'an opted-out tool surface must stay opted out across steps')
    assert.deepEqual(commands.inserted, [], 'an opted-out command must stay opted out across steps')
  } finally {
    await fiber.dispose()
  }
})
