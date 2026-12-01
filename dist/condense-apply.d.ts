/**
 * The compress TOOL HANDLER (`handleCompress`) and everything a fold has to do
 * once it is elected: the condense branch, multi-span batches, advisory notes,
 * and the per-block result lines the model reads back.
 *
 * The handler is the only writer of a MODEL-authored fold. `/acp-prune compress`
 * is a separate, simpler T1 range transaction (`compressText`, src/commands.ts)
 * that shares the guard checks but not the election — it has no engine pick to
 * make — and that divergence is deliberate, not an accident to unify.
 */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { Session } from '@deepseek-ai/dsh-session';
import { CompressArgs } from './compress-args.ts';
import { ToolEnvironment, TextOutput } from './shared.ts';
/**
 * Duplicate-note verdict for the CONDENSE submission path. Refuses ONLY the harmful
 * shape measured on the live session (measured 2026-11-26): the submitted note is
 * identical to the most recent landed block's note AND the submitted number range
 * INTERSECTS that block's coverage AND the fold does not absorb that block's
 * checkpoint — i.e. two copies of the same note would co-exist on the surface.
 * Absorption is exempt: when the fold takes the recent block's checkpoint into its
 * shadowed span (what a distillation does), the old note leaves the surface with
 * its block and a repeated text is harmless. Non-intersecting repeats are also
 * exempt: the block-ref distill rhythm legitimately re-runs the same note across
 * disjoint segments of one prefix. Returns null when the submission is acceptable.
 *
 * `spanAbsorbsCheckpoint` is what the CALLER resolved (an endSeq that names a
 * block ref absorbs every older block's checkpoint), because at call time the
 * handler has not yet balanced the edges. `startSeq`/`endSeq` are the raw
 * submitted numbers, used only for the numeric intersect test.
 */
export declare function duplicateCondenseNoteVerdict(session: Session, items: ReadonlyArray<{
    startSeq: number;
    endSeq: number;
    summary: string;
    spanAbsorbsCheckpoint?: boolean;
}>): string | null;
export declare function handleCompress(env: ToolEnvironment, args: CompressArgs, exec: ToolRunContext): Promise<TextOutput>;
