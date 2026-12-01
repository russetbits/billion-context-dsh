/**
 * Parameter-text plumbing: `withParamTexts` patches a tool's parameter
 * descriptions from the operator's `config.prompts.textOverrides`, and the
 * per-tool parameter surfaces live next to the wording they patch.
 */
import { type ResolvedPrompts } from './prompts.ts';
/**
 * The compress parameter sheet with the model-facing copy replaced by the
 * RESOLVED text. Returns the shared constant object untouched (same reference)
 * when nothing was overridden, so the default path allocates nothing and
 * `tests/g5-governance.test.ts` keeps reading the shipped sheet.
 *
 * Two layers ride here: the TOOL-level `condense` description (`tool.condense`)
 * and the 14 PARAMETER-level texts (`tool.param.compress.*`).
 */
export declare function compressParametersFor(prompts: ResolvedPrompts): {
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
/** `recall` 的 7 个参数文案(`tool.param.recall.*`)。 */
export declare function recallParametersFor(prompts: ResolvedPrompts): {
    readonly query: {
        readonly type: 'string';
        readonly description: string | undefined;
    };
    readonly blockId: {
        readonly type: 'string';
        readonly description: string | undefined;
    };
    readonly seq: {
        readonly type: 'integer';
        readonly description: string | undefined;
    };
    readonly chars: {
        readonly type: 'integer';
        readonly description: string | undefined;
    };
    readonly maxResults: {
        readonly type: 'integer';
        readonly description: string | undefined;
    };
    readonly offset: {
        readonly type: 'integer';
        readonly description: string | undefined;
    };
    readonly pageLimit: {
        readonly type: 'integer';
        readonly description: string | undefined;
    };
};
/** `acp_status` 的 4 个参数文案(`tool.param.acpStatus.*`)。 */
export declare function statusParametersFor(prompts: ResolvedPrompts): {
    detail: {
        type: 'string';
        enum: readonly ['overview', 'compressed', 'visible', 'messages'];
        description: string | undefined;
    };
    tool: {
        type: 'string';
        description: string | undefined;
    };
    sort: {
        type: 'string';
        enum: readonly ['size', 'time', 'tool', 'age'];
        description: string | undefined;
    };
    limit: {
        type: 'integer';
        description: string | undefined;
    };
};
