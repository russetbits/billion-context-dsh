import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `src/kernel/` was restored from the published `acp-kernel` tarball, whose files
 * are built output. Three of them kept the bundler's trailing
 * `//# sourceMappingURL=…d.ts.map` line — a pointer to a map that has never
 * existed in this repo. A debugger follows that line, finds nothing, and the
 * reader concludes the build is broken. Vendored source must not carry build
 * residue; this says so in a way that survives the next vendoring.
 */
function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) tsFiles(path, out)
    else if (path.endsWith('.ts')) out.push(path)
  }
  return out
}

test('src/ carries no build residue (sourceMappingURL, .d.ts.map pointers)', () => {
  const offenders = tsFiles('src')
    .map((path) => ({ path, text: readFileSync(path, 'utf8') }))
    .filter(({ text }) => /sourceMappingURL|\.d\.ts\.map/.test(text))
    .map(({ path }) => path)
  assert.deepEqual(offenders, [], `build residue in vendored source: ${offenders.join(', ')}`)
})
