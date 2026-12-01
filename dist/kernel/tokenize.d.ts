export declare function defaultCountTokens(text: string): number;
export declare function thinkingTokenValue(thinking: number | undefined): number;
/** Total metered size of a core message: visible text plus any host-projected
 *  thinking payload (CoreMessage.thinkingTokens). Every per-message counting
 *  site (range recommendations, block compressedTokens, status reports, context
 *  breakdown) goes through this so all surfaces share one caliber. */
export declare function countMessageTokens(message: {
    text?: string;
    thinkingTokens?: number;
}, countTokens?: TokenCountFn): number;
export type TokenCountFn = (text: string) => number;
