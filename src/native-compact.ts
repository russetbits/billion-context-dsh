/**
 * `nativeCompactLanguage` — rewrite the HOST backend's summarization instruction.
 *
 * The host's `compaction-basic` stays alive on purpose: the preset realm mounts it
 * as the ONLY provider of the realm-local `compaction` service, and
 * `command-compact` waits on that same service, so disposing it broke all four
 * presets and `/compact` (live-verified 2026-11-27 — see `disableRealmBasics` in
 * src/index.ts). It therefore keeps compressing as a fallback whenever our own
 * pressure path has not fired, and its summary is written in English because
 * `COMPACTION_INSTRUCTION` hardcodes `Write terse bullets, not prose paragraphs`
 * English prose (`@deepseek-ai/dsh-compaction-basic/lib/index.js:274`).
 *
 * `llm/stream` is a WATERFALL, not a read-only observer —
 * `@deepseek-ai/dsh-llm/lib/index.js:2442` `ctx.waterfall(this, "llm/stream", options,
 * () => adapterStream(options, prepared))` — so the ONE interception point for that
 * instruction is here: match the request the host builds (the compaction
 * instruction is appended as the FINAL user message, `:330-337`), swap the prose,
 * and hand the modified options to `next`.
 *
 * Only the prose is swapped. The section HEADINGS stay byte-identical English
 * because (a) the host's prior-checkpoint rule keys on those headings, and
 * (b) a checkpoint written by the host has to stay readable by a model that was
 * told nothing about a language switch. English headings + Chinese body is what a
 * Chinese-prompted session actually wants: the structure is machine-aligned, the
 * content is in the language the task is being conducted in.
 */

/** The stable marker of the host's compaction instruction (its opening sentence). */
export const NATIVE_COMPACTION_MARKER = 'You are now acting as a compaction engine'

/**
 * True when a request's text carries the host's compaction instruction. Matched on
 * the marker alone: the rest of that instruction is a long template the host may
 * reword, and the marker is the sentence that announces the role.
 */
export function isNativeCompactionInstruction(text: string): boolean {
  return text.includes(NATIVE_COMPACTION_MARKER)
}

/**
 * The Chinese rewrite. Headings and the structural contract are verbatim English
 * (see the module note); every instruction sentence is Chinese.
 */
export const NATIVE_COMPACTION_INSTRUCTION_ZH = [
  '你现在充当这个 AI 编码助手的压缩引擎。把 ABOVE 以上的对话浓缩成一个结构化 checkpoint，让另一个模型在完全不丢失关键上下文的情况下接手这项工作。',
  '',
  '严格输出下面这份 Markdown 结构：保留每个小节，保持顺序。用简短的条目（bullet），不要写散文段落。空的小节写 "(none)"，绝不删除小节。',
  '小节标题保持英文原文逐字不变；小节正文一律用中文写，但文件路径、函数名、标识符、报错原文、数值与命令保留英文逐字。',
  '',
  '## Primary Request and Intent',
  '- [用户原始且不断演化的目标；措辞重要的地方逐字引用]',
  '',
  '## Key Technical Concepts',
  '',
  '## Files and Code',
  '',
  '## Errors and Fixes',
  '',
  '## Pending Jobs',
  '',
  '## Current Work',
  '',
  '## Next Step',
  '',
  '## Critical Context',
  '',
  '- 只输出 checkpoint 正文：不得调用任何工具，不得执行任何其他动作。',
  '- 如果对话里已经存在一个 SUMMARY 块，那是 PRIOR checkpoint。不要把它逐字向后复制：保留仍然成立的事实，丢掉过期事实，把新信息合并成同一结构下的一份单一汇总。',
].join('\n')

/** A request the waterfall can hand back, narrowed to what this rewrite needs. */
export interface NativeCompactionRequest {
  readonly messages: ReadonlyArray<{ role?: string; content?: unknown }>
}

/** A request whose message list can be rewritten IN PLACE (the live `GenerateOptions`). */
export interface MutableNativeCompactionRequest<M extends { role?: string; content?: unknown } = { role?: string; content?: unknown }> {
  messages: M[]
}

/**
 * Index of the message carrying the host's compaction instruction, scanning from the
 * END (the host appends it as the FINAL user message, `:330-337`). A multi-block or
 * nested shape must still be matched — the instruction is the whole point of the
 * request, and a shape change would silently restore English summaries.
 */
export function nativeCompactionMessageIndexOf(messages: NativeCompactionRequest['messages']): number | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = textOf(message.content)
    if (text !== null && isNativeCompactionInstruction(text)) return index
  }
  return null
}

/** The instruction text, or `null` when this request is not a compaction call. */
export function nativeCompactionInstructionOf(request: NativeCompactionRequest): string | null {
  const index = nativeCompactionMessageIndexOf(request.messages)
  return index === null ? null : textOf(request.messages[index]!.content)
}

function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  let joined = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string') {
      joined += (block as { text: string }).text
    }
  }
  return joined.length > 0 ? joined : null
}

/**
 * Swap the instruction for the Chinese rewrite, leaving everything else in the
 * request byte-identical (provider, model, tools, history, and the replayed
 * conversation prefix — the host builds that prefix deliberately so the provider's
 * warm cache is reused, `:314-315`).
 *
 * Returns `null` when there is nothing to swap, so the caller passes the original
 * options through untouched.
 */
export function rewriteNativeCompactionRequest<T extends NativeCompactionRequest>(
  request: T,
  instruction: string,
): { readonly messages: readonly unknown[] } | null {
  const index = nativeCompactionMessageIndexOf(request.messages)
  if (index === null) return null
  const messages = request.messages.slice()
  // Each branch of withInstruction produces a carrier legal for ITS own shape: a
  // string carrier stays a string, a block carrier keeps its ContentBlock[] (only
  // one block's text changed). The cast is that observation, not a bypass.
  messages[index] = withInstruction(messages[index]!, instruction) as (typeof messages)[number]
  return { ...request, messages }
}

/**
 * Replace the instruction INSIDE the live request object.
 *
 * The cordis waterfall hands every listener the SAME payload array element
 * (`@deepseek-ai/cordis/lib/index.js:317` — `next()` re-invokes the following
 * listener with `args` unchanged), so a listener cannot swap `options` itself; it
 * can only mutate what `options` points at. The host builds `options` as a plain
 * object with a plain `messages` array and freezes only the instruction message it
 * appends (`dsh-compaction-basic/lib/index.js:331`), so replacing ONE array element
 * is both possible and the minimal edit: every later listener and the adapter
 * itself read the same array and see the swap.
 *
 * Returns `false` (nothing touched) when the request is not a compaction call — an
 * ordinary conversation request must pass through byte-identical.
 */
export function applyNativeCompactionLanguage<M extends { role?: string; content?: unknown }>(
  request: MutableNativeCompactionRequest<M>,
  instruction: string,
): boolean {
  const index = nativeCompactionMessageIndexOf(request.messages)
  if (index === null) return false
  request.messages[index] = withInstruction(request.messages[index]!, instruction) as M
  return true
}

/**
 * The minimal edit of one message: the instruction block's text becomes the rewrite.
 * Single-block carriers keep their shape; a multi-block carrier has its matching text
 * block replaced so sibling blocks survive (the instruction lives in ONE block today,
 * and dropping a sibling would change a request this hook was meant to leave alone).
 * A frozen carrier is copied rather than mutated.
 */
function withInstruction<T extends { role?: string; content?: unknown }>(message: T, instruction: string): T {
  if (typeof message.content === 'string') return { ...message, content: instruction }
  if (!Array.isArray(message.content)) return message
  return {
    ...message,
    content: message.content.map((block: unknown) => (block !== null && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string'
      && isNativeCompactionInstruction((block as { text: string }).text)
      ? { ...(block as object), text: instruction }
      : block)),
  }
}
