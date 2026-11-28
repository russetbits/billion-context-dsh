#!/usr/bin/env node
// Aggregate census over the local session logs. Prints counts and shares ONLY.
//
// Usage:
//   node scripts/session-census.mjs                      # all views
//   node scripts/session-census.mjs --view ptc           // code-mode wrapped compress calls
//   node scripts/session-census.mjs --view tools --json
//   node scripts/session-census.mjs --root /path/to/profile-sessions
//
// Why a committed tool instead of a scratch script: the numbers below are decision inputs
// (whether a kernel-side call-dialect port is worth building, which tool shapes to audit
// next), and a scratch script in `.tmp/` is unversioned, unreproducible and gets re-derived
// slightly differently every time — which is how a 5x carrier over-count happened.
//
// PRIVACY: this CLI never prints event bodies, arguments, message text, session ids or
// absolute paths. Only counters, percentages, and harness tool NAMES. It reads local files
// and talks to no network. Run it on your own machine against your own logs.
//
// Known limitation, stated because it bounds the ptc view: a wrapped call reached through an
// alias (`const t = tools; t.compress({…})`) is NOT matched, so it falls out of the census
// entirely. That under-counts rather than misclassifies, which is the safe direction.

import { scanAll } from './lib/session-scan.mjs'

const CALL_PATTERN = /(?:await\s+)?(?:tools|acp)\.([A-Za-z_]\w*)\s*\(/g
const COMPRESS_CALL = /(?:tools|acp)\.compress\s*\(/
const SUMMARY_LITERAL = /summary\s*[:=]\s*("((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g

const argsText = (event) => {
  const raw = event.data?.arguments
  return typeof raw === 'string' ? raw : raw === undefined ? '' : JSON.stringify(raw)
}

const parseArgs = (argv) => {
  const out = { view: 'all', root: undefined, json: false }
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--view') out.view = argv[++i] ?? out.view
    else if (flag === '--root') out.root = argv[++i]
    else if (flag === '--json') out.json = true
    else if (flag === '--help' || flag === '-h') out.help = true
    else throw new Error(`unknown argument: ${flag}`)
  }
  if (!['all', 'ptc', 'tools'].includes(out.view)) throw new Error(`unknown view: ${out.view}`)
  return out
}

const pct = (part, whole) => (whole === 0 ? '0.0' : ((part / whole) * 100).toFixed(1))

const census = (root) => {
  const ptc = {
    blocks: 0,
    exclusive: 0,
    mixed: 0,
    multiCompress: 0,
    literalSummary: 0,
    exclusiveChars: 0,
    mixedChars: 0,
    siblings: new Map(),
  }
  const tools = { calls: new Map(), results: 0, errors: 0 }

  const scan = scanAll((event) => {
    if (event.type === 'tool/call') {
      const name = event.data?.name ?? '(unnamed)'
      tools.calls.set(name, (tools.calls.get(name) ?? 0) + 1)
      if (name !== 'run_code') return
      const code = argsText(event)
      if (!COMPRESS_CALL.test(code)) return
      ptc.blocks += 1
      const names = new Set()
      for (const match of code.matchAll(CALL_PATTERN)) names.add(match[1])
      const siblings = [...names].filter((n) => n !== 'compress')
      const chars = code.length
      let literalChars = 0
      for (const match of code.matchAll(SUMMARY_LITERAL)) literalChars += (match[2] ?? match[3] ?? '').length
      if (literalChars > 0) ptc.literalSummary += 1
      if ((code.match(/(?:tools|acp)\.compress\s*\(/g) ?? []).length > 1) ptc.multiCompress += 1
      if (siblings.length === 0) {
        ptc.exclusive += 1
        ptc.exclusiveChars += chars
      } else {
        ptc.mixed += 1
        ptc.mixedChars += chars
        for (const sibling of siblings) ptc.siblings.set(sibling, (ptc.siblings.get(sibling) ?? 0) + 1)
      }
    } else if (event.type === 'tool/result') {
      tools.results += 1
      if (event.data?.message?.isError) tools.errors += 1
    }
  }, root)

  return { ptc, tools, scan }}

const main = () => {
  const options = parseArgs(process.argv)
  if (options.help) {
    console.log('usage: node scripts/session-census.mjs [--view ptc|tools|all] [--root <dir>] [--json]')
    return
  }
  const { ptc, tools, scan } = census(options.root)
  const topSiblings = [...ptc.siblings.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  const topCalls = [...tools.calls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)

  if (options.json) {
    console.log(JSON.stringify({
      scan,
      ptc: { ...ptc, siblings: Object.fromEntries(topSiblings) },
      tools: { calls: Object.fromEntries(topCalls), results: tools.results, errors: tools.errors },
    }, null, 2))
    return
  }

  console.log(`scan: ${scan.files} session logs, ${scan.rows} event rows, ${scan.frames} zstd frames${scan.unparsed > 0 ? `, ${scan.unparsed} unparsed rows` : ''}`)
  if (options.view !== 'tools') {
    console.log('PTC-wrapped compress calls (run_code blocks containing tools.compress)')
    console.log(`  blocks:                          ${ptc.blocks}`)
    console.log(`  exclusive (hide the pair):       ${ptc.exclusive}  (${pct(ptc.exclusive, ptc.blocks)}%)`)
    console.log(`  mixed (must stay visible):       ${ptc.mixed}  (${pct(ptc.mixed, ptc.blocks)}%)`)
    console.log(`  more than one compress call:     ${ptc.multiCompress}`)
    console.log(`  summary as a plain literal:      ${ptc.literalSummary} of ${ptc.blocks}`)
    console.log(`  call-text chars reclaimable:     ${ptc.exclusiveChars}`)
    console.log(`  call-text chars stuck resident:  ${ptc.mixedChars}`)
    console.log(`  sibling tools in mixed blocks:   ${topSiblings.map(([n, c]) => `${n}=${c}`).join(', ') || 'none'}`)
  }
  if (options.view !== 'ptc') {
    console.log('Tool call/result census')
    console.log(`  distinct tool names:             ${tools.calls.size}`)
    console.log(`  tool/call rows:                  ${[...tools.calls.values()].reduce((s, n) => s + n, 0)}`)
    console.log(`  tool/result rows:                ${tools.results}  errors ${tools.errors} (${pct(tools.errors, tools.results)}%)`)
    console.log(`  most called:                     ${topCalls.map(([n, c]) => `${n}=${c}`).join(', ')}`)
  }
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}
