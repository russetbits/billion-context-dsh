export declare const statusParameters: {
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
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { ToolEnvironment, TextOutput } from './shared.ts';
export interface StatusArgs {
    /** One-word drilldown selector — the only form exposed to the model. */
    detail?: 'overview' | 'compressed' | 'visible' | 'messages';
    /** INTERNAL: kernel `buildStatusReport` speaks scope/view; never in the schema. */
    scope?: 'compressed' | 'uncompressed';
    view?: 'ranges' | 'messages';
    tool?: string;
    sort?: 'size' | 'time' | 'tool' | 'age';
    limit?: number;
}
export declare function handleStatus(env: ToolEnvironment, rawArgs: StatusArgs, exec: ToolRunContext): Promise<TextOutput>;
