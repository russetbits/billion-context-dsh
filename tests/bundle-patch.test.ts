import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The bundle patch (`cordis.patch.yml`, declared as `dsh.bundle.patch` in
// package.json) is the zero-config install contract (AGENTS.md design
// decision 8): the plugin store / `dsh plugin add` auto-layers it into a
// profile's composition, so it alone must make the engine GLOBAL for that
// profile with nothing else to write. This test pins that contract so a
// future edit of the patch cannot silently ship a broken install.
//
// a review pass (a standing policy): the patch
// must NOT disable the host's `compaction-basic`. One realm can only own one
// `ctx.compaction` provider, so the root-plane handoff is the engine's runtime
// `disableBasic` (root rows only); the preset-realm basic stays mounted as the
// fallback, and the patch must not claim otherwise.
//
// Parsing is deliberately line-based (like dshmarket's own patch checker):
// no YAML dependency, and the file is a small hand-maintained entry list.

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const lines = patch.split(/\r?\n/u)

/** Column-0 rows of the patch (the entry list items). */
const topLevelRows = lines
	.map((line, index) => ({ line, index }))
	.filter(({ line }) => /^-\s/u.test(line) && !/^\s/u.test(line))

test('bundle patch leaves the host backend mounted as the default fallback', () => {
	// a review pass. The old patch shipped `- id: compaction-basic` + `disabled: true`,
	// which read as "the plugin replaces the host's compaction". It does not: the host
	// backend is the DEFAULT FALLBACK, and this row never decided ownership anyway
	// (dsh-web-app's own bundle patch already disables the root row, and the engine does
	// the handoff at runtime through `disableBasic`). Disabling anything from a bundle
	// layer would also be a composition-wide change the user never asked for.
	assert.ok(
		!topLevelRows.some(({ line }) => /^-\s+id:\s*compaction-basic\s*$/u.test(line)),
		'the patch must carry no compaction-basic row — the host backend stays mounted',
	)
	assert.ok(!/disabled:/u.test(patch), 'the patch must not disable any composition row')
	assert.match(patch, /DEFAULT FALLBACK/u, 'the patch must state that basic is the default fallback')
	// The runtime handoff it relies on must exist, and must stay root-plane-only.
	const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
	// The engine keeps the handoff available but OFF by default (a review pass: the
	// plugin must not change the host's composition on its own).
	assert.match(source, /disableBasic: false/, 'the default is OFF — the composition patch decides ownership')
	assert.match(source, /disableBasicOnce/, 'the opt-in root-plane handoff still exists')
	assert.match(source, /entry\.id\.includes\(':'\)/, 'the handoff must skip mounted-tree (preset-realm) rows')
})

test('bundle patch mounts the engine globally with zero config', () => {
	const insert = topLevelRows.find(({ line }) => line === '- insert:')
	assert.ok(insert, 'patch must contain a top-level `- insert:` list')

	// Collect the indented rows that belong to the insert list.
	const block: string[] = []
	for (let i = insert.index + 1; i < lines.length; i++) {
		const line = lines[i]
		if (!line || !line.startsWith('    ')) break
		block.push(line.trimStart())
	}

	assert.ok(block.includes('- id: compaction-acp'), 'the insert list must mount the engine row `compaction-acp`')
	assert.equal(
		block.filter((line) => line.includes("name: 'billion-context-dsh'")).length,
		1,
		'the engine row must reference `billion-context-dsh` exactly once',
	)
	// Zero-config default: no `config:` on the bundle row — the context window
	// is auto-detected (fallback 128000) and the built-in prompt copy is used.
	assert.ok(
		!block.some((line) => line.startsWith('config:')),
		'the bundle row must carry NO config (users override with a same-id row)',
	)
})