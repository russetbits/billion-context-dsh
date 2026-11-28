import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Comments in src/ must cite the host by SYMBOL, never by bundle line number.
 *
 * A `path:line` citation outlives its truth: every host release reflows the
 * bundle, and a comment that says "the marker sentence is at
 * dsh-compaction-basic/lib/index.js:274" keeps its shape while pointing at a
 * different statement. The reader trusts it — that is exactly how the docs in
 * commit 629fea7 ended up citing a line that was 30 lines away from what it
 * claimed, and why AGENTS § plain-language rule reserves line numbers for dated
 * records (docs/dsh-porting-*.md) and requires current-behavior text to name the
 * symbol instead (`COMPACTION_INSTRUCTION`, `visibleBaselineSource`,
 * `ctx.waterfall(this, "llm/stream", …)`). The same argument is stronger for the
 * host line numbers, which change on every host release rather than on ours.
 *
 * `src/kernel/` is excluded: that tree is the internalized kernel source, and its
 * model-visible prompt copy contains example paths of the very shape this guard
 * forbids (`lib/hooks.ts:347`) inside string literals.
 */
function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

const CITATION = /[A-Za-z0-9_@.\-/]+\.(?:ts|js|py|json|mjs):\d+/

/** Strip string and template literals so only comments are left to scan. */
function commentsOf(code: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < code.length) {
    const c = code[i]
    if (c === '`' || c === '"' || c === "'") {
      // Skip the literal, honouring escapes and `${ … }` inside templates.
      let depth = 0
      i++
      while (i < code.length) {
        if (code[i] === '\\') { i += 2; continue }
        if (c === '`' && code[i] === '$' && code[i + 1] === '{') { depth++; i += 2; continue }
        if (c === '`' && code[i] === '}' && depth > 0) { depth--; i++; continue }
        if (depth === 0 && code[i] === c) { i++; break }
        if (depth > 0) { i++; continue }
        i++
      }
      continue
    }
    if (c === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i)
      out.push(end === -1 ? code.slice(i) : code.slice(i, end))
      i = end === -1 ? code.length : end + 1
      continue
    }
    if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2)
      out.push(end === -1 ? code.slice(i) : code.slice(i, end + 2))
      i = end === -1 ? code.length : end + 2
      continue
    }
    i++
  }
  return out
}

test('src comments cite host code by symbol, not by bundle line number', () => {
  const offenders: string[] = []
  for (const file of walk('src')) {
    if (file.includes('/kernel/')) continue
    const lines = readFileSync(file, 'utf8').split('\n')
    const commentLines: [number, string][] = []
    for (let n = 0; n < lines.length; n++) {
      // Cheap per-line comment capture: block comments stay open across lines.
      const line = lines[n]
      const idx = line.indexOf('//')
      if (idx >= 0) commentLines.push([n + 1, line.slice(idx)])
      if (/^\s*(\/\*|\*)/.test(line)) commentLines.push([n + 1, line])
    }
    for (const [n, text] of commentLines) {
      const m = CITATION.exec(text)
      if (m) offenders.push(`${file}:${n} — "${m[0]}"`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `line-number citations in src comments go stale on every host release — cite the symbol instead:\n${offenders.join('\n')}`,
  )
})
