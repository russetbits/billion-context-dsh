/**
 * Host-compatibility contract.
 *
 * The plugin claims the 0.4.0 host release line (`engines.dsh` and the
 * `@deepseek-ai/dsh-*` seam peer band are both `>=0.4.0-0 <0.5.0-0`, devDep
 * baseline `0.4.0-alpha.1`, verified on the installed host). What that claim actually rests on is four host
 * facts the engine cannot see at compile time, plus a band that still contains the
 * baseline it was verified against. This file pins them.
 *
 * Run against the installed host with:
 *   DSH_HOST_MODULES=<host>/node_modules npm test
 * Without the probe the host-tree tests skip HONESTLY (see NC-1 in
 * tests/native-compact-language.test.ts — a silent pass here would be the failure mode).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import semver from 'semver'
import { PTC_MARKERS } from '../src/ptc.ts'

const require = createRequire(import.meta.url)
const HOST_MODULES = process.env.DSH_HOST_MODULES
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

/** Reads one host package's shipped source, or undefined when the probe has no host tree. */
const hostSource = (name: string): string | undefined => {
  if (!HOST_MODULES) return undefined
  try {
    return readFileSync(require.resolve(`${HOST_MODULES}/@deepseek-ai/${name}/lib/index.js`), 'utf8')
  } catch {
    return undefined
  }
}
const hostVersion = (name: string): string | undefined => {
  if (!HOST_MODULES) return undefined
  try {
    return JSON.parse(readFileSync(require.resolve(`${HOST_MODULES}/@deepseek-ai/${name}/package.json`), 'utf8')).version as string
  } catch {
    return undefined
  }
}

test('HC-1: a cordis waterfall listener can only mutate the payload IN PLACE', async () => {
  // The whole `nativeCompactLanguage` interception is an in-place element swap, because
  // cordis hands every listener the SAME payload reference: 4.0.6 builds
  // `next = () => (cbs.shift() ?? inner)(...args)` on one shared `args` array
  // (`@deepseek-ai/cordis/lib/index.js:317`), and 4.2.0's `waterfall()` does
  // `Reflect.apply(hook.callback, thisArg, [...args, next])` from that same `args`.
  // Neither hands a listener a slot it can overwrite.
  //
  // The FINAL callback is a different contract, and 4.2.0 changed it: `dispatch()`
  // calls `inner()` with NO arguments once the listener chain is exhausted. That is
  // harmless for this engine because the host passes a closure that already captured
  // `options` — `ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(
  // options, prepared))` in `dsh-llm` — and it is why the assertions below read the
  // payload object instead of a parameter of the last callback.
  const ctx = new Context()
  const payload = { messages: ['host'], swappedBy: '' as string }
  let downstream: { sameObject: boolean; messages: string[]; swappedBy: string } | undefined
  // Same registration channel the engine uses (`ctx.on('llm/stream', …)`, src/index.ts:1139).
  ;(ctx as never as { on(name: string, listener: (...args: never[]) => unknown): void }).on('llm/stream', (p: unknown, next: () => unknown) => {
    const target = p as typeof payload
    // Re-assigning the parameter is invisible downstream…
    const reassigned = { ...target, messages: ['reassigned'] }
    void reassigned
    // …while mutating the object the slots point at is not.
    target.swappedBy = 'this listener'
    return next()
  })
  ;(ctx as never as { on(name: string, listener: (...args: never[]) => unknown): void }).on('llm/stream', (p: unknown, next: () => unknown) => {
    const target = p as typeof payload
    downstream = { sameObject: target === payload, messages: [...target.messages], swappedBy: target.swappedBy }
    return next()
  })
  let finalReceivedArgs = -1
  await ctx.events.waterfall('llm/stream', payload, (...args: unknown[]) => {
    finalReceivedArgs = args.length
    return undefined
  })
  assert.deepEqual(
    downstream,
    { sameObject: true, messages: ['host'], swappedBy: 'this listener' },
    'the next listener sees the in-place mutation, and sees the messages the reassigned copy never replaced',
  )
  assert.equal(finalReceivedArgs, 0, 'cordis 4.2.0 calls the final callback with no arguments')
})

test('HC-2: the host still routes the stream through the llm/stream waterfall', async (t) => {
  const llm = hostSource('dsh-llm')
  if (llm === undefined) return t.skip(HOST_MODULES ? `no dsh-llm under ${HOST_MODULES}` : 'DSH_HOST_MODULES is not set — the installed host is not probed')
  // `dsh-llm` 0.2.2 line :2402, 0.2.3 line :2442 — the same statement, a different line.
  assert.ok(
    /waterfall\(\s*this\s*,\s*["']llm\/stream["']\s*,\s*options/.test(llm),
    'the stream call no longer goes through ctx.waterfall(this, "llm/stream", options, …) — a listener can no longer reach the request, so nativeCompactLanguage and the PTC re-render both stop working',
  )
})

test('HC-3: the host backend still appends a marker-bearing instruction', async (t) => {
  const basic = hostSource('dsh-compaction-basic')
  if (basic === undefined) return t.skip(HOST_MODULES ? `no dsh-compaction-basic under ${HOST_MODULES}` : 'DSH_HOST_MODULES is not set — the installed host is not probed')
  assert.ok(basic.includes('You are performing a CONTEXT CHECKPOINT COMPACTION'),
    'the instruction we rewrite has lost its marker sentence — the rewrite silently restores English summaries with every unit test green')
  assert.ok(/deepFreeze\(/.test(basic), 'the backend no longer freezes the appended instruction carrier — re-check that replacing the array element is still the right interception')
  const llm = hostSource('dsh-llm')
  assert.ok(llm === undefined || !llm.includes('You are performing a CONTEXT CHECKPOINT COMPACTION'),
    'the instruction moved out of compaction-basic — the rewrite targets the wrong module')
})

test('HC-4: the peer band still contains the devDep baseline and the installed host', () => {
  const checked: string[] = []
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    const baseline = pkg.devDependencies[name]
    if (baseline === undefined) continue // a peer we never install (compaction-basic is the host's own) is not baselined here
    // The devDep is a RANGE (`~3.20.0-alpha.1`) or an exact version; the claim is about the
    // version that range resolves to, so compare its floor, not the range text.
    const resolved = semver.minVersion(baseline)
    assert.ok(resolved !== null, `${name}: devDep "${baseline}" is not a parseable range`)
    checked.push(name)
    assert.ok(semver.satisfies(resolved.version, range, { includePrerelease: true }),
      `${name}: devDep baseline ${resolved} (the previous host line) falls outside the peer range ${range} — the two-host-version claim is false on that package`)
    const installed = hostVersion(name)
    if (installed !== undefined) {
      assert.ok(semver.satisfies(installed, range, { includePrerelease: true }),
        `${name}: the installed host ships ${installed}, outside the peer range ${range}`)
    }
  }
  assert.ok(checked.length >= 5, 'the self-check must cover the seam packages, not silently nothing')
})

test('HC-5: compaction-basic keeps its 0.8 default pressure line — the nudge footer names it', async (t) => {
  // The nudge footer tells the model WHERE the host takes over ("at the host's own
  // 0.8 × window line it rewrites over-budget tool results IN PLACE"). That sentence
  // is only honest while 0.8 is the host's published default; if the host moves the
  // line, the copy mis-states a deadline the model is acting on. Pinned by reading
  // the host source, not by reading its config — the plugin never reads or writes
  // host behavior (a review pass), it only refuses to quote a stale number.
  const source = hostSource('dsh-compaction-basic')
  if (source === undefined) { await t.skip('no host tree (set DSH_HOST_MODULES)'); return }
  const match = /DEFAULT_THRESHOLD_RATIO\s*=\s*([.\d]+)/.exec(source)
  assert.ok(match !== null, 'compaction-basic no longer defines DEFAULT_THRESHOLD_RATIO by name — find the new constant and update the footer copy')
  assert.equal(Number(match![1]), 0.8, `host default pressure line moved to ${match![1]} — update the nudge footer sentence and this pin together`)
})

test('HC-6: the PTC executor still ships the two markers the plugin detects it by', async (t) => {
  // src/ptc.ts decides whether the session runs in code mode by scanning the
  // assembled system prompt for two host sentences (`is the only tool you can
  // call directly`, `## Writing code for run_code`). Detection is the ONLY way
  // the plugin knows to rewrite the model-visible call shapes into
  // `await tools.compress({…})`; when either sentence is reworded the detection
  // silently returns false, the model gets the native tool schema in a mode that
  // cannot execute it, and — because the host parses an unknown call name as
  // assistant TEXT (rule 21) — there is no error anywhere to notice. Pin the
  // marker text to the package that actually emits it.
  const source = hostSource('dsh-tool-executor-ptc')
  if (source === undefined) { await t.skip(HOST_MODULES ? `no dsh-tool-executor-ptc under ${HOST_MODULES}` : 'DSH_HOST_MODULES is not set — the installed host is not probed'); return }
  // Read the markers from src/ptc.ts itself: the probe must follow a rename of
  // the constants, and a marker list that goes empty would pass vacuously.
  assert.ok(PTC_MARKERS.length >= 2, `src/ptc.ts detection is built on ${PTC_MARKERS.length} marker(s) — a one-marker scan cannot tell code mode apart from a stray sentence`)
  for (const marker of PTC_MARKERS) {
    assert.ok(source.includes(marker), `the PTC executor no longer emits "${marker}" — src/ptc.ts detection goes blind and every ACP call in code mode becomes silent assistant text`)
  }
})
