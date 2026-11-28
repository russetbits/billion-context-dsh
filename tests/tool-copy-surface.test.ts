/**
 * T-COPY: model-visible copy must only name tools this host actually exposes.
 *
 * The regression this pins: after `decompress` + `search_context` + `acp_cache`
 * were merged into the single `recall` tool, the kernel's compression-rule copy
 * still told the model to "jump back via decompress" and to "decompress with
 * inline:true". A model that follows that copy emits a call to a tool that does not
 * exist — and in PTC code mode the host parses an unknown call name as assistant
 * TEXT, so the mistake is silent: no error, no correction, the fold never happens.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ACP_SYSTEM_PROMPT } from '../src/system-prompt.ts'
import { DEFAULT_PROMPTS, DEFAULT_TOOL_PARAM_TEXTS } from '../src/prompts.ts'
import {
  LANGUAGE_PRESERVATION_RULE,
  COMPRESS_PHILOSOPHY,
  HOW_TO_COMPRESS_RULES,
  TIER2_DISTILL_RULES,
  TIER3_CONDENSE_RULES,
} from '../src/kernel/compression-rules.ts'

const RETIRED = ['search_context', 'acp_cache', 'decompress']
const LIVE = ['compress', 'recall', 'acp_status']

function flatten(value: unknown, path: string, out: [string, string][]): void {
  if (typeof value === 'string') out.push([path, value])
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, `${path}.${k}`, out)
  }
}

/** A whole tool name quoted as a string IS a tool identity (the kernel compares it
 *  against `msg.toolName`). An identifier named `decompress`, or the module path
 *  './decompress.ts', is internal plumbing — not copy and not an identity. */
const TOOL_NAME_LITERAL = /["'`]\s*\b(search_context|acp_cache|decompress)\b\s*["'`]/
const COMMENT_LINE = /^\s*(\*|\/\/|\/\*)/

/**
 * The only files allowed to hold such a literal: each exists precisely because it
 * still has to know the old spelling. Adding an entry needs a reason — the whole
 * point of the guard is that nobody else may name a tool the model cannot call.
 */
const RENAMED_KNOWLEDGE_FILES: Record<string, string> = {
  // The slash command's own verb is spelled that way on purpose: it is what a human
  // types, not a tool the model can call.
  'src/commands.ts': 'the /acp-prune decompress subcommand reads a block back',
  'src/kernel/protected.ts': 'the recent-zone lists must still match results produced under the old names',
  'src/kernel/types.ts': 'documents the built-in default of that same list',
  'src/ptc.ts': 'rewrites a leaked call written with a retired name into the live SDK shape',
  'src/status.ts': 'explains in a comment that the two old tools were merged into recall',
}

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', '.git', '.tmp', 'worktrees'].includes(name)) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

test('T-COPY-A: no model-visible copy names a retired tool', () => {
  const texts: [string, string][] = [['ACP_SYSTEM_PROMPT', ACP_SYSTEM_PROMPT]]
  flatten(DEFAULT_PROMPTS, 'DEFAULT_PROMPTS', texts)
  flatten(DEFAULT_TOOL_PARAM_TEXTS, 'PARAMS', texts)
  for (const [name, copy] of [
    ['LANGUAGE_PRESERVATION_RULE', LANGUAGE_PRESERVATION_RULE],
    ['COMPRESS_PHILOSOPHY', COMPRESS_PHILOSOPHY],
    ['HOW_TO_COMPRESS_RULES', HOW_TO_COMPRESS_RULES],
    ['TIER2_DISTILL_RULES', TIER2_DISTILL_RULES],
    ['TIER3_CONDENSE_RULES', TIER3_CONDENSE_RULES],
  ]) texts.push([name, copy])

  const offenders = texts
    .filter(([, copy]) => RETIRED.some((n) => copy.includes(n)))
    .map(([path]) => path)
  assert.deepEqual(offenders, [], 'model-visible copy still names a tool this host does not register')
})

test('T-COPY-B: the system prompt teaches the three tools this host registers', () => {
  for (const name of LIVE) {
    assert.ok(ACP_SYSTEM_PROMPT.includes(name), `system prompt must mention the ${name} tool`)
  }
})

test('T-COPY-C: no other source file holds a retired tool-name literal', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const offenders: string[] = []
  for (const file of walk(join(root, 'src'), [])) {
    const rel = file.slice(root.length)
    if (rel in RENAMED_KNOWLEDGE_FILES) continue
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (COMMENT_LINE.test(line)) return // comments may describe history
        const m = TOOL_NAME_LITERAL.exec(line)
        if (m) offenders.push(`${rel}:${i + 1} :: ${m[1]}`)
      })
  }
  assert.deepEqual(offenders, [], 'a retired tool name leaked into a source file with no reason to know it')
})
