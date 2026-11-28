/**
 * Inlined acp-kernel (0.0.101) public surface.
 *
 * Source restored from the npm package's dist sourcemaps (`sourcesContent`) —
 * the published bundle ships no `src/`, and the upstream git clone carries no
 * 0.0.101 tag, so the sourcemap is the only faithful source. `types.ts` is a
 * pure-type file that TypeScript erases at build time, so it comes from
 * `dist/*.d.ts` instead.
 *
 * Only the closure this plugin actually imports is vendored: 42 files / ~7.6K
 * lines (recount with `find src/kernel -name '*.ts' | wc -l` before quoting it
 * again — the closure shrinks whenever an unused export is deleted), out of the
 * package's full 73 files / 19,360 lines. Everything outside the closure — wire
 * adapters (3.3K), panel, persist, cache-report, parse-compress-input,
 * image-compress, packs — is deliberately absent; we do not drive any of it.
 * an earlier pass additionally dropped three opt-in features whose tool side the DSH
 * engine never registers (absorb / crush / ccr, plus their content store and
 * the tool-name registry they gated on): a config knob the model cannot act on
 * is a trap, and `coreOverrides` would let a user switch it on.
 *
 * Import specifiers inside `src/kernel/` must use `.ts` extensions: the
 * restored sources carry `.js` (they were written for a bundler) and `tsx`
 * does not rewrite `.js` → `.ts` at runtime.
 */

export { createCore } from './compress.ts'
export { COMPRESS_PHILOSOPHY, HOW_TO_COMPRESS_RULES, TIER2_DISTILL_RULES, TIER3_CONDENSE_RULES } from './compression-rules.ts'
export { defaultConfig } from './config.ts'
export { defaultPrompts } from './prompts.ts'
export { renderNudgeText } from './nudge-text.ts'
export { buildStatusReport } from './report.ts'
export { setDocCacheCap } from './search/doc-cache.ts'
export { searchBlocks, blockDocs, messageDocs } from './search/index.ts'
export { registerSearchAlgorithm, listSearchAlgorithms } from './search/registry.ts'
export { indexToRef, refToIndex, refForRaw, BLOCKED_REF, assignRefs, highestUsedIndex } from './refs.ts'
export { createInitialState } from './state.ts'
export { defaultCountTokens } from './tokenize.ts'

export type { CompressionCore } from './compress.ts'
export type { NudgePromptSections, RenderedNudge } from './nudge-text.ts'
// Two MessageRole definitions exist in the package: `types.ts` (includes
// "system") and `search/types.ts` (user|assistant|tool). The package's public
// surface exports the SEARCH one, and that is what our tools.ts has always
// been typed against — export the same one or the host's role type clashes.
export type { MessageRole, SearchDoc } from './search/types.ts'
export type {
  CompressionBlock,
  CompressionState,
  Config,
  ContextBreakdown,
  CoreMessage,
  NudgeDecision,
} from './types.ts'
