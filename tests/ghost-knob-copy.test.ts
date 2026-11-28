/**
 * COPY-T-1: model-facing copy must never name a knob that this fork does not
 * ship. This happened for real: the kernel's media-exclusion warning told the
 * model to "enable stripImages to release old ones", but `stripImages` belongs
 * to the upstream image-compression feature that was trimmed away when the
 * kernel was internalized (§4b). The model cannot enable it, so the sentence
 * is a dead end the model follows anyway — and the bytes of the sentence ship
 * inside dist/index.js to every git-source install (§5).
 *
 * Scope: strings the model can actually read, i.e. string/template literals in
 * src/ after comments are stripped (a comment naming a retired knob is a note
 * for the next reader, not a promise to the model). The keys a sentence may
 * name are the two config surfaces the composition row can fill: `AcpConfig`
 * (src/index.ts) and the kernel `Config` (src/kernel/types.ts), plus the
 * `coreOverrides` escape hatch that carries the kernel's own nested sections.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const srcRoot = fileURLToPath(new URL('../src', import.meta.url))

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = `${dir}/${name}`
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : []
  })

/** Remove `//` and `/* *​/` comments so prose notes for humans are not mistaken
 *  for model-visible copy. Strings are left intact (they are the target). */
function stripComments(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const two = text.slice(i, i + 2)
    if (two === '//') {
      const nl = text.indexOf('\n', i)
      i = nl < 0 ? text.length : nl
      continue
    }
    if (two === '/*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    out += text[i]
    i += 1
  }
  return out
}

/** Every backtick-free or backtick-wrapped camelCase word following a verb of
 *  enabling, plus the explicit `coreOverrides.<section>` spelling. */
const KNOB_PATTERNS = [
  /\benabl(?:e|ing|ed)\s+`?([a-z][A-Za-z0-9]+)`?/g,
  /\bturn(?:s|ing)?\s+on\s+`?([a-z][A-Za-z0-9]+)`?/g,
  /\bset\s+`?([a-z][A-Za-z0-9]+)`?\s+to\b/g,
  /\bconfigure\s+`?([a-z][A-Za-z0-9]+)`?\s+(?:to|with|as)\b/g,
]

/** Keys a sentence may legitimately name. */
function declaredKnobs(): Set<string> {
  const keys = new Set<string>()
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')
  for (const [rel, marker] of [
    ['src/index.ts', 'export interface AcpConfig'],
    ['src/kernel/types.ts', 'export interface Config'],
  ] as const) {
    const text = read(rel)
    const start = text.indexOf(marker)
    assert.ok(start >= 0, `${rel} must still declare ${marker}`)
    const body = text.slice(start, text.indexOf('\n}', start))
    for (const m of body.matchAll(/^\s*(?:readonly\s+)?([A-Za-z0-9_]+)\??\s*:/gm)) keys.add(m[1]!)
  }
  return keys
}

test('COPY-T-1: model-facing copy names no knob that does not exist in this fork', () => {
  const declared = declaredKnobs()
  const offenders: string[] = []
  for (const file of walk(srcRoot)) {
    const text = stripComments(readFileSync(file, 'utf8'))
    for (const pattern of KNOB_PATTERNS) {
      pattern.lastIndex = 0
      for (const m of text.matchAll(pattern)) {
        const knob = m[1]!
        if (declared.has(knob)) continue
        const at = text.slice(0, m.index).split('\n').length
        offenders.push(`${file.replace(srcRoot, 'src')}:${at} names \`${knob}\` to the model, but no config surface declares it`)
      }
    }
  }
  assert.deepEqual(offenders, [], 'model-visible copy promises knobs that cannot be enabled:\n' + offenders.join('\n'))
})
