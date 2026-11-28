import type { CompressionState } from "./types.ts";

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
