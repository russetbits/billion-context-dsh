import type { CompressionState, CoreMessage } from "./types.ts";
/** Host-declared surface facts for status reports. The kernel never resolves
 *  packs — which pack is active is host policy (billion-context #730); the
 *  kernel only renders what the host declares about the active surface. */
export interface StatusReportMeta {
    pack?: string;
    packVersion?: string;
    host?: string;
}
export interface StatusReportOptions {
    scope?: "compressed" | "uncompressed";
    view?: "ranges" | "messages";
    tool?: string;
    sort?: "size" | "time" | "tool" | "age";
    limit?: number;
    meta?: StatusReportMeta;
    /**
     * The block ids whose summary text is STILL in the host's request.
     *
     * The kernel has no surface of its own — a host that durably rewrites history (a `replace`
     * op, not an in-memory splice) can fold a block's OWN summary node away while the block stays
     * `active` in state. Summing every active block then bills text nobody is charged for: a DSH
     * session printed `218K summaries` next to a 106K prompt, and the sections summed past their
     * own total. Absent means the host makes no such distinction — every active block is still
     * visible, which is what an in-memory host (pi, OpenCode) actually has.
     */
    visibleSummaryIds?: Set<string>;
}
export declare function buildStatusReport(state: CompressionState, messages: CoreMessage[], countTokens: (t: string) => number, options?: StatusReportOptions): string;
