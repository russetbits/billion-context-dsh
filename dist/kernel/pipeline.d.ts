import type { CompressionState, CoreMessage, NudgeDecision } from "./types.ts";
export interface PipelineContext {
    readonly config: import("./types.ts").Config;
    readonly tokenCount: number;
    readonly countTokens: (text: string) => number;
}
export interface NodeEffects {
    nudge?: NudgeDecision;
    recommendation?: import("./types.ts").Recommendation;
    truncatedCount?: number;
    terminalEscape?: import("./types.ts").TerminalEscapeSignal;
    truncationSkipped?: string;
    readonly [key: string]: unknown;
}
export interface NodeIO {
    messages: CoreMessage[];
    state: CompressionState;
    effects: NodeEffects;
}
export interface PipelineNode {
    readonly name: string;
    run(io: NodeIO, ctx: PipelineContext): NodeIO;
    enabled?: (io: NodeIO, ctx: PipelineContext) => boolean;
}
export declare function runPipeline(nodes: readonly PipelineNode[], initial: NodeIO, ctx: PipelineContext): NodeIO;
