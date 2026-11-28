/**
 * Parameter-text plumbing: `withParamTexts` patches a tool's parameter
 * descriptions from the operator's `config.prompts.textOverrides`, and the
 * per-tool parameter surfaces live next to the wording they patch.
 */


import { DEFAULT_PROMPTS, type ResolvedPrompts } from './prompts.ts'

import { compressParameters } from './compress-args.ts'
import { recallParameters } from './recall.ts'
import { statusParameters } from './status.ts'

/**
 * 换掉一个 `description`(不可变):沿路径浅拷贝,值没变就返回 `undefined` — 调用方
 * 据此跳过「无变化也新建对象」。
 */
function replaceDescriptionAt(
  node: unknown,
  path: readonly (string | number)[],
  description: string,
): unknown {
  if (path.length === 0) {
    if (node === undefined || node === null) return undefined
    if ((node as { description?: string }).description === description) return undefined
    return { ...(node as Record<string, unknown>), description }
  }
  const [head, ...rest] = path
  const child = (node as Record<string | number, unknown> | undefined)?.[head as never]
  if (child === undefined) return undefined
  const patched = replaceDescriptionAt(child, rest, description)
  if (patched === undefined) return undefined
  const clone: Record<string | number, unknown> | unknown[] = Array.isArray(node)
    ? [...node]
    : { ...(node as Record<string, unknown>) }
  ;(clone as Record<string | number, unknown>)[head as never] = patched
  return clone
}

/** `[路径, textOverrides id]` — 参数级文案的搬运清单,三条工具各一张。 */
type ParamPatch = readonly [readonly (string | number)[], string]

/**
 * 参数级文案替换。**未覆盖时返回入参对象本身**(与 `DEFAULT_TOOL_PARAM_TEXTS`
 * 引用相等即是"没覆盖"),所以默认路径零分配 — 与 `tool.condense` 的做法一致。
 * 只改 `description`;`type`/`required`/`enum`/`oneOf` 结构原样保留。
 */
function withParamTexts<T>(base: T, prompts: ResolvedPrompts, patches: readonly ParamPatch[]): T {
  if (prompts.toolParamTexts === DEFAULT_PROMPTS.toolParamTexts) return base
  let out: unknown = base
  for (const [path, id] of patches) {
    const text = prompts.toolParamTexts[id]
    if (text === undefined) continue
    const patched = replaceDescriptionAt(out, path, text)
    if (patched !== undefined) out = patched
  }
  return out as T
}

const COMPRESS_PARAM_PATCHES: readonly ParamPatch[] = [
  [['arguments'], 'compress.arguments'],
  [['topic'], 'compress.topic'],
  // `content` and `condense` are `oneOf` nodes: the documented form is branch 0
  // (array / object), and the extra branches are only recovery paths, so the
  // overridable copy lives on branch 0 — a patch aimed at the node itself would
  // silently match nothing and drop the override.
  [['content', 'oneOf', 0], 'compress.content'],
  [['content', 'oneOf', 0, 'items', 'properties', 'startSeq', 'oneOf', 0], 'compress.startSeq'],
  [['content', 'oneOf', 0, 'items', 'properties', 'startSeq', 'oneOf', 1], 'compress.startSeq.text'],
  [['content', 'oneOf', 0, 'items', 'properties', 'endSeq', 'oneOf', 0], 'compress.endSeq'],
  [['content', 'oneOf', 0, 'items', 'properties', 'endSeq', 'oneOf', 1], 'compress.endSeq.text'],
  [['content', 'oneOf', 0, 'items', 'properties', 'summary'], 'compress.summary'],
  [['content', 'oneOf', 0, 'items', 'properties', 'topic'], 'compress.item.topic'],
  [['content', 'oneOf', 0, 'items', 'properties', 'verifiedReadings'], 'compress.verifiedReadings'],
  [['force'], 'compress.force'],
  [['condense', 'oneOf', 0, 'properties', 'summary'], 'compress.condense.summary'],
  [['condense', 'oneOf', 0, 'properties', 'topic'], 'compress.condense.topic'],
  [['condense', 'oneOf', 0, 'properties', 'force'], 'compress.condense.force'],
  [['condense', 'oneOf', 0, 'properties', 'verifiedReadings'], 'compress.condense.verifiedReadings'],
  // The batch-handoff note fields landed on the `condense` node later than this table,
  // and nobody extended it: `ableTextIds()` lists `tool.param.compress.condense.spans*`
  // as overridable (so a user can set them in `config.prompts` and the host accepts the
  // key), but `withParamTexts` had no path for them and dropped the override at render
  // time — a knob with no writer, the same trap rounds 64/68 deleted features for.
  // `startSeq`/`endSeq` are `oneOf` nodes whose two branches share one text id: patch
  // BOTH, or a model reading the string branch sees the English default while the
  // integer branch shows the override.
  [['condense', 'oneOf', 0, 'properties', 'spans'], 'compress.condense.spans'],
  [['condense', 'oneOf', 0, 'properties', 'spans', 'items', 'properties', 'startSeq', 'oneOf', 0], 'compress.condense.spans.startSeq'],
  [['condense', 'oneOf', 0, 'properties', 'spans', 'items', 'properties', 'startSeq', 'oneOf', 1], 'compress.condense.spans.startSeq'],
  [['condense', 'oneOf', 0, 'properties', 'spans', 'items', 'properties', 'endSeq', 'oneOf', 0], 'compress.condense.spans.endSeq'],
  [['condense', 'oneOf', 0, 'properties', 'spans', 'items', 'properties', 'endSeq', 'oneOf', 1], 'compress.condense.spans.endSeq'],
  [['condense', 'oneOf', 0, 'properties', 'spans', 'items', 'properties', 'note'], 'compress.condense.spans.note'],
]

const RECALL_PARAM_PATCHES: readonly ParamPatch[] = [
  [['query'], 'recall.query'],
  [['blockId'], 'recall.blockId'],
  [['seq'], 'recall.seq'],
  [['chars'], 'recall.chars'],
  [['maxResults'], 'recall.maxResults'],
  [['offset'], 'recall.offset'],
  [['pageLimit'], 'recall.pageLimit'],
]

const STATUS_PARAM_PATCHES: readonly ParamPatch[] = [
  [['detail'], 'acpStatus.detail'],
  [['tool'], 'acpStatus.tool'],
  [['sort'], 'acpStatus.sort'],
  [['limit'], 'acpStatus.limit'],
]

/**
 * The compress parameter sheet with the model-facing copy replaced by the
 * RESOLVED text. Returns the shared constant object untouched (same reference)
 * when nothing was overridden, so the default path allocates nothing and
 * `tests/g5-governance.test.ts` keeps reading the shipped sheet.
 *
 * Two layers ride here: the TOOL-level `condense` description (`tool.condense`)
 * and the 14 PARAMETER-level texts (`tool.param.compress.*`).
 */
export function compressParametersFor(prompts: ResolvedPrompts) {
  let out = compressParameters
  if (prompts.tools.condense !== DEFAULT_PROMPTS.tools.condense) {
    // The overridable copy belongs to the documented (object) branch, not to the
    // oneOf node itself — the recovery branch must keep its own copy.
    const patched = out.condense.oneOf.map((branch, index) =>
      index === 0 ? { ...branch, description: prompts.tools.condense } : branch,
    ) as unknown as typeof out.condense.oneOf
    out = { ...out, condense: { ...out.condense, oneOf: patched } }
  }
  return withParamTexts(out, prompts, COMPRESS_PARAM_PATCHES)
}

/** `recall` 的 7 个参数文案(`tool.param.recall.*`)。 */
export function recallParametersFor(prompts: ResolvedPrompts) {
  return withParamTexts(recallParameters, prompts, RECALL_PARAM_PATCHES)
}

/** `acp_status` 的 4 个参数文案(`tool.param.acpStatus.*`)。 */
export function statusParametersFor(prompts: ResolvedPrompts) {
  return withParamTexts(statusParameters, prompts, STATUS_PARAM_PATCHES)
}
