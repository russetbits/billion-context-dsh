import type { Config, CoreMessage } from "./types.ts";

/** Tools that are ALWAYS protected, regardless of user config. These are ACP's
 *  own metadata tools whose records must remain in context: compress calls carry
 *  the summaries that `recall` reads back, and the system prompt treats past
 *  compress calls as load-bearing metadata. Letting one be folded away breaks
 *  both the read-back path and the "summary is historical" contract.
 *  Upstream this list also carried `acp_rule` (the persistent-rule tool, whose
 *  module this fork never had) and the prose spoke of `decompress` (renamed to
 *  `recall`, and recall results are deliberately NOT always-protected — see
 *  NEVER_PRESERVE_RECENT_TOOLS below). A name this adapter never registers
 *  cannot match any message, so keeping it only makes the list look
 *  load-bearing when it is inert; `tests/kernel-protected-tools.test.ts` now
 *  checks every entry against the tool names the engine actually registers. */
export const ALWAYS_PROTECTED_TOOLS = ["compress"] as const;

/** Tool results that must NEVER participate in the soft-protected recent zone
 *  (preserveRecentMessages / preserveRecentTokens / last user message).
 *
 *  These tools return large content (restored blocks, search hits, file bodies,
 *  command output). If such a result lands in the last-N window it becomes
 *  un-compressible: the model cannot reclaim that context, and it never appears
 *  in the compressible-ranges recommendation list. Excluding these tools from
 *  the protected zone lets the model compress them again immediately, while
 *  still leaving them visible (the host's preserveRecent is about not
 *  compressing the active working set, not about which tool results are in
 *  scope).
 *
 *  - `decompress`: large restored content as an inline tool result.
 *  - `search_context`: large result lists (10 ranked hits with previews).
 *  - `recall`: this fork's engine tool that replaced the two above in one call
 *    (SEARCH over block summaries OR a READ of a block's original messages), so
 *    its result is exactly the same class of payload — a whole shadowed block can
 *    come back in one result. Listing only the retired names was a rename miss:
 *    the dump then landed in the last-N window, locked itself there, and hid the
 *    rest of the tail from the compressible-range recommendations.
 *  - `read`: file/image contents — the largest common source of context bloat.
 *  - `bash`: command output (build/test/logs) — frequently large and spent.
 *
 *  Note: this only affects the recent-zone computation. Such messages remain
 *  fully visible and compressible like any ordinary message. */
export const NEVER_PRESERVE_RECENT_TOOLS = [
  "decompress",
  "search_context",
  "recall",
  "read",
  "bash",
] as const;

/** True for tool-call / tool-result messages whose toolName matches one of
 *  the recent-zone exclusion patterns — i.e. tool results (like decompress)
 *  that should be excluded from the soft-protected recent zone.
 *
 *  `patterns` defaults to NEVER_PRESERVE_RECENT_TOOLS when omitted/undefined
 *  (the built-in list stays the default behavior); an explicit array —
 *  including `[]` — replaces it verbatim. Patterns use the same glob-suffix
 *  matching as protectedTools; exact names behave exactly as before.
 *
 *  `preservePatterns` (config.preserveRecentTools) is then SUBTRACTED from
 *  that effective list (glob-suffix matching against the list entries), so
 *  `preserveRecentTools: ["read"]` protects fresh read results without
 *  restating the built-in list (upstream billion-context #1198/#1277).
 *  Unset or empty = no subtraction. */
export function isNeverPreserveRecent(
  msg: CoreMessage,
  patterns?: readonly string[],
  preservePatterns?: readonly string[],
): boolean {
  if (msg.contentType !== "tool-call" && msg.contentType !== "tool-result") {
    return false;
  }
  if (!msg.toolName) return false;
  const base =
    patterns === undefined
      ? (NEVER_PRESERVE_RECENT_TOOLS as readonly string[])
      : patterns;
  const list =
    preservePatterns === undefined || preservePatterns.length === 0
      ? base
      : base.filter(
          (tool) => !preservePatterns.some((p) => matchToolPattern(tool, p)),
        );
  for (const pattern of list) {
    if (matchToolPattern(msg.toolName, pattern)) return true;
  }
  return false;
}

/** Match a tool name against a pattern: an exact name or a trailing-`*` prefix
 *  glob. CASE-INSENSITIVE on both sides — client hosts disagree on tool-name
 *  casing (opencode `read` vs Claude/ZCode `Read`), so every knob built on this
 *  matcher must treat them as equal (billion-context#1725). Monotonic: only adds
 *  matches, never removes one that held under exact matching. */
export function matchToolPattern(toolName: string, pattern: string): boolean {
  const name = toolName.toLowerCase();
  const pat = pattern.toLowerCase();
  if (pat.endsWith("*")) {
    return name.startsWith(pat.slice(0, -1));
  }
  return name === pat;
}

export function isMessageProtected(
  msg: CoreMessage,
  config: Pick<Config, "protectedTools" | "isToolProtected">,
): boolean {
  // tool-result carries the same toolName as its tool-call (the host projects
  // it), so checking toolName covers both sides of a tool exchange.
  if (
    (msg.contentType !== "tool-call" && msg.contentType !== "tool-result") ||
    !msg.toolName
  ) {
    return false;
  }

  // Hard-coded protection: ACP metadata tools are never compressible.
  if ((ALWAYS_PROTECTED_TOOLS as readonly string[]).includes(msg.toolName)) {
    return true;
  }

  for (const pattern of config.protectedTools) {
    if (matchToolPattern(msg.toolName, pattern)) return true;
  }

  if (config.isToolProtected?.(msg.toolName, msg.text)) return true;

  return false;
}

/** Build the set of toolCallIds whose tool-call is protected. Use this to also
 *  protect tool-results that lack a toolName (common when the host projects a
 *  tool-result with only toolCallId). Without it, the result half of a
 *  protected tool exchange leaks into compressible ranges. */
export function collectProtectedToolCallIds(
  messages: CoreMessage[],
  config: Pick<Config, "protectedTools" | "isToolProtected">,
): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    if (
      m.contentType === "tool-call" &&
      m.toolCallId &&
      isMessageProtected(m, config)
    ) {
      ids.add(m.toolCallId);
    }
  }
  return ids;
}

/** Like isMessageProtected, but also matches tool-results by toolCallId against
 *  the protected call set. Use when you have the full message list available. */
export function isMessageProtectedWithPairing(
  msg: CoreMessage,
  config: Pick<Config, "protectedTools" | "isToolProtected">,
  protectedCallIds: Set<string>,
): boolean {
  if (isMessageProtected(msg, config)) return true;
  if (
    msg.contentType === "tool-result" &&
    msg.toolCallId &&
    protectedCallIds.has(msg.toolCallId)
  ) {
    return true;
  }
  return false;
}

/** "Latest only" protection set: for each protectedLatestTools pattern, the
 *  LAST tool-call matching it (in message order) plus its paired result. Older
 *  instances of the same tool stay compressible. Use for cumulative-snapshot
 *  tools (e.g. todo_list) where only the newest result is the source of truth
 *  and every older result is strictly redundant.
 *
 *  `callIds` holds the latest calls' toolCallIds (pairing covers the result
 *  half, including results projected without a toolName); `msgIds` holds
 *  latest calls that lack a toolCallId (pairing impossible — protect by id). */
export interface LatestProtected {
  callIds: Set<string>;
  msgIds: Set<string>;
}

export function collectLatestProtected(
  messages: CoreMessage[],
  config: Pick<Config, "protectedLatestTools">,
): LatestProtected {
  const callIds = new Set<string>();
  const msgIds = new Set<string>();
  const patterns = config.protectedLatestTools ?? [];
  if (patterns.length === 0) return { callIds, msgIds };
  for (const pattern of patterns) {
    let last: CoreMessage | undefined;
    for (const m of messages) {
      if (
        m.contentType === "tool-call" &&
        m.toolName &&
        matchToolPattern(m.toolName, pattern)
      ) {
        last = m;
      }
    }
    if (!last) continue;
    if (last.toolCallId) callIds.add(last.toolCallId);
    else msgIds.add(last.id);
  }
  return { callIds, msgIds };
}

/** True when msg is a latest-protected tool-call, or the tool-result paired to
 *  one (by toolCallId). */
export function isMessageLatestProtected(
  msg: CoreMessage,
  latest: LatestProtected,
): boolean {
  if (msg.contentType === "tool-call" && latest.msgIds.has(msg.id)) return true;
  if (
    (msg.contentType === "tool-call" || msg.contentType === "tool-result") &&
    msg.toolCallId &&
    latest.callIds.has(msg.toolCallId)
  ) {
    return true;
  }
  return false;
}

/** Wire-sidecar fields carrying media/attachment payloads whose bytes live
 *  OUTSIDE msg.text (images, image blocks inside a structured Anthropic
 *  tool_result, or opaque file refs such as DeepSeek Files API
 *  `{type:"file"}`). Folding such a message into a summary destroys the
 *  payload permanently: hosts rebuild requests from their own history and the
 *  kernel holds no server-side archive (billion-context#1188). Typed
 *  structurally rather than as BiliMessage because core modules must not
 *  import from src/wire/. */
interface MediaSidecar {
  imageBase64?: string;
  rawOpenaiContent?: unknown;
  rawOpenaiContentParts?: unknown[];
  rawAnthropicBlock?: unknown;
  rawResponsesItem?: unknown;
}

export function hasMediaPayload(msg: CoreMessage): boolean {
  const m = msg as CoreMessage & MediaSidecar;
  if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0)
    return true;
  if (m.rawOpenaiContent != null) return true;
  if (
    Array.isArray(m.rawOpenaiContentParts) &&
    m.rawOpenaiContentParts.length > 0
  )
    return true;
  const ab = m.rawAnthropicBlock;
  if (isObjWith(ab, "type", "image")) return true;
  // A structured tool_result sidecar is media only when its content array
  // holds non-text blocks (images); text-only structured results carry no
  // bytes outside msg.text.
  if (isObjWith(ab, "type", "tool_result")) {
    const content = (ab as { content?: unknown }).content;
    if (Array.isArray(content))
      return content.some((p) => !isObjWith(p, "type", "text"));
  }
  const item = m.rawResponsesItem;
  if (isObjWith(item, "type", "input_image")) return true;
  if (item && typeof item === "object") {
    const content = (item as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content.some((p) => isObjWith(p, "type", "input_image"));
    }
  }
  return false;
}

function isObjWith(v: unknown, key: string, value: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as Record<string, unknown>)[key] === value
  );
}
