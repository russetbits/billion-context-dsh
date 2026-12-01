import type { BlockSpan, CompressionBlock, CompressionState, MessageRefMap } from "./types.ts";
/** Resolve a block's current ref span. Prefers the stored startRef/endRef
 *  (assigned at creation from the requested range); falls back to the
 *  min/max of effectiveMessageIds' refs for blocks persisted before those
 *  fields existed. Stored refs are only trusted when both are message refs —
 *  block-boundary specs (startId "bN") are stored verbatim on tier-distilled
 *  blocks and must not render as spans. Returns null when nothing resolves. */
export declare function resolveBlockSpan(block: CompressionBlock, byRaw: MessageRefMap["byRaw"]): {
    startRef: string;
    endRef: string;
} | null;
export declare function activeBlockSpans(state: CompressionState): BlockSpan[];
