import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A doc comment stranded on top of ANOTHER doc comment describes nothing.
 *
 * It happens whenever a declaration is deleted, renamed or moved and its doc
 * block stays behind: the prose then sits above the NEXT symbol's doc, so the
 * reader attaches it to the wrong function — and every fact inside it (units,
 * issue numbers, "this used to be X") is silently attributed to the wrong code.
 * The compiler never sees comments, so nothing in the suite caught it; the file
 * header followed by the first symbol's doc is the one legitimate double block,
 * so a header carrying `@module` is excluded.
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

test('no doc comment sits stranded above another doc comment', () => {
  const offenders: string[] = []
  for (const file of walk('src')) {
    const lines = readFileSync(file, 'utf8').split('\n')
    // Every doc block as [startLine, endLine], in order. Only the block that
    // opens at line 0 is a file header — the legitimate "header then the first
    // symbol's doc" double block.
    const blocks: [number, number][] = []
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*\/\*\*/.test(lines[i])) continue
      // A one-line doc (`/** … */`) is its own block; a multi-line one ends at
      // the line carrying `*/`.
      if (/^\s*\/\*\*.*\*\/\s*$/.test(lines[i])) {
        blocks.push([i, i])
        continue
      }
      let end = i + 1
      while (end < lines.length && !/^\s*\*\/\s*$/.test(lines[end])) end++
      if (end < lines.length) blocks.push([i, end])
      i = end
    }
    for (let k = 0; k + 1 < blocks.length; k++) {
      const [, end] = blocks[k]
      const [nextStart] = blocks[k + 1]
      if (blocks[k][0] === 0) continue
      if (lines.slice(end + 1, nextStart).some((l) => l.trim() !== '')) continue
      offenders.push(`${file}:${end + 1}`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `stranded doc blocks (move each onto the declaration it describes):\n${offenders.join('\n')}`,
  )
})
