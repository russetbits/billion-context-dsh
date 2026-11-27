import { resolveBlockSpan } from "./block-map.ts";
import { SUMMARY_HEADER } from "./prune.ts";
import { clampPrefix } from "./truncate.ts";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "./types.ts";

export interface DeactivateOptions {
  deep?: boolean;
}

export function deactivateBlock(
  state: CompressionState,
  blockIds: string[],
  options: DeactivateOptions = {},
): CompressionState {
  const targets = new Set(blockIds);

  const updated = state.blocks.map((block) => {
    if (!targets.has(block.blockId) || !block.active) return block;
    return {
      ...block,
      active: false,
      durationMs: block.durationMs,
      createdAt: block.createdAt,
    };
  });

  let final = updated;
  if (options.deep) {
    const visited = new Set<string>();
    const queue: string[] = [];
    for (const id of blockIds) {
      const block = updated.find((b) => b.blockId === id);
      if (block) queue.push(...block.directBlockIds);
    }
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      final = final.map((block) => {
        if (block.blockId !== id) return block;
        queue.push(...block.directBlockIds);
        return block.active ? { ...block, active: false } : block;
      });
    }
  }

  return { ...state, blocks: final };
}

export interface RestoredPreviewResult {
  preview: string;
  restoredCount: number;
}


export interface CollectedContentResult {
  /** Rendered, human-readable content string (empty when count is 0). */
  text: string;
  /** Number of items rendered: direct messages + nested summaries (full=false) or all messages (full=true). */
  count: number;
}

export interface CollectContentOptions {
  /** When true, recurse through all nested tiers to original messages. Default: false (one tier up — nested active children stay folded, their summaries shown). */
  full?: boolean;
}


function formatMessage(message: CoreMessage): string {
  const text = message.text ?? "";
  if (message.toolName && message.contentType !== "text") {
    return `[${message.role} • ${message.toolName}]\n${text}`;
  }
  return `[${message.role}]\n${text}`;
}

function numericPart(blockId: string): number {
  const match = /^b(\d+)$/.exec(blockId);
  return match && match[1] !== undefined ? Number(match[1]) : 0;
}
export function activeAncestorIds(
  state: CompressionState,
  blockId: string,
): string[] {
  const out: string[] = [];
  const visited = new Set<string>([blockId]);
  let frontier: string[] = [blockId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const block of state.blocks) {
      if (visited.has(block.blockId)) continue;
      if (!block.directBlockIds.some((id) => frontier.includes(id))) continue;
      visited.add(block.blockId);
      if (block.active) out.push(block.blockId);
      next.push(block.blockId);
    }
    frontier = next;
  }
  return out;
}
