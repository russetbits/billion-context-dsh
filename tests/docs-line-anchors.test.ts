import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

/**
 * Current-behavior docs must cite code by SYMBOL, never by line number.
 *
 * A `path:line` citation is invisible to every rename and to every insertion
 * above it: the number keeps its shape while the thing it pointed at moves, so
 * the next reader follows a dead pointer and trusts it. Symbols are grep-able
 * and survive both, and AGENTS.md §4 keeps line numbers only where they are
 * dated evidence (the porting/verification records under docs/, whose numbers
 * describe the tree as it was on the day of the measurement).
 *
 * Scope: the files that state how the plugin behaves TODAY. Dated records are
 * out of scope on purpose — rewriting their numbers would destroy the evidence.
 */
const CURRENT_DOCS = ['AGENTS.md', 'README.md', 'README.en.md', 'docs/hard-won-rules.md']

const LINE_ANCHOR = /\b(?:src|tests|scripts)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|json):\d/g

test('current-behavior docs contain no line-number citations of in-repo code', () => {
  const offenders: string[] = []
  for (const doc of CURRENT_DOCS) {
    if (!existsSync(doc)) {
      offenders.push(`${doc}: listed as a current doc but the file is gone`)
      continue
    }
    const text = readFileSync(doc, 'utf8')
    for (const match of text.matchAll(LINE_ANCHOR)) {
      const line = text.slice(0, match.index ?? 0).split('\n').length
      offenders.push(`${doc}:${line} → ${match[0]}`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `line-number citations rot silently; name the symbol instead (see docs-line-anchors.test.ts):\n${offenders.join('\n')}`,
  )
})

/**
 * A current-behavior doc that names an in-repo file must name one that exists.
 *
 * The dist-bot class of bug: the workflow file was deleted in a publish commit
 * and fourteen sentences in AGENTS.md / CONTRIBUTING.md / the design docs kept
 * describing it as live ("the dist-bot refreshes main's dist after every
 * merge"). A reader follows that, finds nothing, and reasonably concludes the
 * repo is misconfigured — the docs are now describing a mechanism that does not
 * exist. Dated records (`docs/dsh-porting-*.md`, the hard-won-rules archive) are
 * out of scope on purpose: their paths were true on the day they were written,
 * and rewriting them would destroy the evidence.
 *
 * A path is exempt when the sentence around it says the thing was removed or
 * renamed — that is the honest way to keep a dead name as history.
 */
const IN_REPO_PATH =
  /(?:\.github\/workflows|\.github\/actions|docs|scripts|tests|src)\/[A-Za-z0-9_./-]+\.(?:yml|yaml|md|ts|tsx|mjs|json)/g
const REMOVED_HINT = /\b(?:was removed|no longer|deleted|renamed|former|gone|已删除|不再|原 .*)\b/

test('every in-repo path a current-behavior doc names exists', () => {
  const docs = [...CURRENT_DOCS, 'CONTRIBUTING.md']
  const offenders: string[] = []
  for (const doc of docs) {
    if (!existsSync(doc)) continue
    const text = readFileSync(doc, 'utf8')
    for (const match of text.matchAll(IN_REPO_PATH)) {
      if (existsSync(match[0])) continue
      const context = text.slice(Math.max(0, (match.index ?? 0) - 120), (match.index ?? 0) + 120)
      if (REMOVED_HINT.test(context)) continue
      const line = text.slice(0, match.index ?? 0).split('\n').length
      offenders.push(`${doc}:${line} → ${match[0]}`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `a doc names a file that no longer exists — say plainly that it was removed, or point at the file that replaced it:\n${offenders.join('\n')}`,
  )
})

/**
 * Host line numbers rot in the same way, but they rot against a package we do
 * not control: the `llm/stream` waterfall call lives at a different line on
 * every host line (2402 on 0.2.2, 2442 on 0.2.3), and README pointed at 274 for
 * a sentence that is not on line 274 on either. Current-behavior docs must name
 * the host's own stable anchors instead — the marker sentence
 * `You are now acting as a compaction engine`, the constant
 * `COMPACTION_INSTRUCTION`, the method `streamWithRegistration`.
 */
const HOST_LINE_ANCHOR = /@deepseek-ai\/[a-z-]+\/[A-Za-z0-9_./-]+\.js:\d/g

test('current-behavior docs cite host code by symbol, not by line number', () => {
  const offenders: string[] = []
  for (const doc of [...CURRENT_DOCS, 'CONTRIBUTING.md', 'docs/INSTALL.md']) {
    if (!existsSync(doc)) continue
    const text = readFileSync(doc, 'utf8')
    for (const match of text.matchAll(HOST_LINE_ANCHOR)) {
      const line = text.slice(0, match.index ?? 0).split('\n').length
      offenders.push(`${doc}:${line} → ${match[0]}`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `host line numbers differ per host release (2402 vs 2442 for the same call) — cite the marker sentence or the constant:\n${offenders.join('\n')}`,
  )
})
