/**
 * compress tool argument surface: schema, seq/args parsing, the wrapped
 * `{ arguments }` envelope peel, and the items-level required gate.
 *
 * Kept out of tools.ts because this is the contract the MODEL sees: a rejected
 * argument must name the offending `content[N].<field>` rather than fail deep
 * inside the fold, so the validation rules and their wording live together.
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'

import type { Session } from '@deepseek-ai/dsh-session'

import { summarySeqOfKernelBlock } from './region.ts'

import { DEFAULT_PROMPTS, DEFAULT_TOOL_PARAM_TEXTS } from './prompts.ts'

/** Normalize a seq arg: number, "295", or "295#call_00_xxx" → 295. */
function parseSeq(value: number | string): number {
  const text = String(value).split('#')[0]!.trim()
  const seq = Number(text)
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`billion-context-dsh: invalid seq "${String(value)}" — use a surface seq like 295`)
  }
  return seq
}

/**
 * Match a drilldown mN ref: "m00306" / "m306" (kernel `refToIndex` semantics,
 * `m0*(\d{1,7})`), tolerating a trailing `#callId` fragment (symmetric with
 * `parseSeq`'s `#` handling). Returns the ref index, or null for non-mN input.
 *
 * The width AND the bound mirror the kernel's `REF_PATTERN` / `MAX_INDEX`
 * (0.0.101: `\d{1,7}` and `9999999`; through 0.0.63 both were 5 digits /
 * `99999`). They must be re-checked on every kernel bump (AGENTS.md §4b): a
 * session numbers refs upward and never reuses one, so once it outgrows the
 * old width the kernel keeps handing out `m100000`+ — and a host parser capped
 * at 5 digits rejects acp_status's OWN rows as "not a ref", in exactly the long
 * sessions a ref-width bump exists to rescue. `tests/tools.test.ts` round-trips
 * the kernel's `indexToRef` boundaries, so a future widening turns that test
 * red instead of degrading silently.
 */
const MN_RE = /^m0*(\d{1,7})(?:#.*)?$/i

/** Exported so the ref-width contract test can pin it without a 100K-message fixture. */
export function mnRefIndex(value: string): number | null {
  const match = MN_RE.exec(value.trim())
  if (match === null) return null
  const index = Number(match[1])
  return index >= 1 && index <= 9999999 ? index : null
}

/**
 * Resolve a compress boundary arg to a surface seq. Accepts:
 *  - a bare surface seq (number, "295", "295#call_00_x" — `parseSeq`);
 *  - a drilldown mN ref ("m00306" / "m306") — reverse-mapped via the CURRENT
 *    turn's `messageRefs.byRef` (CoreMessage.id = seq or "seq#callId" → split
 *    on "#"). Unknown mN (never assigned on the current surface) fails with
 *    guidance; a valid mN whose span was already compressed falls through to
 *    the existing recover-stale / already-compressed semantics (rule 7);
 *  - a kernel block ref ("b1") — the id `acp_status` prints per active block and
 *    `recall` already accepts — resolved to that block's checkpoint seq
 *    (`summarySeqOfKernelBlock`). Naming the checkpoint node is what makes the
 *    fold a tier 2/3 distillation: the resolver then sees the edge ON the
 *    carrier, `blockRefForSummarySeq` hands the kernel the block ref back, and
 *    `liveCheckpointCarriersInSpan`'s guard stands down (that guard exists to
 *    refuse a PLAIN seq range swallowing a live carrier). Before this, the
 *    reject note's own advice — "distill it with the block ids" — led to
 *    `invalid seq "b1"`, i.e. the tool told the model to make a call no parser
 *    accepted. A block id that is not an ACTIVE block (superseded, or never
 *    existed) fails with guidance.
 * `byRef` MUST come from `turn.state.messageRefs` (after `processTurn`), not
 * the persisted store state: acp_status's turn is never persisted, so mN refs
 * shown in a drilldown (including refs for messages that arrived since the
 * last nudge/compress) only exist on the current turn's ref map — a lookup
 * against the stored state would report a false "unknown mN" and dead-loop
 * the model between acp_status and compress.
 */
export function parseBoundary(value: number | string, byRef: Record<string, string>, session: Session): number {
  const text = String(value).trim()
  // `acp_status` lists foreign (other-backend) compactions as `native (seq …)` with
  // no ref. A block written by another backend never entered the kernel's block
  // store, so it has nothing to distill — refuse it by NAME instead of resolving it
  // to the checkpoint seq and letting the fold silently delete someone else's
  // summary as a plain message.
  if (/^native\b/i.test(text)) {
    throw new Error(
      `billion-context-dsh: "${text}" is a compaction written by another backend, not an ACP block — `
      + 'native blocks cannot be used as distill boundaries; use a bN ref from the engine summaries '
      + '(see acp_status: "Checkpoint seqs" lists them, "Foreign compactions" lists the native ones)',
    )
  }
  if (/^b\d+$/.test(text)) {
    const seq = summarySeqOfKernelBlock(session, text)
    if (seq === null) {
      throw new Error(
        `billion-context-dsh: block "${text}" is not an active block — run acp_status for the live block ids `
        + '(a block-id boundary distills that block, tier 2/3)',
      )
    }
    return seq
  }
  const index = mnRefIndex(text)
  if (index === null) return parseSeq(value)
  // Normalize to the kernel's padded key ("m00306") — byRef holds exact keys.
  const ref = `m${String(index).padStart(5, '0')}`
  const raw = byRef[ref]
  if (raw === undefined) {
    throw new Error(
      `billion-context-dsh: mN "${text}" not found on the current surface — re-run acp_status for fresh refs (the surface may have moved)`,
    )
  }
  const seq = Number(String(raw).split('#')[0]!)
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(
      `billion-context-dsh: mN "${text}" maps to a non-seq id "${raw}" — re-run acp_status`,
    )
  }
  return seq
}

export interface CompressArgs {
  /** Tolerated wrapped-arguments form (model-generated double-nesting); the array arm is
   *  the range list that lost its `content` key (see `rangeItemsFromArray`). */
  arguments?: string | { content?: CompressArgs['content'] } | NonNullable<CompressArgs['content']>
  topic?: string
  content?: Array<{ startSeq: number | string; endSeq: number | string; summary: string; topic?: string; verifiedReadings?: string[] }>
  /** Engine-picked fold: the engine names the span, the model writes the handoff note. */
  force?: boolean
  condense?: {
    summary: string
    topic?: string
    verifiedReadings?: string[]
    force?: boolean
    /** 段级 note：批内每段一行模型小结（主路径）；缺位时指针块落机械描述行兜底。 */
    spans?: Array<{ startSeq: number | string; endSeq: number | string; note: string }>
  }
}

/**
 * Parse a JSON string, returning `undefined` when the value is not a string or
 * will not parse. `undefined` (never `null`) means "this was not JSON", so a
 * literal `"null"` payload cannot masquerade as a successful parse.
 */
function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** One envelope is enough only when nothing is double-nested. Live calls are not: */
const MAX_ENVELOPE_DEPTH = 5

/**
 * Peel every tolerated `{ arguments: … }` envelope, repeatedly.
 *
 * One layer was the old rule, and it is not what the channels produce. Measured
 * across 75 local sessions (691 native `compress` calls): 126 of them (18.3%)
 * arrive wrapped, and the histogram of nesting depth runs to THREE layers
 * (`{"arguments":"{\"arguments\": {\"content\": …}}"}`) plus stringified
 * payloads at each level. The single-layer peel rescued the 76 shallowest and
 * silently turned the rest into `missing content` refusals, which the model
 * then retried with the same broken shape.
 *
 * Inner keys win over outer duplicates; non-object payloads stop the walk.
 */
export function peelEnvelopeLayers(value: unknown, max = MAX_ENVELOPE_DEPTH): unknown {
  let current: unknown = value
  for (let depth = 0; depth < max; depth += 1) {
    const parsed = parseJsonMaybe(current)
    if (parsed !== undefined && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) current = parsed
    const inner = (current as { arguments?: unknown } | null)?.arguments
    if (inner === undefined) return current
    const innerParsed = parseJsonMaybe(inner) ?? inner
    if (typeof innerParsed !== 'object' || innerParsed === null || Array.isArray(innerParsed)) return current
    current = { ...(current as object), ...(innerParsed as object) }
  }
  return current
}

/** A wrapped `{"arguments": [ { startSeq, … }, … ]}` — the range list dropped its
 * `content` key and landed as the array itself. One live session hit exactly this
 * (2026-11-29, display-toolkit): the peel stops at an array, so the call reached
 * `handleCompress` with no payload and was refused, or — worse — its `condense` key
 * survived while the named spans were silently dropped, folding a span the model
 * never asked for. */
function rangeItemsFromArray(value: unknown): CompressArgs['content'] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((entry) => entry !== null
    && typeof entry === 'object'
    && !Array.isArray(entry)
    && ((entry as { startSeq?: unknown }).startSeq !== undefined
      || (entry as { summary?: unknown }).summary !== undefined)) as NonNullable<CompressArgs['content']>
  return items.length > 0 ? items : undefined
}

/**
 * Unwrap the tolerated wrapped-arguments forms back to the canonical shape:
 * `{ arguments: "{\"content\": [...]}" }` or `{ arguments: { content: [...] } }`
 * → `{ content: [...] }`. The direct `{ content: [...] }` form passes through
 * untouched. Returns null when no form carries content (caller raises).
 */
export function unwrapCompressArgs(args: CompressArgs): CompressArgs | null {
  const arrayItems = rangeItemsFromArray(args.arguments)
  if (arrayItems !== undefined) {
    // The named spans win over the envelope they were dropped into. When the call
    // ALSO carries `condense`, both are handed downstream and the handler's
    // mutually-exclusive refusal names the conflict — silently electing a different
    // span than the model pointed at is the failure this must never hide.
    return { ...args, content: args.content ?? arrayItems }
  }
  if (args.content !== undefined || args.condense !== undefined) return args
  const peeled = peelEnvelopeLayers(args)
  if (typeof peeled !== 'object' || peeled === null) return null
  const candidate = peeled as CompressArgs
  if (candidate.content === undefined && candidate.condense === undefined) return null
  return candidate
}

/**
 * Peel the tolerated wrapped-arguments envelope `{ arguments: {…} }` that some
 * model channels emit for ANY tool — the same double-nesting that birthed
 * `unwrapCompressArgs` (live-verified on acp_status: a drilldown call arrived
 * as `{"arguments":{"scope":"compressed"}}` and was silently dropped, since
 * only compress unwrapped). The envelope may be an object or a JSON string;
 * inner keys win over outer duplicates. Args without an envelope pass through
 * untouched.
 */
export function unwrapEnvelope<T extends object>(args: T): T {
  const peeled = peelEnvelopeLayers(args)
  if (typeof peeled !== 'object' || peeled === null) return args
  return peeled as T
}

/**
 * Repair the SHAPE mistakes that carry the right intent, and report what was
 * repaired so the caller can echo it.
 *
 * Measured on 689 live `compress` calls: 9 were rejected with
 * `"content" must be an array` and 5 with `"condense" must be an object` —
 * models that wrote one range as a bare object, or put the whole condense
 * object in a string, or passed `condense: true` meaning "just do it". Those are
 * not comprehension failures, they are JSON-shape failures, and the 32 refusals
 * they caused each cost the model a turn and the harness a re-prefill.
 *
 * A repair never invents intent: an unparseable string, an object with no
 * recognizable keys, or a number that is not `true` is left untouched so the
 * schema gate still raises its normal error.
 */
export interface ShapeRepair {
  readonly args: CompressArgs
  readonly repairs: string[]
}

/**
 * Pull `<parameter=name> … </parameter>` fragments out of a text payload.
 *
 * This is what the live failures actually looked like: the model wrote the
 * call in tag markup and the harness handed one field the whole leaked run
 * (`{"condense":"<parameter=summary>\n## Task\n…"}`), so the note text was
 * present and correctly spelled — only its container was wrong. Nothing here
 * invents a value: a name with no body yields nothing, and an unrecognised
 * name is dropped rather than guessed at.
 */
function parseLeakedParameterTags(value: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const match of value.matchAll(/<parameter=([A-Za-z][\w.-]*)>\s*([\s\S]*?)(?:<\/parameter>|$)/g)) {
    const name = match[1] ?? ''
    const body = (match[2] ?? '').trim()
    if (name.length > 0 && body.length > 0 && found[name] === undefined) found[name] = body
  }
  return found
}

/** A leaked `verifiedReadings` body is either a JSON array or one reading per line. */
function readingsFromText(body: string): string[] {
  const parsed = parseJsonMaybe(body)
  if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
  return body.split('\n').map((line) => line.replace(/^[-•\s]+/, '').trim()).filter((line) => line.length > 0)
}

export function coerceCompressShape(args: CompressArgs): ShapeRepair {
  const repairs: string[] = []
  let next = args

  const content = next.content as unknown
  if (typeof content === 'string') {
    const parsed = parseJsonMaybe(content)
    if (Array.isArray(parsed)) {
      next = { ...next, content: parsed as CompressArgs['content'] }
      repairs.push('content was a JSON string — parsed into the array form')
    }
  } else if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
    const single = content as { startSeq?: unknown; endSeq?: unknown; summary?: unknown }
    if (single.startSeq !== undefined || single.summary !== undefined) {
      next = { ...next, content: [content as NonNullable<CompressArgs['content']>[number]] }
      repairs.push('content was a single object — wrapped in a one-element array')
    }
  }

  const condense = next.condense as unknown
  if (typeof condense === 'string') {
    const parsed = parseJsonMaybe(condense)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      next = { ...next, condense: parsed as CompressArgs['condense'] }
      repairs.push('condense was a JSON string — parsed into the object form')
    } else {
      // Text, not JSON: read the leaked parameter tags back into the fields the
      // schema documents. The note is the only thing that can be lost here, so
      // the fallback order is explicit tag → top-level `summary` the harness
      // dropped outside the object → the whole trimmed payload.
      const tags = parseLeakedParameterTags(condense)
      const rebuilt: Record<string, unknown> = {}
      if (tags.summary) rebuilt.summary = tags.summary
      if (tags.topic) rebuilt.topic = tags.topic
      if (tags.force) rebuilt.force = /^(1|true|yes)$/i.test(tags.force.trim())
      if (tags.verifiedReadings) rebuilt.verifiedReadings = readingsFromText(tags.verifiedReadings)
      if (rebuilt.summary === undefined) {
        const loose = args as unknown as Record<string, unknown>
        if (typeof loose.summary === 'string' && loose.summary.trim().length > 0) {
          rebuilt.summary = loose.summary.trim()
          repairs.push('condense carried no note; the top-level `summary` text was used as the handoff note')
        } else if (condense.trim().length > 0) {
          rebuilt.summary = condense.trim()
          repairs.push('condense was plain text — read as the handoff note body')
        }
      }
      if (rebuilt.summary !== undefined) {
        next = { ...next, condense: rebuilt as CompressArgs['condense'] }
        if (tags.summary) repairs.push('condense arrived as leaked `<parameter=…>` markup — its fields were read back out')
      }
    }
  } else if (typeof condense === 'boolean' || typeof condense === 'number') {
    if (condense) {
      next = { ...next, condense: {} as CompressArgs['condense'] }
      repairs.push('condense was a bare truthy flag — treated as an election request; its handoff note is still required')
    }
  } else if (Array.isArray(condense)) {
    const first = condense.find((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    if (first !== undefined) {
      next = { ...next, condense: first as CompressArgs['condense'] }
      repairs.push('condense was an array — its first object was used')
    }
  }

  return { args: next, repairs }
}

/**
 * Enforce the items-level `required` contract on the EFFECTIVE content, after
 * the wrapped-arguments envelope has been peeled. The DSH schema gate only
 * sees the model's top-level arguments object — when the call arrives wrapped
 * as `{ arguments: { content: [...] } }`, the top-level `content` property is
 * absent there (it lives inside the envelope), so the gate never checks the
 * items and a missing `summary`/`startSeq`/`endSeq` sailed through to the
 * kernel, which fails late with a field-less "Summary is empty" and sent live
 * sessions into a retry loop (the same failure mode the schema gate fix for
 * the direct form closed). Running the SAME check on the unwrapped content
 * closes that window for both forms, and produces the identical
 * `invalid arguments: missing required property "content[0].summary"` surface
 * by reusing the host's `ToolArgsError` instead of a hand-rolled format.
 * An empty/whitespace-only summary counts as missing (the kernel would
 * reject it anyway — fail early with the field name instead).
 */
export function validateContentItems(content: unknown): void {
  const violations: string[] = []
  if (!Array.isArray(content)) {
    throw new ToolArgsError([
      `"content" must be an array of ranges, one range object, or that list as JSON text — got ${typeof content}`,
    ])
  }
  content.forEach((item, index) => {
    const path = `content[${index}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      violations.push(`"${path}" must be an object`)
      return
    }
    const entry = item as Record<string, unknown>
    if (entry.startSeq === undefined) violations.push(`missing required property "${path}.startSeq"`)
    if (entry.endSeq === undefined) violations.push(`missing required property "${path}.endSeq"`)
    if (typeof entry.summary !== 'string' || entry.summary.trim().length === 0) {
      violations.push(`missing required property "${path}.summary"`)
    }
    for (const key of Object.keys(entry)) {
      if (!(CONTENT_ITEM_KEYS as readonly string[]).includes(key)) violations.push(`"${path}.${key}" is not a declared property`)
    }
  })
  if (violations.length > 0) throw new ToolArgsError(violations)
}

/** The fields the compress `content` items declare — an extra key is a mistake, not a hint. */
const CONTENT_ITEM_KEYS = ['startSeq', 'endSeq', 'summary', 'topic', 'verifiedReadings'] as const

/** The fields the compress `condense` object declares. */
const CONDENSE_KEYS = ['summary', 'topic', 'force', 'verifiedReadings', 'spans'] as const

/**
 * Structural check on the EFFECTIVE `condense` payload, after the shape repair.
 *
 * The declared schema used to carry this contract (`summary` required,
 * `spans[i].note` required, `additionalProperties: false`), and it was the only
 * place that could name a field — until the `oneOf` widening, after which the
 * host's validator answers any structural miss with
 * `"condense" must match exactly one oneOf branch (matched 0)`. That message
 * tells the model nothing about WHICH field, and the note-writing retry it
 * triggers is the single most expensive failure this tool has (~900 output
 * tokens). So the schema now only decides what may reach the handler, and this
 * function reproduces the same field-named copy the gate used to produce, before
 * anything is written.
 */
export function validateCondenseShape(condense: unknown): void {
  if (condense === undefined) return
  const violations: string[] = []
  if (condense === null || typeof condense !== 'object' || Array.isArray(condense)) {
    throw new ToolArgsError([
      `"condense" must be an object carrying the handoff note (text is read as the note body; ${typeof condense} is not a note)`,
    ])
  }
  const entry = condense as Record<string, unknown>
  // Presence + type only, mirroring the old gate's `required: true` on a string.
  // An empty note is NOT refused here: the condense path lands the fold with the
  // missing-headings advisory, and refusing it would be a behavior change this
  // widening is not meant to make.
  if (entry.summary === undefined) violations.push('missing required property "condense.summary"')
  else if (typeof entry.summary !== 'string') violations.push('"condense.summary" must be a string')
  if (entry.topic !== undefined && typeof entry.topic !== 'string') violations.push('"condense.topic" must be a string')
  if (entry.force !== undefined && typeof entry.force !== 'boolean') violations.push('"condense.force" must be a boolean')
  if (entry.verifiedReadings !== undefined
    && !(Array.isArray(entry.verifiedReadings) && entry.verifiedReadings.every((v) => typeof v === 'string'))) {
    violations.push('"condense.verifiedReadings" must be an array of strings')
  }
  if (entry.spans !== undefined) {
    if (!Array.isArray(entry.spans)) violations.push('"condense.spans" must be an array')
    else entry.spans.forEach((span, index) => {
      const path = `condense.spans[${index}]`
      if (span === null || typeof span !== 'object' || Array.isArray(span)) {
        violations.push(`"${path}" must be an object`)
        return
      }
      const s = span as Record<string, unknown>
      if (s.startSeq === undefined) violations.push(`missing required property "${path}.startSeq"`)
      else if (typeof s.startSeq !== 'number' && typeof s.startSeq !== 'string') violations.push(`"${path}.startSeq" must be a seq or a ref`)
      if (s.endSeq === undefined) violations.push(`missing required property "${path}.endSeq"`)
      else if (typeof s.endSeq !== 'number' && typeof s.endSeq !== 'string') violations.push(`"${path}.endSeq" must be a seq or a ref`)
      // `note` is required (must be PRESENT), but an empty string is not a
      // violation: `normalizeSegmentNotes` drops empty notes downstream, exactly
      // as the old schema gate let them through (its `required` only checked
      // presence). Rejecting an empty note here would break a legal call shape.
      if (s.note === undefined) violations.push(`missing required property "${path}.note"`)
      else if (typeof s.note !== 'string') violations.push(`"${path}.note" must be a string`)
      for (const key of Object.keys(s)) {
        if (key !== 'startSeq' && key !== 'endSeq' && key !== 'note') violations.push(`"${path}.${key}" is not a declared property`)
      }
    })
  }
  for (const key of Object.keys(entry)) {
    if (!(CONDENSE_KEYS as readonly string[]).includes(key)) violations.push(`"condense.${key}" is not a declared property`)
  }
  if (violations.length > 0) throw new ToolArgsError(violations)
}

/**
 * One range item, shared by the array form and the bare-object form the model
 * sometimes sends instead of a one-element array. The `required` flags are NOT
 * declared here on purpose: with them, a `oneOf` widening turns a missing field
 * into the schema gate's generic "must match exactly one oneOf branch (matched
 * 0)", which names no field at all. `validateContentItems` runs the same check
 * after the repair and produces the field-named `missing required property
 * "content[0].summary"` copy instead, so the model still learns which field to
 * add — the gate's job is only to admit the shapes we can repair.
 */
const rangeItemProperties = {
  startSeq: {
    oneOf: [
      { type: 'integer' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.startSeq'] },
      { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.startSeq.text'] },
    ],
  },
  endSeq: {
    oneOf: [
      { type: 'integer' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.endSeq'] },
      { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.endSeq.text'] },
    ],
  },
  summary: { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.summary'] },
  topic: { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.item.topic'] },
  // B3 (2026-09-08 governance plan): the handler and region.ts have
  // accepted verifiedReadings since the plan landed, but the declared
  // parameter schema did not list it — `additionalProperties: false`
  // then rejected every live call that carried it
  // (`invalid arguments: "content[0].verifiedReadings" is not a declared
  // property`), so the structured-loss-stopping field was unreachable
  // from the model's tool interface. Declared here; additionalProperties
  // stays false so unknown fields are still rejected.
  verifiedReadings: {
    type: 'array' as const,
    items: { type: 'string' as const },
    description: DEFAULT_TOOL_PARAM_TEXTS['compress.verifiedReadings'],
  },
} as const

export const compressParameters = {
  // Tolerated wrapped-arguments form: some models emit
  // `{ "arguments": "{\"content\": [...]}" }` (double-nested) or
  // `{ "arguments": { "content": [...] } }` instead of the unwrapped
  // `{ "content": [...] }`. The old DSH validator surfaced this as
  // `invalid arguments: "arguments" must be an object` and the model retried
  // forever. `arguments` is accepted as an optional JSON node so the wrapped
  // shape passes schema validation; `handleCompress` unwraps it and falls back
  // to a clear runtime error when neither form carries content. `content` is
  // intentionally NOT `required: true` — a required property would reject the
  // wrapped shape before `handleCompress` can see it. The tool description
  // still tells the model content is mandatory.
  //
  // The items fields are the opposite case, and the rule changed: they used to
  // be `required: true` so the schema gate rejected a summary-less range with
  // `missing required property "content[0].summary"`. Under a `oneOf` widening
  // that precision is lost — the gate answers "must match exactly one oneOf
  // branch (matched 0)", which names no field at all. So the gate's job here is
  // only to ADMIT the shapes we can repair, and `validateContentItems` names the
  // field (same copy, same ToolArgsError) on the repaired value before any
  // write. (`recall` is the exception: ITS fields are all optional because it
  // has two mutually exclusive forms — `query` vs `blockId`/`seq` — so the
  // exclusivity is enforced by the handler with an executable refusal, not by
  // the schema gate.)
  arguments: { type: 'json', description: DEFAULT_TOOL_PARAM_TEXTS['compress.arguments'] },
  topic: { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.topic'] },
  content: {
    // Measured on 742 live `compress` calls: 9 died at the schema gate with
    // `"content" must be an array`, and `coerceCompressShape` — the code that
    // repairs exactly those shapes — never saw them, because the host validates
    // BEFORE the handler runs. Declaring the tolerated shapes is what makes the
    // repair reachable; without it the repair was dead code for the direct form
    // and only the wrapped `{ arguments: … }` envelope could reach it.
    oneOf: [
      {
        type: 'array' as const,
        description: DEFAULT_TOOL_PARAM_TEXTS['compress.content'],
        items: { type: 'object' as const, properties: rangeItemProperties, additionalProperties: true as const },
      },
      {
        type: 'object' as const,
        description: 'One range written directly instead of a one-element array — accepted and treated as a list of one.',
        properties: rangeItemProperties,
        additionalProperties: true as const,
      },
      {
        type: 'string' as const,
        description: 'The range list as a JSON string — accepted and parsed.',
      },
    ],
  },
  force: {
    type: 'boolean' as const,
    description: DEFAULT_TOOL_PARAM_TEXTS['compress.force'],
  },
  condense: {
    // Same reason as `content`: the host gate validates before the handler
    // runs, so a shape it rejects can never be repaired. Live calls show the
    // handoff note landing in this field as TEXT when the model's call markup
    // leaks a `<parameter=summary>` tag into the value; the gate used to bounce
    // those with `"condense" must be an object` and the model paid a full note
    // rewrite (~900 output tokens) to retry the same mistake.
    oneOf: [
      {
        type: 'object' as const,
        // Single source: the default lives in prompts.ts so `tool.condense` is overridable.
        description: DEFAULT_PROMPTS.tools.condense,
        properties: {
          // A-7（2026-11-23）：原来是一行罗列六个字段名，模型记不住也照不出。
          // 改成可直接照抄的填空骨架 —— 骨架比字段清单少花认知，也天然带上
          // 「文件:行号 / 精确值 / 命令」这些真正降低重新发现成本的东西。
          summary: {
            type: 'string' as const,
            // No `required` here: under a `oneOf` the gate's answer to a missing
            // note is "matched 0", which names nothing. `validateCondenseShape`
            // reports `missing required property "condense.summary"` instead.
            description: 'The handoff note replacing the elected stretch. The only hard floor is a NON-EMPTY note — there is no length minimum or skeleton gate; the real limit is its WEIGHT (≤35% of the folded span), and a note far above that is truncated to its head. Fill in this skeleton — replace every <…>, do NOT paste the placeholders:\n'
              + '## Task\n<verbatim or near-verbatim copy of the task this stretch served \u2014 the user\'s own wording, not a retelling>\n'
              + '## Now\n<what you are doing right now, why, and the immediate next step>; done when <concrete criterion>\n'
              + '## Plan\n- <the decomposition of that task, and what counts as complete \u2014 when it is bigger than one step>\n'
              + '## Pointers\n- <file:line / seq / blockId / path + the one fact a resumed session must not re-derive>\n'
              + '  - ALSO carry VERBATIM any user-supplied value a later step must use as-is (credentials, ids, addresses, keys): none can be reconstructed, and dropping one forces the user to repeat it.\n'
              + '## Verification\n- <what you ran, what passed, what failed + the workaround>\n'
              + '## Dead ends\n- <tried X, failed because Y \u2014 so nobody retries it>\n'
              + 'This is a BRIEF FOR THE WORK AHEAD, not a narrative of what happened: pick the facts a resumed session would otherwise re-derive and drop the running commentary.\n'
              + 'Information beats brevity: preserve exact file paths, commands, error strings, identifiers, numeric values and decisions WITH their rationale \u2014 the host\'s own auto-compaction ships with no size budget at all. ## Task and ## Now are required in practice; Pointers, Verification and Dead ends are the fields a resumed session re-derives most expensively \u2014 write them even when short. A note far over the typical size is truncated to its head (skeleton headings survive); a missing heading is only named in the result \u2014 the fold LANDS anyway, so a note never needs rewriting.',
        },
        topic: { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.topic'] },
        force: { type: 'boolean' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.force'] },
        verifiedReadings: { type: 'array' as const, items: { type: 'string' as const }, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.verifiedReadings'] },
        spans: {
          type: 'array' as const,
          items: {
            type: 'object' as const,
            properties: {
              startSeq: {
                oneOf: [
                  { type: 'integer' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.spans.startSeq'] },
                  { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.spans.startSeq'] },
                ],
              },
              endSeq: {
                oneOf: [
                  { type: 'integer' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.spans.endSeq'] },
                  { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.spans.endSeq'] },
                ],
              },
              note: { type: 'string' as const, description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.spans.note'] },
            },
            // Structural checks live in `validateCondenseShape` (see the node comment): under a
            // `oneOf` the gate can only say "matched 0", so it must not be the one naming fields.
            additionalProperties: true as const,
          },
          description: DEFAULT_TOOL_PARAM_TEXTS['compress.condense.spans'],
        },
        },
        // Structural checks live in `validateCondenseShape` (see the node
        // comment): under a `oneOf` the gate can only answer "matched 0", so it
        // must not be the layer that names fields.
        additionalProperties: true,
      },
      {
        type: 'string' as const,
        description: 'Recovery path only: if your call markup leaked a `<parameter=…>` tag, the note text lands here and is read back into the fields above. Prefer the object form — it is the one the description documents.',
      },
    ],
  },
} as const
