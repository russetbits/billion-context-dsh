/**
 * compress tool argument surface: schema, seq/args parsing, the wrapped
 * `{ arguments }` envelope peel, and the items-level required gate.
 *
 * Kept out of tools.ts because this is the contract the MODEL sees: a rejected
 * argument must name the offending `content[N].<field>` rather than fail deep
 * inside the fold, so the validation rules and their wording live together.
 */
import type { Session } from '@deepseek-ai/dsh-session';
/** Exported so the ref-width contract test can pin it without a 100K-message fixture. */
export declare function mnRefIndex(value: string): number | null;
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
export declare function parseBoundary(value: number | string, byRef: Record<string, string>, session: Session): number;
export interface CompressArgs {
    /** Tolerated wrapped-arguments form (model-generated double-nesting); the array arm is
     *  the range list that lost its `content` key (see `rangeItemsFromArray`). */
    arguments?: string | {
        content?: CompressArgs['content'];
    } | NonNullable<CompressArgs['content']>;
    topic?: string;
    content?: Array<{
        startSeq: number | string;
        endSeq: number | string;
        summary: string;
        topic?: string;
        verifiedReadings?: string[];
    }>;
    /** Engine-picked fold: the engine names the span, the model writes the handoff note. */
    force?: boolean;
    condense?: {
        summary: string;
        topic?: string;
        verifiedReadings?: string[];
        force?: boolean;
        /** 段级 note：批内每段一行模型小结（主路径）；缺位时指针块落机械描述行兜底。 */
        spans?: Array<{
            startSeq: number | string;
            endSeq: number | string;
            note: string;
        }>;
    };
}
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
export declare function peelEnvelopeLayers(value: unknown, max?: number): unknown;
/**
 * Unwrap the tolerated wrapped-arguments forms back to the canonical shape:
 * `{ arguments: "{\"content\": [...]}" }` or `{ arguments: { content: [...] } }`
 * → `{ content: [...] }`. The direct `{ content: [...] }` form passes through
 * untouched. Returns null when no form carries content (caller raises).
 */
export declare function unwrapCompressArgs(args: CompressArgs): CompressArgs | null;
/**
 * Peel the tolerated wrapped-arguments envelope `{ arguments: {…} }` that some
 * model channels emit for ANY tool — the same double-nesting that birthed
 * `unwrapCompressArgs` (live-verified on acp_status: a drilldown call arrived
 * as `{"arguments":{"scope":"compressed"}}` and was silently dropped, since
 * only compress unwrapped). The envelope may be an object or a JSON string;
 * inner keys win over outer duplicates. Args without an envelope pass through
 * untouched.
 */
export declare function unwrapEnvelope<T extends object>(args: T): T;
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
    readonly args: CompressArgs;
    readonly repairs: string[];
}
export declare function coerceCompressShape(args: CompressArgs): ShapeRepair;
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
export declare function validateContentItems(content: unknown): void;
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
export declare function validateCondenseShape(condense: unknown): void;
export declare const compressParameters: {
    readonly arguments: {
        readonly type: 'json';
        readonly description: string | undefined;
    };
    readonly topic: {
        readonly type: 'string';
        readonly description: string | undefined;
    };
    readonly content: {
        readonly oneOf: readonly [{
            readonly type: 'array';
            readonly description: string | undefined;
            readonly items: {
                readonly type: 'object';
                readonly properties: {
                    readonly startSeq: {
                        readonly oneOf: readonly [{
                            readonly type: 'integer';
                            readonly description: string | undefined;
                        }, {
                            readonly type: 'string';
                            readonly description: string | undefined;
                        }];
                    };
                    readonly endSeq: {
                        readonly oneOf: readonly [{
                            readonly type: 'integer';
                            readonly description: string | undefined;
                        }, {
                            readonly type: 'string';
                            readonly description: string | undefined;
                        }];
                    };
                    readonly summary: {
                        readonly type: 'string';
                        readonly description: string | undefined;
                    };
                    readonly topic: {
                        readonly type: 'string';
                        readonly description: string | undefined;
                    };
                    readonly verifiedReadings: {
                        readonly type: 'array';
                        readonly items: {
                            readonly type: 'string';
                        };
                        readonly description: string | undefined;
                    };
                };
                readonly additionalProperties: true;
            };
        }, {
            readonly type: 'object';
            readonly description: 'One range written directly instead of a one-element array — accepted and treated as a list of one.';
            readonly properties: {
                readonly startSeq: {
                    readonly oneOf: readonly [{
                        readonly type: 'integer';
                        readonly description: string | undefined;
                    }, {
                        readonly type: 'string';
                        readonly description: string | undefined;
                    }];
                };
                readonly endSeq: {
                    readonly oneOf: readonly [{
                        readonly type: 'integer';
                        readonly description: string | undefined;
                    }, {
                        readonly type: 'string';
                        readonly description: string | undefined;
                    }];
                };
                readonly summary: {
                    readonly type: 'string';
                    readonly description: string | undefined;
                };
                readonly topic: {
                    readonly type: 'string';
                    readonly description: string | undefined;
                };
                readonly verifiedReadings: {
                    readonly type: 'array';
                    readonly items: {
                        readonly type: 'string';
                    };
                    readonly description: string | undefined;
                };
            };
            readonly additionalProperties: true;
        }, {
            readonly type: 'string';
            readonly description: 'The range list as a JSON string — accepted and parsed.';
        }];
    };
    readonly force: {
        readonly type: 'boolean';
        readonly description: string | undefined;
    };
    readonly condense: {
        readonly oneOf: readonly [{
            readonly type: 'object';
            readonly description: string;
            readonly properties: {
                readonly summary: {
                    readonly type: 'string';
                    readonly description: string;
                };
                readonly topic: {
                    readonly type: 'string';
                    readonly description: string | undefined;
                };
                readonly force: {
                    readonly type: 'boolean';
                    readonly description: string | undefined;
                };
                readonly verifiedReadings: {
                    readonly type: 'array';
                    readonly items: {
                        readonly type: 'string';
                    };
                    readonly description: string | undefined;
                };
                readonly spans: {
                    readonly type: 'array';
                    readonly items: {
                        readonly type: 'object';
                        readonly properties: {
                            readonly startSeq: {
                                readonly oneOf: readonly [{
                                    readonly type: 'integer';
                                    readonly description: string | undefined;
                                }, {
                                    readonly type: 'string';
                                    readonly description: string | undefined;
                                }];
                            };
                            readonly endSeq: {
                                readonly oneOf: readonly [{
                                    readonly type: 'integer';
                                    readonly description: string | undefined;
                                }, {
                                    readonly type: 'string';
                                    readonly description: string | undefined;
                                }];
                            };
                            readonly note: {
                                readonly type: 'string';
                                readonly description: string | undefined;
                            };
                        };
                        readonly additionalProperties: true;
                    };
                    readonly description: string | undefined;
                };
            };
            readonly additionalProperties: true;
        }, {
            readonly type: 'string';
            readonly description: 'Recovery path only: if your call markup leaked a `<parameter=…>` tag, the note text lands here and is read back into the fields above. Prefer the object form — it is the one the description documents.';
        }];
    };
};
