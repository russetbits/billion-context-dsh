/**
 * `nativeCompactLanguage` — rewrite the HOST backend's summarization instruction.
 *
 * The host's `compaction-basic` stays alive on purpose: the preset realm mounts it
 * as the ONLY provider of the realm-local `compaction` service, and
 * `command-compact` waits on that same service, so disposing it broke all four
 * presets and `/compact` (live-verified 2026-11-27 — see the retirement note in
 * `disableBasicOnce` in src/index.ts). It therefore keeps compressing as a fallback whenever our own
 * pressure path has not fired, and its summary is written in English because
 * `COMPACTION_INSTRUCTION` hardcodes `Write terse bullets, not prose paragraphs`
 * English prose (`@deepseek-ai/dsh-compaction-basic`, the `COMPACTION_INSTRUCTION`
 * template).
 *
 * `llm/stream` is a WATERFALL, not a read-only observer —
 * `@deepseek-ai/dsh-llm`'s `streamWithRegistration` runs
 * `ctx.waterfall(this, "llm/stream", options, () => adapterStream(options, prepared))`
 * — so the ONE interception point for that
 * instruction is here: match the request the host builds (the compaction
 * instruction is appended as the FINAL user message — the `deepFreeze`d element of
 * `const messages = [...input.messages, deepFreeze({ … })]` in that same package),
 * swap the prose,
 * and hand the modified options to `next`.
 *
 * Only the prose is swapped. The section HEADINGS stay byte-identical English
 * because (a) the host's prior-checkpoint rule keys on those headings, and
 * (b) a checkpoint written by the host has to stay readable by a model that was
 * told nothing about a language switch. English headings + Chinese body is what a
 * Chinese-prompted session actually wants: the structure is machine-aligned, the
 * content is in the language the task is being conducted in.
 */
/**
 * The stable marker of the host's compaction instruction (its opening sentence).
 *
 * Host 0.3.0 reworded it: the 0.2.x line opened with `You are now acting as a compaction
 * engine`, 0.3.0 opens with `You are performing a CONTEXT CHECKPOINT COMPACTION`. One
 * build serves one host line, so this constant tracks the 0.3.0 spelling only — NC-1 and
 * HC-3 go red when the host rewords it again, which is the only way this rewrite can
 * break silently (a missed marker leaves `nativeCompactLanguage` mounted and inert).
 */
export declare const NATIVE_COMPACTION_MARKER = "You are performing a CONTEXT CHECKPOINT COMPACTION";
/**
 * True when a request's text carries the host's compaction instruction. Matched on
 * the marker alone: the rest of that instruction is a long template the host may
 * reword, and the marker is the sentence that announces the role.
 */
export declare function isNativeCompactionInstruction(text: string): boolean;
/**
 * The Chinese rewrite. Headings and the structural contract are verbatim English
 * (see the module note); every instruction sentence is Chinese.
 */
export declare const NATIVE_COMPACTION_INSTRUCTION_ZH: string;
/** A request the waterfall can hand back, narrowed to what this rewrite needs. */
export interface NativeCompactionRequest {
    readonly messages: ReadonlyArray<{
        role?: string;
        content?: unknown;
    }>;
}
/** A request whose message list can be rewritten IN PLACE (the live `GenerateOptions`). */
export interface MutableNativeCompactionRequest<M extends {
    role?: string;
    content?: unknown;
} = {
    role?: string;
    content?: unknown;
}> {
    messages: M[];
}
/**
 * Index of the message carrying the host's compaction instruction, scanning from the
 * END (the host appends it as the FINAL user message, `:330-337`). A multi-block or
 * nested shape must still be matched — the instruction is the whole point of the
 * request, and a shape change would silently restore English summaries.
 */
export declare function nativeCompactionMessageIndexOf(messages: NativeCompactionRequest['messages']): number | null;
/**
 * The ONE rewrite path: {@link applyNativeCompactionLanguage}. An older sibling here
 * returned a copied request instead of mutating it; the cordis waterfall hands every
 * listener the same payload array, so a copied request is a value no later listener or
 * the adapter ever reads — the pure form could never take effect and was removed rather
 * than kept as a test-only twin of the live path.
 *
 * Replace the instruction INSIDE the live request object.
 *
 * The cordis waterfall hands every listener the SAME payload array element
 * (`@deepseek-ai/cordis`'s `waterfall()` dispatch — `next()` calls
 * `Reflect.apply(callback, thisArg, [...args, next])`, so the argument array is
 * never rebuilt between listeners), so a listener cannot swap `options` itself; it
 * can only mutate what `options` points at. The host builds `options` as a plain
 * object with a plain `messages` array and freezes only the instruction message it
 * appends (`@deepseek-ai/dsh-compaction-basic`'s
 * `const messages = [...input.messages, deepFreeze({ … })]`), so replacing ONE array element
 * is both possible and the minimal edit: every later listener and the adapter
 * itself read the same array and see the swap.
 *
 * Returns `false` (nothing touched) when the request is not a compaction call — an
 * ordinary conversation request must pass through byte-identical.
 */
export declare function applyNativeCompactionLanguage<M extends {
    role?: string;
    content?: unknown;
}>(request: MutableNativeCompactionRequest<M>, instruction: string): boolean;
