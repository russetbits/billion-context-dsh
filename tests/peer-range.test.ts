import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import semver from 'semver'

// The peer contract spans the seam packages the plugin VALUE-imports at
// runtime (not type-only, so they must resolve to the host's copy, not a
// stale nested copy): dsh-compaction, dsh-session, dsh-llm, dsh-tools,
// dsh-settings, dsh-token-meter and dsh-compaction-tool-result-pruner. All of
// them publish the SAME version line (DSH releases them together) and share
// one range.
//
// THE 0.3.x LINE IS NO LONGER SUPPORTED — this band admits 0.4.0 ONLY. The
// 0.4.0 host replaced the error-only `agent/request-error` waterfall with
// `agent/request-finish` (the overflow recovery listens to it now) and moved
// other surfaces too (EventOptions objects, `:` service keys, Agent factory
// `start`). The engine's own source is written against the 0.4 API, so it
// cannot run on a 0.3.x host at all. That is a deliberate break with the
// earlier policy of keeping the last two host lines runnable at once: one
// build, one line, and this band states which line.
//
// WHY `0.4.0-0` IS THE FLOOR — node-semver sorts `0.4.0-0` ahead of ANY
// `0.4.0-x` prerelease (a numeric identifier precedes an alphanumeric one), so
// every 0.4.0 alpha / rc / final falls INSIDE the band while every 0.3.x
// version falls outside it. The floor also needs the `-0` suffix so the two
// evaluation modes agree: with the `-0` floor a plain-semver reader (pnpm's
// static peer check) admits 0.4.0-alpha.1, without it only the host gate's
// `includePrerelease: true` would. The ceiling `<0.5.0-0` keeps the next,
// unverified line out (house rule: no unverified line is ever admitted), and
// it rejects 0.5.0's own prereleases too, because `-0` sorts ahead of them.
// The package also declares `engines.dsh` with the same band: DSH ≥0.3.0
// gives an own `engines.dsh` range precedence over peerDependencies, so this
// one field is what admits a host release without editing 18 peer ranges.
//
// History kept because the traps are still real: ISSUE #136 floored the range
// at the 0.1.5 line for the strict `surfaceOp` replace dialect (`{ op, start,
// end }` below, `{ op, startSeq, endSeq }` above); that dialect is unchanged
// across the CURRENT band as well, pinned against real sessions by
// tests/surfaceop-dialect.test.ts. ISSUE #190 moved the ceiling to `<0.2.1-0`
// once DSH ≥0.1.6 shipped the pre-install peer gate, which semver-checks every
// `@deepseek-ai/dsh*` peer against the RUNNING host before installing
// anything. Both of those lines now sit BELOW the floor for the API-break
// reason above, not for a dialect reason.
//
// The assertions below call semver.satisfies with `{ includePrerelease: true }`
// — the EXACT option the host's pre-install gate uses (packages/boot/app-boot
// plugin-compatibility.ts, `evaluatePluginCompatibility`). Under plain
// satisfies() a mid-band prerelease such as 0.3.0-rc.1 is rejected by any range
// whose comparator does not name its [major,minor,patch] tuple; the `-0` floor
// names it, which is why the band satisfies both modes. Matching the host's
// evaluation is the point of the pin.
//
// Versions below come from `npm view @deepseek-ai/dsh-session versions` — the
// published line matches dsh-compaction / dsh-llm / dsh-tools exactly — and the
// current development baseline is the pinned devDep line `0.4.0-alpha.1`.

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
	peerDependencies: Record<string, string>
}

// The runtime VALUE-imported seam packages (matches what dist/index.js pulls
// in). cordis is also a peer but ships on a 4.x line and is NOT part of this
// seam version band, so it is excluded — the seam packages move in lockstep
// with the DSH host.
// dsh-settings is the service that owns the settings forms: the plugin talks
// to whichever surface the host offers (installSection on the ≤0.1.6 lines,
// the entry-addressed SettingsForms section on ≥0.1.7) and probes for it at
// startup, degrading cleanly when neither exists (issue #173 path). Both arms
// stay in the code, but no admitted host is below the band any more, so the
// SettingsForms arm is the one a 0.3.0 host takes.
const seamPeers = [
	'@deepseek-ai/dsh-compaction',
	'@deepseek-ai/dsh-session',
	'@deepseek-ai/dsh-llm',
	'@deepseek-ai/dsh-tools',
	'@deepseek-ai/dsh-settings',
	// `src/host-tokens.ts` value-imports `@deepseek-ai/dsh-token-meter/estimate`
	// — the host's own fixed-heuristic estimator, which replaced our copy of it
	// (rule 12: shadow claims must be priced by the host, never by a mirror that
	// can drift). The subpath exists on every published version of the package
	// (registry metadata checked across 0.1.7-alpha.2 through 0.2.3-alpha.3; the
	// `./estimate` export map is present again on the current 0.4.0-alpha.1
	// baseline), so the whole seam band resolves it, and the host ships the
	// package as a direct dependency of `dsh` itself.
	'@deepseek-ai/dsh-token-meter',
	// `src/tool-result-truncate.ts` value-imports `PRUNE_MARKER`,
	// `ToolResultPruner`, `codePointLength` and `resolveConfig` from the host
	// pruner package. Its peer floor used to be `>=0.2.3-alpha.2` — set when the
	// feature landed, not from verification — and because the host's install gate
	// semver-checks every `@deepseek-ai/dsh-*` peer against the RUNNING host
	// version, that floor rejected installs on any 0.2.2 host. The published
	// `lib/index.js` and `lib/types/index.d.ts` were byte-identical on
	// 0.2.2-alpha.2 through 0.2.3-alpha.3 (compared from the registry tarballs
	// on 2026-11-29), and the borrowed surface still exports those four names on
	// the 0.4.0-alpha.1 baseline, so the package shares the seam band like every
	// other peer.
	'@deepseek-ai/dsh-compaction-tool-result-pruner',
]

for (const peerName of seamPeers) {
	const peerRange = pkg.peerDependencies[peerName]
	assert.equal(typeof peerRange, 'string', `${peerName} must be declared as a peer (runtime VALUE-import)`)

	test(`${peerName}: peer range accepts the 0.4.0 band (0.4.0-0 → 0.4.x)`, () => {
		// Everything from the floor itself up to the next line: the live host
		// this repo develops against (0.4.0-alpha.1), every same-line prerelease,
		// the 0.4.0 final and later 0.4.x patches. A new release on an admitted
		// line never breaks installs.
		for (const v of [
			// The floor itself, and the 0.4.0 prerelease / final sequence.
			'0.4.0-0', '0.4.0-alpha.0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.99', '0.4.0',
			// Same-line patches, final and prerelease.
			'0.4.1', '0.4.2-alpha.1', '0.4.9',
		]) {
			assert.equal(
				semver.satisfies(v, peerRange, { includePrerelease: true }),
				true,
				`${v} must satisfy ${peerRange}`,
			)
		}
	})

	test(`${peerName}: peer range keeps rejecting the retired 0.3.x line and the 0.5.x ceiling`, () => {
		// Below the floor: the whole 0.3.x line, which the 0.4.0 request-finish
		// break retired. These are not "old but workable" hosts — the engine's
		// source no longer compiles against them.
		for (const v of [
			'0.3.0-0', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0',
			// Anything below the `0.4.0-0` floor, at any distance.
			'0.3.9', '0.3.99-rc.1', '0.2.2-alpha.2', '0.1.5-alpha.1',
		]) {
			assert.equal(
				semver.satisfies(v, peerRange, { includePrerelease: true }),
				false,
				`${v} must NOT satisfy ${peerRange}`,
			)
		}
		// Above the ceiling: the 0.5.0 line, prereleases included — the `-0`
		// ceiling sorts ahead of every `0.5.0-x`, so admitting one would take a
		// deliberate edit. A same-line prerelease such as 0.4.0-alpha.1 is NOT
		// the next line: the `-0` floor admits it, and the accept list above
		// pins it.
		for (const v of ['0.5.0-0', '0.5.0-rc.1', '0.5.0', '1.0.0']) {
			assert.equal(
				semver.satisfies(v, peerRange, { includePrerelease: true }),
				false,
				`${v} must NOT satisfy ${peerRange}`,
			)
		}
	})
}


test('every runtime VALUE-imported seam package is declared as a peer', () => {
	// dist/index.js must never carry a VALUE import of a @deepseek-ai seam
	// package that is NOT a peer — in a non-hoisted / stale-nested install that
	// resolves to a copy inconsistent with the host (the "reading 7" class of
	// crash). seamPeers above are the complete runtime set.
	for (const name of seamPeers) {
		assert.equal(typeof pkg.peerDependencies[name], 'string', `${name} must be a peer (runtime VALUE-import)`)
	}
})

test('engines.dsh declares the same admitted line as the seam peers', () => {
	// DSH ≥0.3.0 lets an own `engines.dsh` range decide plugin compatibility
	// alone, IGNORING peerDependencies. That makes this the field the host
	// actually reads at startup; a stale value here is what disables the plugin
	// on an upgraded DSH even when every peer range is fine.
	const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
		engines?: { dsh?: string }
	}
	const range = manifest.engines?.dsh
	assert.equal(typeof range, 'string', 'package.json must declare engines.dsh')
	for (const v of ['0.4.0-0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '0.4.9']) {
		assert.equal(semver.satisfies(v, range as string, { includePrerelease: true }), true, `${v} must satisfy ${range}`)
	}
	for (const v of ['0.3.0-rc.4', '0.3.0', '0.5.0-0', '0.5.0', '1.0.0']) {
		assert.equal(semver.satisfies(v, range as string, { includePrerelease: true }), false, `${v} must NOT satisfy ${range}`)
	}
})

test('cordis peer range admits the host prerelease line under BOTH semver modes', () => {
	// cordis is a peer too, but it moves on its own 4.x line, so it needs its
	// own band. Measured 2026-11-01 on the live host: it ships cordis
	// `4.0.6-alpha.1`, and the OLD range `^4.0.1` did NOT satisfy that under
	// plain semver (a prerelease only satisfies a comparator carrying a
	// prerelease of the same [major,minor,patch] tuple) — `>=4.0.1`,
	// `>=4.0.1-0` and `>=4.0.1 <5.0.0` were all `false`. The floor therefore
	// carries the `-0` suffix (`>=4.0.6-0`): it names the verified tuple so the
	// prerelease resolves under plain semver too, and it is STRICTLY above
	// 4.0.5 so the unverified older cordis stays out of contract. The host's install
	// gate is lenient (`@deepseek-ai/dsh-app-boot/lib/index.js:399` calls
	// `semver.satisfies(version, range, { includePrerelease: true })`), so
	// installs worked, but pnpm's own static peer check speaks plain semver and
	// printed `✕ missing peer @deepseek-ai/cordis` on every install. Naming the
	// verified tuple in the band satisfies both evaluation modes; the ceiling
	// stays explicit so an unverified 5.x line is never silently admitted.
	const range = pkg.peerDependencies['@deepseek-ai/cordis']
	assert.equal(typeof range, 'string', '@deepseek-ai/cordis must be declared as a peer')
	for (const v of ['4.0.6-alpha.1', '4.0.6-alpha.9', '4.0.6', '4.1.0', '4.9.9']) {
		assert.equal(semver.satisfies(v, range), true, `${v} must satisfy ${range} under plain semver`)
		assert.equal(
			semver.satisfies(v, range, { includePrerelease: true }),
			true,
			`${v} must satisfy ${range} under the host gate's includePrerelease mode`,
		)
	}
	// Out of contract: older cordis (below the verified baseline) and the next
	// major line — both deliberate rejections, not accidents.
	for (const v of ['4.0.5', '3.9.9', '5.0.0-rc.1', '5.0.0']) {
		assert.equal(
			semver.satisfies(v, range, { includePrerelease: true }),
			false,
			`${v} must NOT satisfy ${range}`,
		)
	}
})
