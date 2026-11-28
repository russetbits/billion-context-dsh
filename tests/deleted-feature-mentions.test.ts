/**
 * DOC-T-24: prose may mention a deleted kernel seam only while saying it is gone.
 *
 * Rounds 64–67 deleted whole seams — the absorb/crush/ccr features and their
 * content store, the image-shrink fields, the persistent-rule types and state
 * fields, the content-hash id reconciliation pass. Their names stayed behind in
 * README / AGENTS / docs, and readers search for those names. The drift this
 * pins already happened twice: both READMEs still said the leftover rule types
 * and state fields were "all that remains in `src/kernel/`" after an earlier pass
 * deleted them, and `docs/dsh-porting-verification.md` kept citing `path:line`
 * anchors for lines that no longer exist.
 *
 * Per line (docs are line-oriented, and a deletion sentence is usually the line
 * itself — the window is the neighbouring line too, because a correction is
 * commonly written as the next sentence):
 *  - naming a deleted thing without ever calling it deleted / unported is a
 *    hunt for code that does not exist;
 *  - describing it as still present ("只剩", "keeps only", "remained") is allowed
 *    only inside a corrected block, so dated verification records can stand as
 *    written evidence as long as the current state is fixed next to them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

/** Names deleted in rounds 64–67; prose may only carry them with a gone marker. */
const DELETED = [
  'RuleRecord',
  'RulesConfig',
  'nextRuleId',
  'acp_rule',
  'acp_retrieve',
  'acp_absorb',
  'stripImages',
  'instance-reid',
  'remintCoveredLiveIds',
  'lastPassIds',
  'imagesShrunk',
  'ImageShrinkRecord',
  'content-store.ts',
  'absorb.ts',
  'crush.ts',
  'ccr.ts',
  'surface-config.ts',
  'compress-tools.ts',
  'rawForRef',
  'isRetrievedMessage',
  'storedCount',
  'retrievalCount',
  // Named in comments long after they were folded away; a comment that cites
  // them as existing sends the next reader after a symbol grep cannot find.
  'renderWithSnapshot',
  'applyAbsorb',
]

/** Saying the thing is gone, in whichever language this repo's docs use. */
const GONE = /(deleted|removed|stripped|trimmed|gone|retired|never carried|not carried|never had|renamed|merged into|no longer|absent|not ported|does not include|never shipped|round-\d+|已删除|删掉|一并删|移除|不再|未进入|未随|已不存在|废弃|未移植|未实现|缺失|尚未)/i
/** Phrasing a leftover as still present. */
const STILL_PRESENT = /(只剩|仍然保留|仍然有|还保留|仍在|留在|保留在|keeps only|still has|still contains|still lists|still keeps|remained)/i
/** A correction that licenses a still-present phrasing. */
const CORRECTED = /更正|修正|correction|现已|no longer|deleted|removed|retired|已删除|移除|不再/i

function docFiles(): string[] {
  const root = ['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md', 'docs/INSTALL.md']
  const docs = readdirSync(fileURLToPath(new URL('../docs', import.meta.url)))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`)
  // Comments in code are read as fact too — the header of a guard test sent a
  // reader after `applyAbsorb`, a function deleted two rounds earlier.
  const src = readdirSync(fileURLToPath(new URL('../src', import.meta.url)), { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => `src/${name}`)
  const tests = readdirSync(fileURLToPath(new URL('../tests', import.meta.url)))
    .filter((name) => name.endsWith('.test.ts') && name !== 'deleted-feature-mentions.test.ts')
    .map((name) => `tests/${name}`)
  return [...root, ...docs, ...src, ...tests]
}

/**
 * How much surrounding text counts as "the same statement". In prose it is the
 * neighbouring line. In code the deletion is usually stated once at the top of a
 * block comment while the name is still referenced three lines below, so take
 * the whole comment block (a `/* … *\/` region or a `//` run, blank lines
 * included — the explanatory text inside them is exactly where the deletion is
 * stated) plus two lines of margin.
 */
function contextWindow(rel: string, lines: string[], index: number): string {
  if (!rel.endsWith('.ts')) return lines.slice(Math.max(0, index - 1), index + 2).join('\n')
  let start = index
  let end = index
  // Walk out to the enclosing /* … */ region if the hit sits inside one.
  for (let i = index; i >= 0; i -= 1) {
    if (lines[i]!.includes('/*')) {
      start = i
      break
    }
    if (i < index && lines[i]!.includes('*/')) break
  }
  for (let i = index; i < lines.length; i += 1) {
    if (i > index && lines[i]!.includes('*/')) {
      end = i
      break
    }
  }
  const isLineComment = (l: string) => /^\s*\/\//.test(l)
  if (start === index && end === index && isLineComment(lines[index] ?? '')) {
    while (start > 0 && (isLineComment(lines[start - 1] ?? '') || lines[start - 1]!.trim() === '')) start -= 1
    while (end < lines.length - 1 && (isLineComment(lines[end + 1] ?? '') || lines[end + 1]!.trim() === '')) end += 1
  }
  return lines.slice(Math.max(0, start - 2), Math.min(lines.length, end + 3)).join('\n')
}

test('DOC-T-24: every mention of a deleted kernel seam says it is deleted', () => {
  const offenders: string[] = []
  const checked = new Set<string>()
  for (const rel of docFiles()) {
    const lines = read(rel).split('\n')
    for (const name of DELETED) {
      const hits = lines
        .map((line, index) => ({ line, index }))
        .filter((row) => row.line.includes(name))
      if (hits.length === 0) continue
      checked.add(name)
      for (const { line, index } of hits) {
        const window = contextWindow(rel, lines, index)
        if (!GONE.test(window)) {
          offenders.push(`${rel}:${index + 1}: \`${name}\` is named without anything calling it deleted or unported — a reader will hunt for code that is gone`)
        }
        if (STILL_PRESENT.test(line) && !CORRECTED.test(window)) {
          offenders.push(`${rel}:${index + 1}: \`${name}\` is described as still present with no correction nearby`)
        }
      }
    }
  }
  assert.ok(checked.size >= 10, `the ledger should cover the seams deleted in rounds 64–67, got ${checked.size}`)
  assert.deepEqual(offenders, [], 'stale references to deleted kernel seams in the docs')
})
