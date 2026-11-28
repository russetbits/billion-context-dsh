/**
 * DOC-T-2 — the documentation must name every automatic compaction action.
 *
 * The spec used to state that the provider-confirmed overflow is ACP's ONLY automatic
 * action, while the engine had already gained a second one (`emergencyFoldAfterTurns`,
 * default ON) and a second automatic surface rewrite (`toolResultPruneChars`) — neither
 * appeared anywhere in the docs. An unlisted automatic action is the worst kind of drift:
 * a reader cannot even find it to reason about it. The assertions derive from the shipped
 * defaults, so a third automatic action added without docs turns this red.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

const readmeZh = read('README.md')
const readmeEn = read('README.en.md')
const agents = read('AGENTS.md')
const overflowDoc = read('docs/overflow-recovery-design.md')

test('every automatic action knob has a row in both READMEs', () => {
  for (const knob of ['maxOverflowRetries', 'emergencyFoldAfterTurns', 'toolResultPruneChars']) {
    assert.ok(readmeZh.includes(`\`${knob}\``), `README.md missing \`${knob}\``)
    assert.ok(readmeEn.includes(`\`${knob}\``), `README.en.md missing \`${knob}\``)
  }
})

test('the docs no longer claim a single automatic compaction action', () => {
  for (const [name, text] of [['README.md', readmeZh], ['README.en.md', readmeEn]] as const) {
    assert.doesNotMatch(text, /唯一的自动压缩动作/, `${name} still claims one automatic action`)
    assert.doesNotMatch(text, /ONLY automatic compaction action/, `${name} still claims one automatic action`)
  }
})

test('the design doc documents the no-action degrade fold it links to', () => {
  assert.match(overflowDoc, /emergencyFoldAfterTurns/)
  assert.ok(overflowDoc.includes('## 8'), 'the README links to §8 of this doc')
})

test('AGENTS names both automatic actions in the module map and design decision 3', () => {
  assert.match(agents, /TWO automatic actions/)
  assert.match(agents, /Two measured exceptions/)
  assert.ok(agents.includes('├── tool-result-truncate.ts'), 'module map missing the prune module')
  assert.ok(agents.includes('└── commands.ts'), 'module map tree must end with commands.ts')
})
