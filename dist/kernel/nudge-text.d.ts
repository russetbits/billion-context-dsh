import type { NudgeDecision, CompressibleRange, ProtectedRange } from "./types.ts";
import type { Prompts } from "./prompts.ts";
export type NudgeVoice = "gentle" | "emergency";
export interface NudgePromptSections {
    efficiencyNote?: string | null;
    emergencyHeader?: string | null;
    t2Guidance?: string | null;
    t3Guidance?: string | null;
    /**
     * Render without the philosophy / HOW TO COMPRESS / tier-rule blocks.
     * A host that injects those sections once into the system prompt would
     * otherwise re-bill the same text in every nudge it appends (measured ≈6 KB
     * per nudge on a long session). The frame, the context breakdown, the tier
     * line and the batch tip stay. Default false keeps the upstream layout.
     */
    omitGuidance?: boolean;
}
export interface RenderedNudge {
    voice: NudgeVoice;
    text: string;
}
export declare function formatRanges(compressible: CompressibleRange[], protectedRanges: ProtectedRange[]): string;
export declare function renderNudgeText(decision: NudgeDecision, prompts?: Prompts, sections?: NudgePromptSections): RenderedNudge;
