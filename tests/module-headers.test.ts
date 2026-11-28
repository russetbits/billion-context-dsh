import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'

/**
 * Two ways a module header lies after a split, both invisible to the compiler:
 *
 * ① `@module billion-context-dsh/tools` copied into a module that is not
 *    tools.ts. The tag is what a generated doc site and a reader both trust to
 *    name the file.
 * ② The whole header block copied verbatim into the new files. It then describes
 *    a module whose contents moved elsewhere — the exact stale-comment class this
 *    repo keeps hitting: the four condense/compress-args modules plus params and
 *    shared all still claimed to be "M3 — the three model tools".
 *
 * So: every tag must name its own file, and no leading header block may appear
 * in two files.
 */
const engineFiles = readdirSync('src')
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ path: `src/${f}`, name: basename(f, '.ts'), text: readFileSync(join('src', f), 'utf8') }))

const TAG = /@module\s+billion-context(?:-pi)?-dsh(?:\/([\w.-]+))?/g

test('every @module tag names the file that carries it', () => {
  const wrong: string[] = []
  for (const file of engineFiles) {
    for (const match of file.text.matchAll(TAG)) {
      const declared = match[1] ?? ''
      const expected = file.name === 'index' ? '' : file.name
      if (declared !== expected) wrong.push(`${file.path} declares @module billion-context-dsh/${declared}`)
    }
  }
  assert.deepEqual(wrong, [], `stale @module tags:\n${wrong.join('\n')}`)
})

test('no two engine modules share the same header prose', () => {
  const byHeader = new Map<string, string[]>()
  for (const file of engineFiles) {
    // Leading block comment only — that is what gets copied by a careless split.
    const header = file.text.match(/^\/\*\*[\s\S]*?\*\//)?.[0] ?? ''
    const body = header.replace(/@module\s+\S+/g, '').replace(/\s+/g, ' ').trim()
    if (body.length < 80) continue // a one-line summary is legitimately similar to another
    const paths = byHeader.get(body) ?? []
    paths.push(file.path)
    byHeader.set(body, paths)
  }
  const dupes = [...byHeader.entries()].filter(([, paths]) => paths.length > 1)
  assert.deepEqual(
    dupes.map(([h, p]) => `${p.join(', ')} — "${h.slice(0, 60)}…"`),
    [],
    'a header copied into a second module describes code that is no longer there; rewrite it for the file that owns it',
  )
})
