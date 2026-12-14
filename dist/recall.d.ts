import { type SearchDoc } from './kernel/index.ts';
import type { Session } from '@deepseek-ai/dsh-session';
import { type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { ToolEnvironment, TextOutput } from './shared.ts';
/**
 * `recall` merges the two ways back into the append-only log into ONE tool:
 * the SEARCH form (`query`) and the READ form (`blockId` / `seq`). They are
 * mutually exclusive — a search returns refs, a read returns bytes — and the
 * handler refuses a call that carries both (see `handleRecall`).
 */
export declare const recallParameters: {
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
export interface RecallArgs {
    query?: string;
    blockId?: string;
    seq?: number;
    chars?: number;
    maxResults?: number;
    offset?: number;
    pageLimit?: number;
}
/** Resolve a block arg to its durable compaction id: exact `bN` kernel ref
 *  first (acp_status shows `bN`), then the compaction-id prefix match that
 *  `recall` and /acp-prune have always used. The `bN` branch is exact
 *  (`/^b\d+$/` with `$`), so a UUID that happens to start with `b1` cannot be
 *  shadowed — full UUIDs and 8-char prefixes never match the anchored regex. */
export declare function resolveBlockId(session: Session, arg: string): string | null;
/**
 * The ONE model-facing way back into the append-only log.
 *
 * Two mutually exclusive forms, dispatched here:
 *  - SEARCH — `query` → hybrid retrieval over block summaries, shadowed
 *    originals and the still-visible surface (`handleSearch`);
 *  - READ   — `seq` (one event, `chars`-capped) or `blockId` (a paged block
 *    dump) → original bytes from the log, read-only.
 * A call carrying both forms, or neither, is refused with an executable note:
 * the old split (two tools, one schema each) made an ambiguous call impossible,
 * a merged schema does not, so the refusal has to teach the retry.
 */
export declare function handleRecall(env: ToolEnvironment, rawArgs: RecallArgs, exec: ToolRunContext): TextOutput;
/**
 * Build the unified SearchDoc[] from the log: one block doc per ledger entry
 * (ref = compactionId, so `recall({ blockId })` closes the loop) plus one
 * message doc per shadowed ORIGINAL (expanded through distilled parents; each
 * seq is claimed by the earliest/innermost block that covered it, mirroring
 * pi's owner map — recall on that block recovers the original).
 * Cached per log snapshot (see searchDocsCache). Exported for the issue #133
 * regression tests (not part of the public API — index.ts re-exports only).
 */
export declare function buildSearchDocs(session: Session): SearchDoc[];
