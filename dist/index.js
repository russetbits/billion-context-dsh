// src/index.ts
import {
  CompactionEngine,
  CompactionId as CompactionId2,
  ManualCompactionError
} from "@deepseek-ai/dsh-compaction";

// src/kernel/refs.ts
var REF_WIDTH = 5;
var MIN_INDEX = 1;
var MAX_INDEX = 9999999;
var REF_PATTERN = /^m0*(\d{1,7})$/;
var BLOCKED_REF = "BLOCKED";
function indexToRef(index) {
  if (!Number.isInteger(index) || index < MIN_INDEX || index > MAX_INDEX) {
    throw new RangeError(
      `ref index out of bounds: ${index} (allowed ${MIN_INDEX}-${MAX_INDEX})`
    );
  }
  return `m${String(index).padStart(REF_WIDTH, "0")}`;
}
function refToIndex(ref) {
  const match = REF_PATTERN.exec(ref.trim().toLowerCase());
  if (!match) return null;
  const index = Number(match[1]);
  if (index < MIN_INDEX || index > MAX_INDEX) return null;
  return index;
}
function refForRaw(map, rawId) {
  return map.byRaw[rawId] ?? null;
}
function assignRefs(messages, options) {
  const map = {
    byRaw: { ...options.existing.byRaw },
    byRef: { ...options.existing.byRef }
  };
  let cursor = Number.isInteger(options.nextIndex) && options.nextIndex >= MIN_INDEX ? options.nextIndex : MIN_INDEX;
  let newlyAssigned = 0;
  for (const message of messages) {
    if (!message.id || options.shouldSkip?.(message)) continue;
    if (map.byRaw[message.id]) continue;
    if (options.isProtected?.(message)) {
      map.byRaw[message.id] = BLOCKED_REF;
      continue;
    }
    const ref = allocateFreeRef(map, cursor);
    cursor = ref.index + 1;
    map.byRaw[message.id] = ref.text;
    map.byRef[ref.text] = message.id;
    newlyAssigned++;
  }
  return { map, nextIndex: cursor, newlyAssigned };
}
function allocateFreeRef(map, start) {
  let candidate = Math.max(start, MIN_INDEX);
  while (candidate <= MAX_INDEX) {
    const text = indexToRef(candidate);
    if (!map.byRef[text]) {
      return { text, index: candidate };
    }
    candidate++;
  }
  throw new Error(
    `ref capacity exhausted: cannot allocate beyond ${indexToRef(MAX_INDEX)}`
  );
}
function highestUsedIndex(map) {
  let highest = 0;
  for (const ref of Object.values(map.byRaw)) {
    const index = ref === BLOCKED_REF ? null : refToIndex(ref);
    if (index !== null && index > highest) highest = index;
  }
  return highest;
}

// src/kernel/state.ts
function createInitialState() {
  return {
    blocks: [],
    messageRefs: { byRaw: {}, byRef: {} },
    nudge: { lastNudgeShownTokens: 0, anchors: {} },
    stats: {
      tokensCompressed: 0,
      compressionCount: 0
    },
    nextBlockId: 1,
    nextRunId: 1
  };
}
function allocateBlockId(state) {
  const id = state.nextBlockId;
  state.nextBlockId = Math.max(1, id) + 1;
  return `b${id}`;
}
function allocateRunId(state) {
  const id = state.nextRunId;
  state.nextRunId = Math.max(1, id) + 1;
  return `r${id}`;
}
function blockById(state, blockId) {
  return state.blocks.find((block) => block.blockId === blockId);
}
function activeBlocks(state) {
  return state.blocks.filter((block) => block.active);
}
function coveredMessageIds(state) {
  const covered = /* @__PURE__ */ new Set();
  for (const block of state.blocks) {
    if (!block.active) continue;
    for (const id of block.effectiveMessageIds) covered.add(id);
  }
  return covered;
}
function advanceSurvival(state, promotionThreshold) {
  for (const block of state.blocks) {
    if (!block.active) continue;
    block.survivedCount += 1;
    if (block.survivedCount >= promotionThreshold) {
      block.generation = "old";
    }
  }
}

// src/kernel/prune.ts
var SUMMARY_HEADER = "[Compressed conversation section]";
var SUMMARY_ID_PREFIX = "acp_summary_";
function summaryMessageId(blockId) {
  return `${SUMMARY_ID_PREFIX}${blockId}`;
}
function isSummaryMessageId(id) {
  return id.startsWith(SUMMARY_ID_PREFIX);
}
function baseIdOf(id) {
  const hash = id.indexOf("#");
  return hash > 0 ? id.substring(0, hash) : id;
}
function isCovered(id, coveredBases) {
  return coveredBases.has(baseIdOf(id));
}
function isRenderedSummaryMessage(message) {
  return isSummaryMessageId(message.id) && message.role === "system" && message.contentType === "text";
}
function prune(messages, state, options = {}) {
  const covered = coveredMessageIds(state);
  if (covered.size === 0) return [...messages];
  const coveredBases = /* @__PURE__ */ new Set();
  for (const id of covered) coveredBases.add(baseIdOf(id));
  const inject = options.injectSummaries ?? true;
  const firstUserIndex = messages.findIndex(
    (message) => message.role === "user"
  );
  const baseIndexById = /* @__PURE__ */ new Map();
  const summaryIndexById = /* @__PURE__ */ new Map();
  messages.forEach((message, index) => {
    const base = baseIdOf(message.id);
    const existing = baseIndexById.get(base);
    if (existing === void 0 || index < existing)
      baseIndexById.set(base, index);
    if (isRenderedSummaryMessage(message))
      summaryIndexById.set(message.id, index);
  });
  const anchors = inject ? collectSummaryAnchors(state, baseIndexById, summaryIndexById) : [];
  return stripOrphanedReasoning(
    stripOrphanedToolResults(
      stripOrphanedToolCalls(
        rebuildMessages(messages, coveredBases, firstUserIndex, anchors)
      )
    )
  );
}
function collectSummaryAnchors(state, baseIndexById, summaryIndexById) {
  const anchors = [];
  for (const block of activeBlocks(state)) {
    const existingIndex = summaryIndexById.get(summaryMessageId(block.blockId));
    if (existingIndex !== void 0) {
      anchors.push({
        blockId: block.blockId,
        summary: block.summary,
        topic: block.topic,
        insertAt: existingIndex
      });
      continue;
    }
    let earliest = null;
    for (const id of block.effectiveMessageIds) {
      const index = baseIndexById.get(baseIdOf(id));
      if (index !== void 0 && (earliest === null || index < earliest)) {
        earliest = index;
      }
    }
    anchors.push({
      blockId: block.blockId,
      summary: block.summary,
      topic: block.topic,
      insertAt: earliest ?? 0
    });
  }
  anchors.sort((left, right) => left.insertAt - right.insertAt);
  return anchors;
}
function buildAnchorPairingIndex(messages) {
  const n = messages.length;
  const resultIndexByCallId = /* @__PURE__ */ new Map();
  messages.forEach((message, at) => {
    if (message.contentType !== "tool-result") return;
    if (typeof message.toolCallId !== "string") return;
    if (!resultIndexByCallId.has(message.toolCallId)) {
      resultIndexByCallId.set(message.toolCallId, at);
    }
  });
  const runStart = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; ) {
    if (messages[i].role !== "assistant") {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && messages[j + 1].role === "assistant") j++;
    for (let k = i; k <= j; k++) runStart[k] = i;
    i = j + 1;
  }
  const prefixEnd = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const message = messages[i];
    let end = 0;
    if (message.role === "assistant" && message.contentType === "tool-call" && typeof message.toolCallId === "string") {
      const resultIndex = resultIndexByCallId.get(message.toolCallId);
      if (resultIndex !== void 0) end = resultIndex + 1;
    }
    prefixEnd[i + 1] = Math.max(prefixEnd[i], end);
  }
  return { runStart, prefixEnd };
}
function pairSafeAnchorIndex(messages, index, ix) {
  const n = messages.length;
  let safe = index;
  if (safe > 0 && safe < n) {
    const start = ix.runStart[safe];
    if (start >= 0 && messages[safe - 1].role === "assistant") {
      safe = start;
    }
  }
  if (safe < 0 || safe > n) return safe;
  for (let guard = 0; guard < n; guard++) {
    const next = Math.max(safe, ix.prefixEnd[safe]);
    if (next === safe) break;
    safe = next;
  }
  return safe;
}
function rebuildMessages(messages, coveredBases, firstUserIndex, anchors) {
  const ix = anchors.length > 0 ? buildAnchorPairingIndex(messages) : null;
  const safeAnchors = anchors.map((anchor) => ({
    ...anchor,
    insertAt: ix ? pairSafeAnchorIndex(messages, anchor.insertAt, ix) : anchor.insertAt
  })).sort((left, right) => left.insertAt - right.insertAt);
  const result = [];
  const pending = [...safeAnchors];
  const anchoredSummaryIds = new Set(
    anchors.map((anchor) => summaryMessageId(anchor.blockId))
  );
  for (let index = 0; index < messages.length; index++) {
    while (pending.length > 0 && pending[0].insertAt === index) {
      result.push(renderSummary(pending.shift()));
    }
    if (index === firstUserIndex && firstUserIndex >= 0) {
      result.push(messages[index]);
      continue;
    }
    if (isCovered(messages[index].id, coveredBases)) continue;
    if (isRenderedSummaryMessage(messages[index]) && anchoredSummaryIds.has(messages[index].id))
      continue;
    result.push(messages[index]);
  }
  while (pending.length > 0) {
    result.push(renderSummary(pending.shift()));
  }
  return result;
}
function renderSummary(anchor) {
  const body = anchor.summary.trim();
  const topicLine = anchor.topic ? `${SUMMARY_HEADER} \u2014 ${anchor.topic}` : SUMMARY_HEADER;
  const text = body.length === 0 ? topicLine : `${topicLine}
${body}`;
  return {
    id: summaryMessageId(anchor.blockId),
    role: "system",
    contentType: "text",
    text
  };
}
function stripOrphanedToolResults(messages) {
  const knownCallIds = /* @__PURE__ */ new Set();
  for (const m of messages) {
    if (m.contentType === "tool-call" && m.toolCallId) {
      knownCallIds.add(m.toolCallId);
    }
  }
  return messages.filter(
    (m) => m.contentType !== "tool-result" || !m.toolCallId || knownCallIds.has(m.toolCallId)
  );
}
function stripOrphanedToolCalls(messages) {
  const knownResultIds = /* @__PURE__ */ new Set();
  for (const m of messages) {
    if (m.contentType === "tool-result" && m.toolCallId) {
      knownResultIds.add(m.toolCallId);
    }
  }
  return messages.filter(
    (m) => m.contentType !== "tool-call" || !m.toolCallId || m.toolName === "compress" || knownResultIds.has(m.toolCallId)
  );
}
function stripOrphanedReasoning(messages) {
  const drop = /* @__PURE__ */ new Set();
  for (let i = 0; i < messages.length; i++) {
    if (drop.has(i)) continue;
    if (messages[i].contentType !== "reasoning") continue;
    let j = i;
    while (j + 1 < messages.length && messages[j + 1].contentType === "reasoning") {
      j++;
    }
    const companion = messages[j + 1];
    const hasCompanion = companion !== void 0 && companion.role === "assistant" && (companion.contentType === "text" || companion.contentType === "tool-call");
    if (!hasCompanion) {
      for (let k = i; k <= j; k++) drop.add(k);
    }
  }
  if (drop.size === 0) return messages;
  return messages.filter((_, i) => !drop.has(i));
}

// src/kernel/sync.ts
function syncBlocks(messages, state) {
  const presentIds = new Set(messages.map((message) => message.id));
  const presentBases = /* @__PURE__ */ new Set();
  for (const message of messages) {
    if (typeof message.id === "string") presentBases.add(baseIdOf(message.id));
  }
  const deactivated = [];
  const result = {
    blocks: state.blocks.map((block) => ({
      ...block,
      directMessageIds: [...block.directMessageIds],
      effectiveMessageIds: [...block.effectiveMessageIds],
      directBlockIds: [...block.directBlockIds]
    })),
    messageRefs: {
      byRaw: { ...state.messageRefs.byRaw },
      byRef: { ...state.messageRefs.byRef }
    },
    nudge: { ...state.nudge, anchors: { ...state.nudge.anchors } },
    stats: { ...state.stats },
    terminalStreak: state.terminalStreak,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId
  };
  const consumedBlockIds = /* @__PURE__ */ new Set();
  for (const block of result.blocks) {
    for (const consumedId of block.directBlockIds) {
      consumedBlockIds.add(consumedId);
    }
  }
  for (const block of result.blocks) {
    if (consumedBlockIds.has(block.blockId)) {
      block.active = false;
      continue;
    }
    if (block.expanded) {
      block.active = false;
      continue;
    }
    block.active = true;
    const stillPresent = block.effectiveMessageIds.some((id) => presentBases.has(baseIdOf(id))) || presentIds.has(summaryMessageId(block.blockId));
    if (!stillPresent) {
      block.active = false;
      deactivated.push(block.blockId);
    }
  }
  return { state: result, deactivated };
}

// src/kernel/tokenize.ts
function defaultCountTokens(text) {
  if (!text) return 0;
  const cjk = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
  const cjkCount = cjk?.length ?? 0;
  return cjkCount + Math.ceil((text.length - cjkCount) / 4);
}
function thinkingTokenValue(thinking) {
  return typeof thinking === "number" && Number.isFinite(thinking) && thinking > 0 ? thinking : 0;
}
function countMessageTokens(message, countTokens = defaultCountTokens) {
  return countTokens(message.text ?? "") + thinkingTokenValue(message.thinkingTokens);
}

// src/kernel/config.ts
function defaultConfig(modelContextLimit, overrides = {}) {
  const base = {
    tiers: { enabled: true, tier2Trigger: 1e3, tier3Trigger: 2e3 },
    nudge: {
      maxContextLimitPct: 0.75,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      changeFloorPct: 0.1,
      emergencyThresholdPct: 0.95
    },
    promotionThreshold: 5,
    truncate: { threshold: 0.95, terminalEscapeAfter: 3 },
    compress: {
      // Counted in TOKENS, like every other threshold on the nudge path. The
      // line used to compare raw `msg.text.length` (characters) while the rest
      // of the path counted tokens, so at equal token size the gate was ~4x
      // stricter on CJK than on latin and threw whole batches away — the tail
      // became unreclaimable (acp-kernel#511, fixed here since the kernel is
      // our own source). 1250 tokens is the token-caliber equivalent of the
      // old 5000-char floor for latin text (chars/4), so latin behavior is
      // unchanged.
      minCompressRange: 1250,
      maxSummaryLength: 2e4,
      minSummaryLength: 50
    },
    protectedTools: [],
    protectedLatestTools: [],
    preserveRecentMessages: 5,
    preserveRecentTokens: 5e3,
    modelContextLimit
  };
  return {
    ...base,
    ...overrides,
    tiers: { ...base.tiers, ...overrides.tiers },
    nudge: { ...base.nudge, ...overrides.nudge },
    truncate: { ...base.truncate, ...overrides.truncate },
    compress: { ...base.compress, ...overrides.compress }
  };
}
function validateConfig(config) {
  const errors = [];
  if (!Number.isFinite(config.modelContextLimit) || config.modelContextLimit <= 0) {
    errors.push("modelContextLimit must be a positive number");
  }
  if (config.nudge.maxContextLimitPct > config.nudge.emergencyThresholdPct) {
    errors.push(
      "nudge.maxContextLimitPct must not exceed nudge.emergencyThresholdPct"
    );
  }
  if (!Number.isFinite(config.nudge.changeFloorPct) || config.nudge.changeFloorPct <= 0 || config.nudge.changeFloorPct > 1) {
    errors.push("nudge.changeFloorPct must be a fraction in (0, 1]");
  }
  if (config.promotionThreshold < 1) {
    errors.push("promotionThreshold must be >= 1");
  }
  if (config.truncate.threshold <= 0 || config.truncate.threshold > 1) {
    errors.push("truncate.threshold must be in (0, 1]");
  }
  if (config.truncate.terminalEscapeAfter !== void 0 && (!Number.isInteger(config.truncate.terminalEscapeAfter) || config.truncate.terminalEscapeAfter < 0)) {
    errors.push("truncate.terminalEscapeAfter must be an integer >= 0");
  }
  for (const tier of [config.tiers.tier2Trigger, config.tiers.tier3Trigger]) {
    if (tier < 1) errors.push("tier triggers must be >= 1");
  }
  if (config.tiers.tier3Trigger <= config.tiers.tier2Trigger) {
    errors.push("tiers.tier3Trigger must be greater than tiers.tier2Trigger");
  }
  if (config.neverPreserveRecentTools !== void 0 && (!Array.isArray(config.neverPreserveRecentTools) || config.neverPreserveRecentTools.some((t) => typeof t !== "string"))) {
    errors.push("neverPreserveRecentTools must be a string array");
  }
  if (config.preserveRecentTools !== void 0 && (!Array.isArray(config.preserveRecentTools) || config.preserveRecentTools.some((t) => typeof t !== "string"))) {
    errors.push("preserveRecentTools must be a string array");
  }
  return errors;
}

// src/kernel/boundaries.ts
var MESSAGE_REF_PATTERN = /^m0*(\d{1,7})$/;
var BLOCK_REF_PATTERN = /^b(\d{1,9})$/;
function parseBoundary(ref) {
  const normalized = ref.trim().toLowerCase();
  const messageMatch = MESSAGE_REF_PATTERN.exec(normalized);
  if (messageMatch) {
    const numericId = Number(messageMatch[1]);
    if (numericId >= 1 && numericId <= 9999999) {
      return { kind: "message", numericId, raw: normalized };
    }
  }
  const blockMatch = BLOCK_REF_PATTERN.exec(normalized);
  if (blockMatch) {
    const numericId = Number(blockMatch[1]);
    if (numericId >= 1) return { kind: "block", numericId, raw: normalized };
  }
  return null;
}
var BoundaryNotFoundError = class extends Error {
  code = "BOUNDARY_NOT_FOUND";
  kind;
  endpoint;
  constructor(kind, endpoint, message) {
    super(message);
    this.name = "BoundaryNotFoundError";
    this.code = "BOUNDARY_NOT_FOUND";
    this.kind = kind;
    this.endpoint = endpoint;
  }
};
function resolveBoundaries(input) {
  const start = parseBoundary(input.startRef);
  const end = parseBoundary(input.endRef);
  if (!start || !end) {
    throw new Error(
      `Invalid boundary ref(s): startSeq="${input.startRef}", endSeq="${input.endRef}". Use mNNNNN or bN.`
    );
  }
  const indexByMessageId = /* @__PURE__ */ new Map();
  input.messages.forEach(
    (message, index) => indexByMessageId.set(message.id, index)
  );
  let snappedBoundaries = [];
  const startAnchor = resolveAnchorIndex(
    start,
    input.state,
    indexByMessageId,
    "start"
  );
  if (startAnchor.snapped) snappedBoundaries.push(startAnchor.snapped);
  const endAnchor = resolveAnchorIndex(
    end,
    input.state,
    indexByMessageId,
    "end"
  );
  if (endAnchor.snapped) snappedBoundaries.push(endAnchor.snapped);
  let startIndex = startAnchor.index;
  let endIndex = endAnchor.index;
  let reversedNote;
  if (startIndex > endIndex) {
    [startIndex, endIndex] = [endIndex, startIndex];
    reversedNote = `note: refs were given reversed (${start.raw}\u2192${end.raw}), normalized to ${end.raw}..${start.raw}`;
  }
  const messageIds = [];
  for (let index = startIndex; index <= endIndex; index++) {
    const message = input.messages[index];
    if (message && !isRenderedSummaryMessage(message)) messageIds.push(message.id);
  }
  const boundaryKind = start.kind === "block" || end.kind === "block" ? "block" : "message";
  const nestedBlockIds = [];
  const nestedSeen = /* @__PURE__ */ new Set();
  for (const block of activeBlocks(input.state)) {
    if (blockVisibleInRange(block, indexByMessageId, startIndex, endIndex)) {
      if (!nestedSeen.has(block.blockId)) {
        nestedSeen.add(block.blockId);
        nestedBlockIds.push(block.blockId);
      }
    }
  }
  const protectedGaps = [];
  return {
    startIndex,
    endIndex,
    messageIds,
    nestedBlockIds,
    boundaryKind,
    protectedGaps,
    snappedBoundaries,
    reversedNote
  };
}
function resolveAnchorIndex(boundary, state, indexByMessageId, endpoint) {
  const label = endpoint === "start" ? "startSeq" : "endSeq";
  if (boundary.kind === "message") {
    const rawId = state.messageRefs.byRef[boundary.raw] ?? state.messageRefs.byRef[formatPaddedRef(boundary.numericId)];
    if (!rawId) {
      throw new BoundaryNotFoundError(
        "unknown",
        endpoint,
        `${label}="${boundary.raw}" does not exist in this session (typo or wrong session) \u2014 run acp_status for current refs.`
      );
    }
    const index = indexByMessageId.get(rawId);
    if (index !== void 0) {
      return { index, snapped: null };
    }
    const owner2 = activeOwnerAnchor(state, [rawId], indexByMessageId);
    if (owner2 !== null) {
      return {
        index: owner2,
        snapped: `${label}="${boundary.raw}" refers to a message already compressed into an active block \u2014 anchored to the active block covering it instead.`
      };
    }
    const paddedRef = formatPaddedRef(boundary.numericId);
    if (state.hiddenOrphanRefs?.includes(paddedRef)) {
      const neighbor = snapToNeighborVisible(
        state,
        indexByMessageId,
        boundary.numericId,
        endpoint
      );
      if (neighbor !== null) {
        const dir = endpoint === "start" ? "the next visible message after it" : "the previous visible message before it";
        return {
          index: neighbor,
          snapped: `${label}="${boundary.raw}" is a hidden orphan compress call (no matching block) \u2014 snapped to ${dir} instead.`
        };
      }
      throw new BoundaryNotFoundError(
        "consumed",
        endpoint,
        `${label}="${boundary.raw}" is a hidden orphan compress call with no adjacent visible message to anchor to \u2014 run acp_status for current refs.`
      );
    }
    throw new BoundaryNotFoundError(
      "consumed",
      endpoint,
      `${label}="${boundary.raw}" not found in visible context (likely consumed by an existing block).`
    );
  }
  const block = blockById(state, `b${boundary.numericId}`);
  if (!block) {
    throw new BoundaryNotFoundError(
      "unknown",
      endpoint,
      `${label}="b${boundary.numericId}" does not exist in this session (typo or wrong session) \u2014 run acp_status for current refs.`
    );
  }
  if (block.active) {
    const anchor = visibleBlockAnchor(block, indexByMessageId);
    if (anchor !== null) {
      return { index: anchor, snapped: null };
    }
  }
  const owner = activeOwnerAnchor(
    state,
    block.effectiveMessageIds,
    indexByMessageId
  );
  if (owner !== null) {
    return {
      index: owner,
      snapped: `${label}="b${boundary.numericId}" was consumed by a higher-tier block \u2014 anchored to the active block covering its content instead.`
    };
  }
  if (!block.active) {
    throw new BoundaryNotFoundError(
      "consumed",
      endpoint,
      `${label}="b${boundary.numericId}" not found in visible context (block distilled/consumed by a higher-tier block).`
    );
  }
  throw new BoundaryNotFoundError(
    "consumed",
    endpoint,
    `${label}="b${boundary.numericId}" is an active block but none of its content (raw messages or rendered summary) is visible in the current context \u2014 run acp_status to verify.`
  );
}
function activeOwnerAnchor(state, ownedIds, indexByMessageId) {
  if (ownedIds.length === 0) return null;
  const owned = new Set(ownedIds);
  let best = null;
  for (const block of state.blocks) {
    if (!block.active) continue;
    const inherited = inheritedContentIds(state, block);
    let ownsInherited = false;
    for (const id of owned) {
      if (inherited.has(id)) {
        ownsInherited = true;
        break;
      }
    }
    if (!ownsInherited) continue;
    const anchor = visibleBlockAnchor(block, indexByMessageId);
    if (anchor === null) continue;
    if (best === null || anchor < best) {
      best = anchor;
    }
  }
  return best;
}
function inheritedContentIds(state, block) {
  const ids = /* @__PURE__ */ new Set();
  for (const childId of block.directBlockIds) {
    const child = blockById(state, childId);
    if (!child) continue;
    for (const id of child.effectiveMessageIds) ids.add(id);
  }
  return ids;
}
function snapToNeighborVisible(state, indexByMessageId, refNumber, endpoint) {
  let bestIndex = null;
  let bestRef = null;
  for (const [rawId, index] of indexByMessageId) {
    const refText = state.messageRefs.byRaw[rawId];
    if (!refText || refText === BLOCKED_REF) continue;
    const ref = refToIndex(refText);
    if (ref === null) continue;
    if (endpoint === "start") {
      if (ref > refNumber && (bestRef === null || ref < bestRef)) {
        bestRef = ref;
        bestIndex = index;
      }
    } else if (ref < refNumber && (bestRef === null || ref > bestRef)) {
      bestRef = ref;
      bestIndex = index;
    }
  }
  return bestIndex;
}
function formatPaddedRef(index) {
  return `m${String(index).padStart(5, "0")}`;
}
function visibleBlockAnchor(block, indexByMessageId) {
  const summaryIndex = indexByMessageId.get(summaryMessageId(block.blockId));
  if (summaryIndex !== void 0) return summaryIndex;
  return earliestIndexOfIds(block.effectiveMessageIds, indexByMessageId);
}
function blockVisibleInRange(block, indexByMessageId, startIndex, endIndex) {
  const summaryIndex = indexByMessageId.get(summaryMessageId(block.blockId));
  if (summaryIndex !== void 0 && summaryIndex >= startIndex && summaryIndex <= endIndex) {
    return true;
  }
  const rawIndex = earliestIndexOfIds(
    block.effectiveMessageIds,
    indexByMessageId
  );
  return rawIndex !== null && rawIndex >= startIndex && rawIndex <= endIndex;
}
function earliestIndexOfIds(ids, indexByMessageId) {
  let earliest = null;
  for (const id of ids) {
    const index = indexByMessageId.get(id);
    if (index !== void 0 && (earliest === null || index < earliest)) {
      earliest = index;
    }
  }
  return earliest;
}

// src/kernel/decompress.ts
function activeAncestorIds(state, blockId) {
  const out = [];
  const visited = /* @__PURE__ */ new Set([blockId]);
  let frontier = [blockId];
  while (frontier.length > 0) {
    const next = [];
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

// src/kernel/truncate.ts
function isHighSurrogate(c) {
  return c >= 55296 && c <= 56319;
}
function isLowSurrogate(c) {
  return c >= 56320 && c <= 57343;
}
function clampPrefix(text, maxUnits) {
  const cut = Math.min(maxUnits, text.length);
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1)))
    return text.slice(0, cut - 1);
  return text.slice(0, cut);
}
function clampWindow(text, start, end) {
  let s = Math.max(0, Math.min(start, text.length));
  let e = Math.min(text.length, Math.max(s, end));
  if (s > 0 && isLowSurrogate(text.charCodeAt(s))) s += 1;
  if (e > s && isHighSurrogate(text.charCodeAt(e - 1))) e -= 1;
  return text.slice(s, Math.max(s, e));
}

// src/kernel/truncate-tools.ts
var TRUNCATION_MARKER = "[truncated for context space]";
var DEFAULTS = {
  minOutputTokens: 1e3,
  keepPrefixChars: 2e3,
  keepSuffixChars: 2e3,
  protectRecentMessages: 3
};
function truncateLargeToolOutputs(messages, tokenCount, config, countTokens, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const limit = config.modelContextLimit;
  if (limit <= 0 || tokenCount < config.truncate.threshold * limit) {
    return { messages, truncatedCount: 0, savedTokens: 0, candidatesFound: 0 };
  }
  const protectedIndex = messages.length - opts.protectRecentMessages;
  const findCandidates = (predicate) => {
    const found = [];
    for (let i = 0; i < protectedIndex; i++) {
      const message = messages[i];
      if (!predicate(message)) continue;
      const text = message.text ?? "";
      if (text.length === 0 || text.includes(TRUNCATION_MARKER)) continue;
      if (countTokens(text) < opts.minOutputTokens) continue;
      found.push(message);
    }
    return found.sort(
      (a, b) => countTokens(b.text ?? "") - countTokens(a.text ?? "")
    );
  };
  const toolResults = findCandidates((m) => m.contentType === "tool-result");
  const textMessages = options.includeTextMessages ? findCandidates(
    (m) => m.contentType === "text" && (m.role === "user" || m.role === "assistant") && !isRenderedSummaryMessage(m) && !m.text?.startsWith(SUMMARY_HEADER)
  ) : [];
  const candidatesFound = toolResults.length + textMessages.length;
  let truncatedCount = 0;
  let savedTokens = 0;
  let remaining = tokenCount;
  const targetTokens = config.truncate.threshold * limit * 0.9;
  const replacements = /* @__PURE__ */ new Map();
  const applyTo = (candidates) => {
    for (const candidate of candidates) {
      if (remaining <= targetTokens) break;
      const original = candidate.text ?? "";
      const tokens = countTokens(original);
      if (original.length <= opts.keepPrefixChars + opts.keepSuffixChars) {
        continue;
      }
      const prefix = clampPrefix(original, opts.keepPrefixChars);
      const suffix = clampWindow(
        original,
        original.length - opts.keepSuffixChars,
        original.length
      );
      const replacement = `${prefix}

...${TRUNCATION_MARKER} \u2014 original ~${tokens} tokens]...

${suffix}`;
      replacements.set(candidate.id, replacement);
      truncatedCount++;
      remaining -= tokens - countTokens(replacement);
      savedTokens += tokens - countTokens(replacement);
    }
  };
  applyTo(toolResults);
  applyTo(textMessages);
  if (replacements.size === 0) {
    return { messages, truncatedCount: 0, savedTokens: 0, candidatesFound };
  }
  return {
    messages: messages.map(
      (m) => replacements.has(m.id) ? { ...m, text: replacements.get(m.id) } : m
    ),
    truncatedCount,
    savedTokens,
    candidatesFound
  };
}

// src/kernel/hide-consumed.ts
var KEEP_LAST_ORPHANED = 2;
function rangeKey(startRef, endRef) {
  return `${startRef}::${endRef}`;
}
function parseCallText(text) {
  const raw = text ?? "";
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed;
  let content = null;
  let contentWasString = false;
  if (Array.isArray(obj.content)) {
    content = obj.content;
  } else if (typeof obj.content === "string") {
    contentWasString = true;
    try {
      const inner = JSON.parse(obj.content);
      if (Array.isArray(inner)) content = inner;
    } catch {
      content = null;
    }
  }
  if (!content || content.length === 0) return null;
  return { prefix: raw.slice(0, start), obj, content, contentWasString };
}
function rewriteCompressText(text, liveKeys) {
  const parsed = parseCallText(text);
  if (!parsed) return null;
  const { prefix, obj, content, contentWasString } = parsed;
  const kept = content.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const e = entry;
    const s = typeof e.startId === "string" ? e.startId : typeof e.messageId === "string" ? e.messageId : "";
    const end = typeof e.endId === "string" ? e.endId : typeof e.messageId === "string" ? e.messageId : "";
    return liveKeys.has(rangeKey(s, end));
  });
  if (kept.length === 0) return null;
  return prefix + serializeCompacted(obj, kept, contentWasString).text;
}
var SUMMARY_STUB_CHARS = 200;
function compactEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const e = entry;
  if (typeof e.summary !== "string" || e.summary.length <= SUMMARY_STUB_CHARS)
    return entry;
  return {
    ...e,
    summary: `${clampPrefix(e.summary, SUMMARY_STUB_CHARS - 1)}\u2026`
  };
}
function serializeCompacted(obj, content, contentWasString) {
  let changed = false;
  const compacted = content.map((entry) => {
    const out = compactEntry(entry);
    if (out !== entry) changed = true;
    return out;
  });
  const outContent = contentWasString ? JSON.stringify(compacted) : compacted;
  return { text: JSON.stringify({ ...obj, content: outContent }), changed };
}
function compactCompressText(text) {
  const parsed = parseCallText(text);
  if (!parsed) return null;
  const { prefix, obj, content, contentWasString } = parsed;
  const { text: out, changed } = serializeCompacted(
    obj,
    content,
    contentWasString
  );
  return changed ? prefix + out : null;
}
function hideConsumedCompressCalls(state, messages) {
  const allBlockCallIds = /* @__PURE__ */ new Set();
  const activeCallIds = /* @__PURE__ */ new Set();
  const liveRangeKeysByCallId = /* @__PURE__ */ new Map();
  const legacyLiveByCallId = /* @__PURE__ */ new Set();
  for (const block of state.blocks) {
    if (!block.compressCallId) continue;
    allBlockCallIds.add(block.compressCallId);
    if (!block.active) continue;
    activeCallIds.add(block.compressCallId);
    if (block.startRef === void 0 || block.endRef === void 0) {
      legacyLiveByCallId.add(block.compressCallId);
      continue;
    }
    let keys = liveRangeKeysByCallId.get(block.compressCallId);
    if (!keys) {
      keys = /* @__PURE__ */ new Set();
      liveRangeKeysByCallId.set(block.compressCallId, keys);
    }
    keys.add(rangeKey(block.startRef, block.endRef));
  }
  const lastOrphanedCallIds = [];
  for (let i = messages.length - 1; i >= 0 && lastOrphanedCallIds.length < KEEP_LAST_ORPHANED; i--) {
    const message = messages[i];
    if (message.toolName !== "compress" || message.contentType !== "tool-call")
      continue;
    const callId = message.toolCallId;
    if (callId && !allBlockCallIds.has(callId)) {
      lastOrphanedCallIds.push(callId);
    }
  }
  const keepCallIds = /* @__PURE__ */ new Set([...activeCallIds, ...lastOrphanedCallIds]);
  const hiddenCallIds = /* @__PURE__ */ new Set();
  for (const message of messages) {
    if (message.toolName === "compress" && message.contentType === "tool-call" && (!message.toolCallId || !keepCallIds.has(message.toolCallId))) {
      if (message.toolCallId) hiddenCallIds.add(message.toolCallId);
    }
  }
  let hidden = 0;
  const hiddenOrphanRefs = [];
  const rememberHiddenRef = (message) => {
    if (message.toolCallId && allBlockCallIds.has(message.toolCallId)) {
      return;
    }
    const ref = state.messageRefs.byRaw[message.id];
    if (ref && ref !== BLOCKED_REF && !hiddenOrphanRefs.includes(ref)) {
      hiddenOrphanRefs.push(ref);
    }
  };
  const result = [];
  for (const message of messages) {
    if (message.toolName === "compress" && message.contentType === "tool-call" && (!message.toolCallId || !keepCallIds.has(message.toolCallId))) {
      hidden++;
      rememberHiddenRef(message);
      continue;
    }
    if (message.contentType === "tool-result" && message.toolCallId && hiddenCallIds.has(message.toolCallId)) {
      hidden++;
      rememberHiddenRef(message);
      continue;
    }
    if (message.toolName === "compress" && message.contentType === "tool-call" && message.toolCallId && keepCallIds.has(message.toolCallId)) {
      const liveKeys = liveRangeKeysByCallId.get(message.toolCallId);
      if (liveKeys && liveKeys.size > 0 && !legacyLiveByCallId.has(message.toolCallId)) {
        const rewritten = rewriteCompressText(message.text, liveKeys);
        if (rewritten !== null) {
          result.push({ ...message, text: rewritten });
          continue;
        }
      }
      const compacted = compactCompressText(message.text);
      if (compacted !== null) {
        result.push({ ...message, text: compacted });
        continue;
      }
    }
    result.push(message);
  }
  return { messages: result, hidden, hiddenOrphanRefs };
}

// src/kernel/block-map.ts
function refNum(ref) {
  const m = ref.match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
}
var M_REF = /^m\d+$/;
function resolveBlockSpan(block, byRaw) {
  if (block.startRef && block.endRef && M_REF.test(block.startRef) && M_REF.test(block.endRef)) {
    return { startRef: block.startRef, endRef: block.endRef };
  }
  const refs = block.effectiveMessageIds.map((id) => byRaw[id]).filter((r) => typeof r === "string" && r !== "BLOCKED");
  if (refs.length === 0) return null;
  const sorted = [...refs].sort((a, b) => refNum(a) - refNum(b));
  return { startRef: sorted[0], endRef: sorted[sorted.length - 1] };
}
function activeBlockSpans(state) {
  const spans = [];
  for (const block of state.blocks) {
    if (!block.active) continue;
    const span = resolveBlockSpan(block, state.messageRefs.byRaw);
    if (!span) continue;
    spans.push({ blockId: block.blockId, tier: block.tier, ...span });
  }
  return spans;
}

// src/kernel/protected.ts
var ALWAYS_PROTECTED_TOOLS = ["compress"];
var NEVER_PRESERVE_RECENT_TOOLS = [
  "decompress",
  "search_context",
  "recall",
  "read",
  "bash"
];
function isNeverPreserveRecent(msg, patterns, preservePatterns) {
  if (msg.contentType !== "tool-call" && msg.contentType !== "tool-result") {
    return false;
  }
  if (!msg.toolName) return false;
  const base = patterns === void 0 ? NEVER_PRESERVE_RECENT_TOOLS : patterns;
  const list = preservePatterns === void 0 || preservePatterns.length === 0 ? base : base.filter(
    (tool) => !preservePatterns.some((p) => matchToolPattern(tool, p))
  );
  for (const pattern of list) {
    if (matchToolPattern(msg.toolName, pattern)) return true;
  }
  return false;
}
function matchToolPattern(toolName, pattern) {
  const name = toolName.toLowerCase();
  const pat = pattern.toLowerCase();
  if (pat.endsWith("*")) {
    return name.startsWith(pat.slice(0, -1));
  }
  return name === pat;
}
function isMessageProtected(msg, config) {
  if (msg.contentType !== "tool-call" && msg.contentType !== "tool-result" || !msg.toolName) {
    return false;
  }
  if (ALWAYS_PROTECTED_TOOLS.includes(msg.toolName)) {
    return true;
  }
  for (const pattern of config.protectedTools) {
    if (matchToolPattern(msg.toolName, pattern)) return true;
  }
  if (config.isToolProtected?.(msg.toolName, msg.text)) return true;
  return false;
}
function collectProtectedToolCallIds(messages, config) {
  const ids = /* @__PURE__ */ new Set();
  for (const m of messages) {
    if (m.contentType === "tool-call" && m.toolCallId && isMessageProtected(m, config)) {
      ids.add(m.toolCallId);
    }
  }
  return ids;
}
function isMessageProtectedWithPairing(msg, config, protectedCallIds) {
  if (isMessageProtected(msg, config)) return true;
  if (msg.contentType === "tool-result" && msg.toolCallId && protectedCallIds.has(msg.toolCallId)) {
    return true;
  }
  return false;
}
function collectLatestProtected(messages, config) {
  const callIds = /* @__PURE__ */ new Set();
  const msgIds = /* @__PURE__ */ new Set();
  const patterns = config.protectedLatestTools ?? [];
  if (patterns.length === 0) return { callIds, msgIds };
  for (const pattern of patterns) {
    let last;
    for (const m of messages) {
      if (m.contentType === "tool-call" && m.toolName && matchToolPattern(m.toolName, pattern)) {
        last = m;
      }
    }
    if (!last) continue;
    if (last.toolCallId) callIds.add(last.toolCallId);
    else msgIds.add(last.id);
  }
  return { callIds, msgIds };
}
function isMessageLatestProtected(msg, latest) {
  if (msg.contentType === "tool-call" && latest.msgIds.has(msg.id)) return true;
  if ((msg.contentType === "tool-call" || msg.contentType === "tool-result") && msg.toolCallId && latest.callIds.has(msg.toolCallId)) {
    return true;
  }
  return false;
}
function hasMediaPayload(msg) {
  const m = msg;
  if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0)
    return true;
  if (m.rawOpenaiContent != null) return true;
  if (Array.isArray(m.rawOpenaiContentParts) && m.rawOpenaiContentParts.length > 0)
    return true;
  const ab = m.rawAnthropicBlock;
  if (isObjWith(ab, "type", "image")) return true;
  if (isObjWith(ab, "type", "tool_result")) {
    const content = ab.content;
    if (Array.isArray(content))
      return content.some((p) => !isObjWith(p, "type", "text"));
  }
  const item = m.rawResponsesItem;
  if (isObjWith(item, "type", "input_image")) return true;
  if (item && typeof item === "object") {
    const content = item.content;
    if (Array.isArray(content)) {
      return content.some((p) => isObjWith(p, "type", "input_image"));
    }
  }
  return false;
}
function isObjWith(v, key, value) {
  return typeof v === "object" && v !== null && v[key] === value;
}

// src/kernel/message-kind.ts
function isToolMessage(message) {
  return message.contentType === "tool-call" || message.contentType === "tool-result";
}

// src/kernel/tool-pairs.ts
function adjustBoundariesForToolPairs(startIndex, endIndex, messages, maxScan = 20) {
  const callIdsInRange = /* @__PURE__ */ new Set();
  for (let i = startIndex; i <= endIndex; i++) {
    const msg = messages[i];
    if (!msg || !msg.toolCallId) continue;
    if (msg.toolName === "compress") continue;
    callIdsInRange.add(msg.toolCallId);
  }
  if (callIdsInRange.size === 0) {
    return { startIndex, endIndex };
  }
  let newEndIndex = endIndex;
  for (let i = endIndex + 1; i < messages.length && i <= endIndex + maxScan; i++) {
    const msg = messages[i];
    if (!msg) break;
    if (msg.toolCallId && callIdsInRange.has(msg.toolCallId)) {
      newEndIndex = i;
    } else if (newEndIndex > endIndex) {
      break;
    }
  }
  let newStartIndex = startIndex;
  for (let i = startIndex - 1; i >= 0 && i >= startIndex - maxScan; i--) {
    const msg = messages[i];
    if (!msg) break;
    if (msg.toolCallId && callIdsInRange.has(msg.toolCallId)) {
      newStartIndex = i;
    } else if (newStartIndex < startIndex) {
      break;
    }
  }
  return { startIndex: newStartIndex, endIndex: newEndIndex };
}

// src/kernel/reasoning-pairs.ts
function adjustBoundariesForReasoningPairs(startIndex, endIndex, messages) {
  if (startIndex > endIndex) {
    return { startIndex, endIndex };
  }
  let newStartIndex = startIndex;
  let newEndIndex = endIndex;
  for (let i = startIndex; i <= endIndex && i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.contentType === "reasoning") {
      let j = i;
      while (j + 1 < messages.length && messages[j + 1].contentType === "reasoning") {
        j++;
      }
      const companion = messages[j + 1];
      if (companion !== void 0 && companion.role === "assistant" && (companion.contentType === "text" || companion.contentType === "tool-call")) {
        let e = j + 1;
        while (e + 1 < messages.length && messages[e + 1].role === "assistant" && (messages[e + 1].contentType === "text" || messages[e + 1].contentType === "tool-call")) {
          e++;
        }
        if (e > newEndIndex) newEndIndex = e;
      }
    }
    if (msg.role === "assistant" && (msg.contentType === "text" || msg.contentType === "tool-call")) {
      let k = i - 1;
      while (k >= 0 && messages[k].contentType === "reasoning") {
        k--;
      }
      const runStart = k + 1;
      if (runStart < i && runStart >= 0 && messages[runStart].contentType === "reasoning" && runStart < newStartIndex) {
        newStartIndex = runStart;
      }
    }
  }
  return { startIndex: newStartIndex, endIndex: newEndIndex };
}

// src/kernel/turn-integrity.ts
function isAssistantAct(msg) {
  return msg.role === "assistant" && (msg.contentType === "text" || msg.contentType === "tool-call");
}
function computeTurnGroups(messages) {
  const resultIdByCallId = /* @__PURE__ */ new Map();
  for (const msg of messages) {
    if (msg.contentType === "tool-result" && typeof msg.toolCallId === "string" && msg.id) {
      if (!resultIdByCallId.has(msg.toolCallId))
        resultIdByCallId.set(msg.toolCallId, msg.id);
    }
  }
  const grouped = /* @__PURE__ */ new Set();
  const groups = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg.id || grouped.has(msg.id)) continue;
    if (!(msg.contentType === "reasoning" || isAssistantAct(msg))) continue;
    let reasoningStart = i;
    if (msg.contentType === "reasoning") {
      while (reasoningStart > 0 && messages[reasoningStart - 1].contentType === "reasoning") {
        reasoningStart--;
      }
    } else {
      let s = i;
      while (s > 0 && isAssistantAct(messages[s - 1])) s--;
      reasoningStart = s;
      while (reasoningStart > 0 && messages[reasoningStart - 1].contentType === "reasoning") {
        reasoningStart--;
      }
    }
    const burstStart = (() => {
      let s = reasoningStart;
      while (s < messages.length && messages[s].contentType === "reasoning")
        s++;
      return s;
    })();
    if (burstStart >= messages.length || !isAssistantAct(messages[burstStart])) {
      continue;
    }
    let burstEnd = burstStart;
    while (burstEnd + 1 < messages.length && isAssistantAct(messages[burstEnd + 1])) {
      burstEnd++;
    }
    const members = /* @__PURE__ */ new Set();
    for (let k = reasoningStart; k <= burstEnd; k++) {
      const m = messages[k];
      if (!m.id) continue;
      members.add(m.id);
      if (m.role === "assistant" && m.contentType === "tool-call" && typeof m.toolCallId === "string") {
        const rid = resultIdByCallId.get(m.toolCallId);
        if (rid) members.add(rid);
      }
    }
    for (const id of members) grouped.add(id);
    groups.push([...members]);
  }
  return groups;
}
function computeIntegrityWithdrawals(messages, foldedIds) {
  const remaining = new Set(foldedIds);
  const withdrawn = /* @__PURE__ */ new Set();
  const handledTurns = /* @__PURE__ */ new Set();
  const handledPairs = /* @__PURE__ */ new Set();
  const reasoningIds = /* @__PURE__ */ new Set();
  const callIds = /* @__PURE__ */ new Set();
  const callIdByMessageId = /* @__PURE__ */ new Map();
  const resultIdByCallId = /* @__PURE__ */ new Map();
  for (const m of messages) {
    if (!m.id) continue;
    if (m.contentType === "reasoning") reasoningIds.add(m.id);
    if (m.role === "assistant" && m.contentType === "tool-call") {
      callIds.add(m.id);
      if (typeof m.toolCallId === "string") {
        callIdByMessageId.set(m.id, m.toolCallId);
      }
    }
    if (m.contentType === "tool-result" && typeof m.toolCallId === "string") {
      if (!resultIdByCallId.has(m.toolCallId)) {
        resultIdByCallId.set(m.toolCallId, m.id);
      }
    }
  }
  const groups = computeTurnGroups(messages);
  let changed = true;
  while (changed) {
    changed = false;
    for (let g = 0; g < groups.length; g++) {
      if (handledTurns.has(g)) continue;
      const group = groups[g];
      const foldHasReasoning = group.some(
        (id) => remaining.has(id) && reasoningIds.has(id)
      );
      if (!foldHasReasoning) continue;
      const keptHasCall = group.some(
        (id) => !remaining.has(id) && callIds.has(id)
      );
      if (!keptHasCall) continue;
      handledTurns.add(g);
      for (const id of group) {
        remaining.delete(id);
        withdrawn.add(id);
      }
      changed = true;
    }
    for (const m of messages) {
      if (!m.id || !callIds.has(m.id)) continue;
      const callId = callIdByMessageId.get(m.id);
      if (callId === void 0 || handledPairs.has(callId)) continue;
      const resultId = resultIdByCallId.get(callId);
      if (resultId === void 0) continue;
      if (remaining.has(m.id) === remaining.has(resultId)) continue;
      handledPairs.add(callId);
      remaining.delete(m.id);
      remaining.delete(resultId);
      withdrawn.add(m.id);
      withdrawn.add(resultId);
      changed = true;
    }
  }
  return {
    withdrawn,
    splitTurnCount: handledTurns.size,
    splitPairCount: handledPairs.size
  };
}

// src/kernel/segment.ts
function segmentGroups(items) {
  const groups = [];
  let cur = null;
  for (const item of items) {
    if (cur !== null && (item.isUser && cur.length >= 3 || item.gapBefore)) {
      groups.push(cur);
      cur = null;
    }
    if (cur === null) cur = [item];
    else cur.push(item);
  }
  if (cur !== null) groups.push(cur);
  return groups;
}

// src/kernel/recommend.ts
function estimateTextTokens(text) {
  return Math.ceil(text.length / 4);
}
function isSyntheticOrPruned(message, covered) {
  if (message.text?.startsWith(SUMMARY_HEADER)) return true;
  return covered.has(message.id);
}
function computeProtectedRefs(messages, state, config, countTokens = estimateTextTokens) {
  const preserveN = config.preserveRecentMessages;
  const preserveTokens = config.preserveRecentTokens;
  const covered = coveredMessageIds(state);
  const result = /* @__PURE__ */ new Set();
  const visible = [];
  for (const msg of messages) {
    if (isSyntheticOrPruned(msg, covered)) continue;
    if (isNeverPreserveRecent(
      msg,
      config.neverPreserveRecentTools,
      config.preserveRecentTools
    ))
      continue;
    const ref = state.messageRefs.byRaw[msg.id];
    if (!ref || ref === "BLOCKED") continue;
    visible.push({ ref, tokens: countMessageTokens(msg, countTokens) });
  }
  if (preserveN > 0) {
    for (const m of visible.slice(-preserveN)) {
      result.add(m.ref);
    }
  }
  if (preserveTokens > 0) {
    let tokenAccum = 0;
    for (let i = visible.length - 1; i >= 0 && tokenAccum < preserveTokens; i--) {
      result.add(visible[i].ref);
      tokenAccum += visible[i].tokens;
    }
  }
  if (preserveN > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role !== "user" || isSyntheticOrPruned(msg, covered)) continue;
      const ref = state.messageRefs.byRaw[msg.id];
      if (ref && ref !== "BLOCKED") result.add(ref);
      break;
    }
  }
  return result;
}
function buildCompressibleRanges(messages, state, config, protectedZoneRefs, countTokens = estimateTextTokens) {
  let compressibleMsgs = [];
  const protectedMsgs = [];
  const covered = coveredMessageIds(state);
  const protectedCallIds = collectProtectedToolCallIds(messages, config);
  const latest = collectLatestProtected(messages, config);
  for (const id of latest.callIds) protectedCallIds.add(id);
  let skipSinceCompressible = false;
  let skipSinceProtected = false;
  let msgIndex = -1;
  for (const msg of messages) {
    msgIndex++;
    const ref = state.messageRefs.byRaw[msg.id];
    if (!ref || ref === "BLOCKED") continue;
    if (isSyntheticOrPruned(msg, covered)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      continue;
    }
    if (hasMediaPayload(msg)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      continue;
    }
    if (isMessageProtectedWithPairing(msg, config, protectedCallIds) || isMessageLatestProtected(msg, latest)) {
      protectedMsgs.push({
        ref,
        gapBefore: skipSinceProtected,
        tokens: countMessageTokens(msg, countTokens),
        tools: msg.toolName ? [msg.toolName] : [],
        index: msgIndex
      });
      skipSinceProtected = false;
      skipSinceCompressible = true;
      continue;
    }
    if (protectedZoneRefs?.has(ref)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      continue;
    }
    compressibleMsgs.push({
      id: msg.id,
      ref,
      gapBefore: skipSinceCompressible,
      tokens: countMessageTokens(msg, countTokens),
      isTool: isToolMessage(msg),
      isUser: msg.role === "user",
      index: msgIndex
    });
    skipSinceCompressible = false;
    skipSinceProtected = true;
  }
  const unfoldedIds = computeIntegrityWithdrawals(
    messages,
    new Set(compressibleMsgs.map((info) => info.id))
  ).withdrawn;
  if (unfoldedIds.size > 0) {
    let gapPending = false;
    const kept = [];
    for (const info of compressibleMsgs) {
      if (unfoldedIds.has(info.id)) {
        gapPending = true;
        continue;
      }
      kept.push(gapPending ? { ...info, gapBefore: true } : info);
      gapPending = false;
    }
    compressibleMsgs = kept;
  }
  const compressible = [];
  for (const group of segmentGroups(compressibleMsgs)) {
    const first = group[0];
    const range = {
      startRef: first.ref,
      endRef: first.ref,
      startIndex: first.index,
      endIndex: first.index,
      count: 1,
      tokens: first.tokens,
      toolPct: first.isTool ? 100 : 0,
      textPct: first.isTool ? 0 : 100,
      userMsgs: first.isUser ? 1 : 0
    };
    for (let i = 1; i < group.length; i++) {
      const info = group[i];
      range.endRef = info.ref;
      range.endIndex = info.index;
      range.count++;
      range.tokens += info.tokens;
      if (info.isUser) range.userMsgs = (range.userMsgs ?? 0) + 1;
      if (info.isTool) {
        range.toolPct = Math.round(
          (range.toolPct * (range.count - 1) + 100) / range.count
        );
      } else {
        range.toolPct = Math.round(
          range.toolPct * (range.count - 1) / range.count
        );
      }
      range.textPct = 100 - range.toolPct;
    }
    compressible.push(range);
  }
  const protectedRanges = [];
  let pcur = null;
  for (const info of protectedMsgs) {
    if (pcur && info.gapBefore) {
      protectedRanges.push(pcur);
      pcur = null;
    }
    if (!pcur) {
      pcur = {
        startRef: info.ref,
        endRef: info.ref,
        count: 1,
        tokens: info.tokens,
        tools: [...info.tools],
        startIndex: info.index,
        endIndex: info.index
      };
    } else {
      pcur.endRef = info.ref;
      pcur.endIndex = info.index;
      pcur.count++;
      pcur.tokens += info.tokens;
      for (const t of info.tools) {
        if (!pcur.tools.includes(t)) pcur.tools.push(t);
      }
    }
  }
  if (pcur) protectedRanges.push(pcur);
  return {
    compressible: compressible.filter((g) => g.tokens > 0),
    protected: protectedRanges
  };
}
function mergeBatch(batch) {
  const first = batch[0];
  const last = batch[batch.length - 1];
  const count = batch.reduce((s, r) => s + r.count, 0);
  const tokens = batch.reduce((s, r) => s + r.tokens, 0);
  const toolPct = Math.round(
    batch.reduce((s, r) => s + r.toolPct * r.count, 0) / count
  );
  const merged = {
    startRef: first.startRef,
    endRef: last.endRef,
    count,
    tokens,
    toolPct,
    textPct: 100 - toolPct,
    userMsgs: batch.reduce((s, r) => s + (r.userMsgs ?? 0), 0)
  };
  if (first.startIndex !== void 0 && last.endIndex !== void 0) {
    merged.startIndex = Math.min(...batch.map((r) => r.startIndex ?? Infinity));
    merged.endIndex = Math.max(...batch.map((r) => r.endIndex ?? -Infinity));
  }
  if (batch.some((r) => r.dangerous === true)) {
    merged.dangerous = true;
  }
  return merged;
}
function rangeTokens(r) {
  return r.tokens;
}
function mergeRangesToThreshold(ranges, minTokens) {
  if (minTokens <= 0 || ranges.length === 0) return ranges;
  const result = [];
  let batch = [];
  let batchTokens = 0;
  const closeBatch = () => {
    if (batch.length > 0) {
      if (batchTokens >= minTokens) result.push(mergeBatch(batch));
      batch = [];
      batchTokens = 0;
    }
  };
  for (const r of ranges) {
    const prev = batch[batch.length - 1];
    if (prev && prev.endIndex !== void 0 && r.startIndex !== void 0 && r.startIndex > prev.endIndex + 1) {
      closeBatch();
    }
    batch.push(r);
    batchTokens += rangeTokens(r);
    if (batchTokens >= minTokens) closeBatch();
  }
  if (batch.length > 0 && result.length > 0) {
    const prev = result[result.length - 1];
    const contiguous = prev.endIndex === void 0 || batch[0].startIndex === void 0 || batch[0].startIndex <= prev.endIndex + 1;
    if (contiguous) {
      result[result.length - 1] = mergeBatch([prev, ...batch]);
    } else if (batchTokens >= minTokens) {
      result.push(mergeBatch(batch));
    }
  }
  return result;
}

// src/kernel/pipeline.ts
function runPipeline(nodes, initial, ctx) {
  let io = initial;
  for (const node of nodes) {
    if (node.enabled && !node.enabled(io, ctx)) continue;
    io = node.run(io, ctx);
  }
  return io;
}

// src/kernel/compress.ts
var NUDGE_EMERGENCY_HOST_MARGIN_TOKENS = 4096;
function rangeError(spec, message) {
  return `range ${spec.startRef}..${spec.endRef}: ${message}`;
}
function numericBlockId(id) {
  const parsed = /^b(\d+)$/.exec(id);
  return parsed ? Number(parsed[1]) : 0;
}
function refGateDiagnostics(state, requestedRanges, unknownCount) {
  const highest = highestUsedIndex(state.messageRefs);
  const highestRef = highest > 0 ? indexToRef(highest) : "none";
  return `[diagnostics: session highest ref=${highestRef}, unknown ranges in request=${unknownCount}/${requestedRanges}, session history=${state.stats.compressionCount} compression(s), ${state.blocks.length} block(s)]`;
}
function danglingMessageRefs(state, messages, spec) {
  const visible = new Set(messages.map((m) => m.id));
  const dangling = [];
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed || parsed.kind !== "message") continue;
    const rawId = state.messageRefs.byRef[parsed.raw] ?? state.messageRefs.byRef[indexToRef(parsed.numericId)];
    if (!rawId || visible.has(rawId)) continue;
    const covered = state.blocks.some(
      (block) => block.active && block.effectiveMessageIds.includes(rawId)
    );
    if (!covered) dangling.push(parsed.raw);
  }
  return dangling;
}
function coveringBlockIds(state, spec) {
  const found = /* @__PURE__ */ new Set();
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed) continue;
    let rawIds = [];
    if (parsed.kind === "message") {
      const rawId = state.messageRefs.byRef[parsed.raw] ?? state.messageRefs.byRef[indexToRef(parsed.numericId)];
      if (rawId) rawIds = [rawId];
    } else {
      rawIds = blockById(state, `b${parsed.numericId}`)?.effectiveMessageIds ?? [];
    }
    if (rawIds.length === 0) continue;
    for (const candidate of activeBlocks(state)) {
      if (rawIds.some((id) => candidate.effectiveMessageIds.includes(id))) {
        found.add(candidate.blockId);
      }
    }
  }
  return [...found].sort((x, y) => numericBlockId(x) - numericBlockId(y));
}
function tierActionHint(config, state) {
  if (!config.tiers.enabled) return "";
  const t2 = activeBlocks(state).filter((b) => b.tier === 2);
  if (t2.length >= config.tiers.tier3Trigger) {
    return ` Tier condensation is actionable now: compress({ content: [{ startSeq: "${t2[0].blockId}", endSeq: "${t2[t2.length - 1].blockId}", summary: "...", topic: "..." }] }) merges those tier-2 blocks into one tier-3 block.`;
  }
  const t1 = activeBlocks(state).filter((b) => b.tier === 1);
  if (t1.length >= config.tiers.tier2Trigger) {
    return ` Tier distillation is actionable now: compress({ content: [{ startSeq: "${t1[0].blockId}", endSeq: "${t1[t1.length - 1].blockId}", summary: "...", topic: "..." }] }) merges those tier-1 blocks into one tier-2 block.`;
  }
  return "";
}
function requestedRefoldSpan(state, spec) {
  const nums = [];
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed) return null;
    if (parsed.kind === "message") {
      nums.push(parsed.numericId);
      continue;
    }
    const block = blockById(state, `b${parsed.numericId}`);
    if (!block) return null;
    const span = resolveBlockSpan(block, state.messageRefs.byRaw);
    if (!span) return null;
    const lo = parseBoundary(span.startRef);
    const hi = parseBoundary(span.endRef);
    if (!lo || !hi) return null;
    nums.push(lo.numericId, hi.numericId);
  }
  return { lo: Math.min(...nums), hi: Math.max(...nums) };
}
function evaluateRefold(state, spec) {
  const span = requestedRefoldSpan(state, spec);
  if (!span) return { kind: "blocked", reasons: [] };
  const reasons = [];
  const blocks = [];
  for (const block of state.blocks) {
    if (!block.active) continue;
    const resolved = resolveBlockSpan(block, state.messageRefs.byRaw);
    if (!resolved) {
      reasons.push(`partially covered ${block.blockId}`);
      continue;
    }
    const ownLo = parseBoundary(resolved.startRef)?.numericId;
    const ownHi = parseBoundary(resolved.endRef)?.numericId;
    if (ownLo === void 0 || ownHi === void 0) continue;
    if (ownHi < span.lo || ownLo > span.hi) continue;
    if (!block.restoredInline) {
      reasons.push(`blocked by ${block.blockId} (not restored)`);
      continue;
    }
    if (ownLo < span.lo || ownHi > span.hi) {
      reasons.push(`partially covered ${block.blockId}`);
      continue;
    }
    const blockers = activeAncestorIds(state, block.blockId).filter(
      (ancestorId) => !blockById(state, ancestorId)?.restoredInline
    );
    if (blockers.length > 0) {
      for (const id of blockers)
        reasons.push(`blocked by ${id} (not restored)`);
      continue;
    }
    blocks.push(block);
  }
  const uniqueReasons = [...new Set(reasons)];
  if (uniqueReasons.length > 0)
    return { kind: "blocked", reasons: uniqueReasons };
  if (blocks.length > 0) return { kind: "refold", blocks };
  return { kind: "blocked", reasons: [] };
}
function applyRefolds(input) {
  validateSummaryLength(input.spec, input.config.compress, input.countTokens);
  const targets = new Set(input.blockIds);
  input.state.blocks = input.state.blocks.map(
    (block) => targets.has(block.blockId) ? {
      ...block,
      summary: input.spec.summary,
      topic: input.spec.topic ?? block.topic,
      runId: input.runId,
      restoredInline: false
    } : block
  );
}
function createCore(ports = {}) {
  const countTokens = ports.countTokens ?? defaultCountTokens;
  function applyCompression(input) {
    const state = cloneState(input.state);
    const runId = allocateRunId(state);
    let blocksCreated = 0;
    let tokensCompressed = 0;
    const errors = [];
    const warnings = [];
    const notes = [];
    const protectedMessageIds = input.protectedMessageIds ?? computeProtectedRefs(
      input.messages,
      input.state,
      input.config,
      countTokens
    );
    const preExistingCoverage = collectCoverage(state);
    const classifications = /* @__PURE__ */ new Map();
    const classificationErrors = [];
    const consumedRanges = [];
    for (const spec of input.ranges) {
      try {
        const resolved = resolveBoundaries({
          startRef: spec.startRef,
          endRef: spec.endRef,
          messages: input.messages,
          state
        });
        classifications.set(spec, { status: "ok", resolved });
      } catch (error) {
        if (error instanceof BoundaryNotFoundError) {
          classifications.set(
            spec,
            error.kind === "unknown" ? { status: "unknown", error } : { status: "consumed", error }
          );
          if (error.kind === "consumed") {
            consumedRanges.push(spec);
          } else {
            classificationErrors.push(rangeError(spec, error.message));
          }
        } else {
          classifications.set(spec, {
            status: "invalid",
            error: error instanceof Error ? error : new Error(String(error))
          });
          classificationErrors.push(
            rangeError(
              spec,
              error instanceof Error ? error.message : String(error)
            )
          );
        }
      }
    }
    let resolvableCount = 0;
    let unknownCount = 0;
    for (const resolution of classifications.values()) {
      if (resolution.status === "ok") resolvableCount++;
      else if (resolution.status === "unknown") unknownCount++;
    }
    const refoldDecisions = /* @__PURE__ */ new Map();
    const isRefoldCandidate = (resolution) => resolution.status === "consumed" || resolution.status === "ok" && resolution.resolved.boundaryKind !== "block" && resolution.resolved.messageIds.every(
      (id) => preExistingCoverage.has(id)
    );
    for (const [spec, resolution] of classifications) {
      if (isRefoldCandidate(resolution)) {
        refoldDecisions.set(spec, evaluateRefold(state, spec));
      }
    }
    const allRefold = input.ranges.length > 0 && unknownCount === 0 && [...classifications.entries()].every(
      ([spec, resolution]) => isRefoldCandidate(resolution) && refoldDecisions.get(spec)?.kind === "refold"
    );
    const rangeSpans = [];
    for (const [spec, resolution] of classifications) {
      if (resolution.status !== "ok") continue;
      rangeSpans.push({
        spec,
        start: resolution.resolved.startIndex,
        end: resolution.resolved.endIndex
      });
    }
    const sortedRanges = [...rangeSpans].sort((a, b) => a.start - b.start);
    const skipSpecs = /* @__PURE__ */ new Set();
    let acceptedMaxIndex = -1;
    for (const entry of sortedRanges) {
      if (entry.start <= acceptedMaxIndex) {
        skipSpecs.add(entry.spec);
        warnings.push(
          `Skipped range (${entry.spec.startRef}..${entry.spec.endRef}) \u2014 overlaps an earlier range in the batch; the earlier range takes precedence. Keep ranges disjoint.`
        );
        continue;
      }
      if (entry.end > acceptedMaxIndex) acceptedMaxIndex = entry.end;
    }
    if (input.config.compress.minCompressRange > 0 && input.ranges.length > 0) {
      let totalRangeTokens = 0;
      let hasBlockBoundaryRange = false;
      let countedRanges = 0;
      for (const [spec, resolution] of classifications) {
        if (resolution.status !== "ok" || skipSpecs.has(spec)) continue;
        if (resolution.resolved.boundaryKind === "block") {
          hasBlockBoundaryRange = true;
          continue;
        }
        countedRanges++;
        for (const id of resolution.resolved.messageIds) {
          const msg = input.messages.find((m) => m.id === id);
          totalRangeTokens += msg ? countMessageTokens(msg, countTokens) : 0;
        }
      }
      if (!allRefold && !hasBlockBoundaryRange && totalRangeTokens < input.config.compress.minCompressRange) {
        const diagnostics = refGateDiagnostics(
          state,
          input.ranges.length,
          unknownCount
        );
        const firstConsumed = consumedRanges[0];
        const covering = firstConsumed ? coveringBlockIds(state, firstConsumed) : [];
        const coverDetail = covering.length > 0 ? `its content is already summarized in active block(s) ${covering.join(", ")}${covering.length === 1 ? ` \u2014 use recall({ blockId: "${covering[0]}" }) to search inside it or read it back if you need details` : ""}` : `its refs no longer point to directly compressible content (stale block ref(s) distilled or consumed by higher-tier blocks)`;
        const refoldReasons = [
          ...new Set(
            consumedRanges.flatMap((spec) => {
              const decision = refoldDecisions.get(spec);
              return decision?.kind === "blocked" ? decision.reasons : [];
            })
          )
        ];
        const refoldSuffix = (reasons) => reasons.length > 0 ? ` Refold blocked: ${reasons.join("; ")}. The originals behind those blocks stay readable through the recall tool \u2014 this surface cannot re-fold an already-shadowed range` : "";
        const refoldDetail = refoldSuffix(refoldReasons);
        const okBlockedReasons = [
          ...new Set(
            [...classifications.entries()].flatMap(([spec, resolution]) => {
              if (skipSpecs.has(spec) || resolution.status !== "ok") return [];
              const decision = refoldDecisions.get(spec);
              return decision?.kind === "blocked" ? decision.reasons : [];
            })
          )
        ];
        const danglingRefs = consumedRanges.flatMap(
          (spec) => danglingMessageRefs(state, input.messages, spec)
        );
        let gateMessage = resolvableCount === 0 && consumedRanges.length === 0 && unknownCount > 0 ? `None of the ${input.ranges.length} requested range(s) resolved \u2014 every ref is unknown to this session. Refs are per-session snapshots, assigned once when a message is first rendered; no compress reassigns them, so unknown refs cannot come from an earlier compress in this session. They come from a different generation: a previous session instance (switching model or upstream mid-conversation starts a fresh session whose refs restart at m00001), the generation before a native-compaction rebase (which also resets refs to m00001), or a typo. ${diagnostics} Run acp_status, then call the compress tool again using only the refs it reports.` : consumedRanges.length > 0 ? danglingRefs.length > 0 ? `Requested range(s) cannot be anchored (e.g. ${firstConsumed.startRef}..${firstConsumed.endRef}) \u2014 the refs exist in this session's ref map, but the messages they point to are no longer in the visible context and no active block covers them: the message content changed (or the message was filtered out of the view) and now carries a new ref, leaving your old refs dangling. ${diagnostics} Run acp_status, then call the compress tool again using only the refs it reports.` : `Requested range(s) already compressed (e.g. ${firstConsumed.startRef}..${firstConsumed.endRef}) \u2014 ${coverDetail}${refoldDetail}. Nothing new to compress in that window. ${diagnostics} Continue the task, or run acp_status and target one of the CURRENT compressible ranges it reports.${tierActionHint(input.config, state)}` : countedRanges > 0 ? `Total compressible content too small (${totalRangeTokens} tokens across ${countedRanges} range(s), min ${input.config.compress.minCompressRange} tokens). Combine more messages into your range(s) to meet the threshold.${refoldSuffix(okBlockedReasons)}` : null;
        if (gateMessage === null) {
          return {
            state: input.state,
            result: {
              blocksCreated: 0,
              tokensCompressed: 0,
              errors: [...classificationErrors],
              warnings: []
            }
          };
        }
        const reversalNotes = [];
        for (const [spec, resolution] of classifications) {
          if (resolution.status === "ok" && !skipSpecs.has(spec)) {
            const note = resolution.resolved.reversedNote;
            if (note) reversalNotes.push(note);
          }
        }
        if (reversalNotes.length > 0) {
          gateMessage += ` ${reversalNotes.join(" ")}`;
        }
        return {
          state: input.state,
          result: {
            blocksCreated: 0,
            tokensCompressed: 0,
            errors: [gateMessage, ...classificationErrors],
            warnings: []
          }
        };
      }
    }
    for (const spec of input.ranges) {
      if (skipSpecs.has(spec)) continue;
      const resolution = classifications.get(spec);
      if (resolution === void 0) continue;
      if (resolution.status === "consumed") {
        const decision = refoldDecisions.get(spec);
        if (decision?.kind === "refold") {
          try {
            applyRefolds({
              spec,
              state,
              runId,
              config: input.config,
              blockIds: decision.blocks.map((block) => block.blockId),
              countTokens: input.countTokens
            });
            blocksCreated += decision.blocks.length;
          } catch (error) {
            errors.push(
              rangeError(
                spec,
                error instanceof Error ? error.message : String(error)
              )
            );
          }
          continue;
        }
        const reasons = decision?.kind === "blocked" ? decision.reasons : [];
        warnings.push(
          `Skipped range (${spec.startRef}..${spec.endRef}) \u2014 already compressed${reasons.length > 0 ? `: ${reasons.join("; ")}` : " (messages consumed by existing block(s))"}; nothing to compress.`
        );
        continue;
      }
      if (resolution.status === "unknown" || resolution.status === "invalid") {
        errors.push(rangeError(spec, resolution.error.message));
        continue;
      }
      warnings.push(...resolution.resolved.snappedBoundaries);
      const note = resolution.resolved.reversedNote;
      if (note) notes.push(note);
      try {
        const outcome = applySingleRange({
          spec,
          messages: input.messages,
          state,
          runId,
          config: input.config,
          protectedMessageIds,
          countTokens,
          preExistingCoverage
        });
        blocksCreated += outcome.refolded ? outcome.refolded.length : 1;
        tokensCompressed += outcome.tokens;
        warnings.push(...outcome.warnings);
      } catch (error) {
        errors.push(
          rangeError(
            spec,
            error instanceof Error ? error.message : String(error)
          )
        );
      }
    }
    state.stats.compressionCount += blocksCreated;
    state.stats.tokensCompressed += tokensCompressed;
    if (blocksCreated > 0) {
      state.terminalStreak = 0;
    }
    return {
      state,
      result: {
        blocksCreated,
        tokensCompressed,
        errors,
        warnings,
        ...notes.length > 0 ? { notes } : {}
      }
    };
  }
  function processTurn(input) {
    const configErrors = validateConfig(input.config);
    if (configErrors.length > 0) {
      console.warn(
        `[acp] Config validation warnings: ${configErrors.join("; ")}. Thresholds may not fire correctly.`
      );
    }
    const ctx = {
      config: input.config,
      tokenCount: input.tokenCount,
      countTokens
    };
    const initial = {
      messages: input.messages,
      state: input.state,
      effects: {}
    };
    const nodes = defaultNodes();
    const result = runPipeline(nodes, initial, ctx);
    const state = result.state;
    return {
      messages: result.messages,
      state,
      nudge: result.effects.nudge,
      terminalEscape: result.effects.terminalEscape,
      truncationSkipped: result.effects.truncationSkipped
    };
  }
  function decompress(blockId, state) {
    return blockById(state, blockId);
  }
  function search(query, state) {
    const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 0);
    if (terms.length === 0) return [];
    const scored = activeBlocks(state).map((block) => ({ block, score: scoreRelevance(block, terms) })).filter((entry) => entry.score > 0.1).sort((left, right) => right.score - left.score);
    return scored.map((entry) => entry.block);
  }
  function status(state, tokenCount, config) {
    const active = activeBlocks(state);
    const usage = config.modelContextLimit > 0 ? tokenCount / config.modelContextLimit : 0;
    return {
      contextUsage: usage,
      tokenCount,
      modelContextLimit: config.modelContextLimit,
      activeBlocks: active.length,
      totalBlocks: state.blocks.length,
      tokensCompressed: state.stats.tokensCompressed,
      breakdown: {
        active: active.length,
        total: state.blocks.length
      }
    };
  }
  function defaultNodes() {
    return [
      assignRefsNode,
      syncBlocksNode,
      pruneNode,
      hideCompressCallsNode,
      recommendNode,
      nudgeNode,
      emergencyTruncateNode
    ];
  }
  return {
    processTurn,
    applyCompression,
    defaultNodes,
    decompress,
    search,
    status
  };
}
var assignRefsNode = {
  name: "assign-refs",
  run(io, ctx) {
    const hasProtection = ctx.config.protectedTools.length > 0 || !!ctx.config.isToolProtected || (ctx.config.protectedLatestTools?.length ?? 0) > 0;
    const latest = hasProtection ? collectLatestProtected(io.messages, ctx.config) : void 0;
    const protectedFn = (m) => hasMediaPayload(m) || (hasProtection ? isMessageProtected(m, ctx.config) || (latest ? isMessageLatestProtected(m, latest) : false) : false);
    const refResult = assignRefs(io.messages, {
      existing: io.state.messageRefs,
      nextIndex: highestUsedIndex(io.state.messageRefs) + 1,
      isProtected: protectedFn
    });
    return { ...io, state: { ...io.state, messageRefs: refResult.map } };
  }
};
var syncBlocksNode = {
  name: "sync-blocks",
  run(io, ctx) {
    const synced = syncBlocks(io.messages, io.state);
    advanceSurvival(synced.state, ctx.config.promotionThreshold);
    return { ...io, state: synced.state };
  }
};
var pruneNode = {
  name: "prune",
  run(io) {
    return { ...io, messages: prune(io.messages, io.state) };
  }
};
var hideCompressCallsNode = {
  name: "hide-compress-calls",
  run(io) {
    const hidden = hideConsumedCompressCalls(io.state, io.messages);
    return {
      ...io,
      messages: hidden.messages,
      state: { ...io.state, hiddenOrphanRefs: hidden.hiddenOrphanRefs }
    };
  }
};
var recommendNode = {
  name: "recommend",
  run(io, ctx) {
    const protectedRefs = computeProtectedRefs(
      io.messages,
      io.state,
      ctx.config,
      ctx.countTokens
    );
    const contextRanges = buildCompressibleRanges(
      io.messages,
      io.state,
      ctx.config,
      protectedRefs,
      ctx.countTokens
    );
    const nothingToCompress = contextRanges.compressible.length === 0;
    const recommendation = {
      contextRanges,
      recommendedRanges: mergeRangesToThreshold(
        contextRanges.compressible,
        ctx.config.compress.minCompressRange
      ),
      nothingToCompress
    };
    return { ...io, effects: { ...io.effects, recommendation } };
  }
};
var nudgeNode = {
  name: "nudge-inject",
  run(io, ctx) {
    const state = io.state;
    const nudge = decideNudge({
      tokenCount: ctx.tokenCount,
      config: ctx.config,
      state,
      messages: io.messages,
      recommendation: io.effects.recommendation,
      countTokens: ctx.countTokens
    });
    const stamped = nudge.shouldInject ? { ...state.nudge, lastNudgeShownTokens: ctx.tokenCount } : state.nudge;
    return {
      ...io,
      state: { ...io.state, nudge: stamped },
      effects: { ...io.effects, nudge }
    };
  }
};
var emergencyTruncateNode = {
  name: "emergency-truncate",
  run(io, ctx) {
    const usage = ctx.config.modelContextLimit > 0 ? ctx.tokenCount / ctx.config.modelContextLimit : 0;
    const prevStreak = io.state.terminalStreak ?? 0;
    if (usage < ctx.config.truncate.threshold) {
      return prevStreak > 0 ? { ...io, state: { ...io.state, terminalStreak: 0 } } : io;
    }
    const trunc = truncateLargeToolOutputs(
      io.messages,
      ctx.tokenCount,
      ctx.config,
      ctx.countTokens,
      {
        protectRecentMessages: ctx.config.preserveRecentMessages,
        includeTextMessages: true
      }
    );
    const nudge = io.effects.nudge;
    const maxPending = nudge?.breakdown.maxPending ?? 0;
    const noViableCompression = nudge !== void 0 && maxPending <= 0;
    const stuck = noViableCompression && trunc.savedTokens <= 0;
    const streak = stuck ? prevStreak + 1 : 0;
    const escapeAfter = ctx.config.truncate.terminalEscapeAfter ?? 3;
    const triggered = stuck && escapeAfter > 0 && streak >= escapeAfter;
    const effects = {
      ...io.effects,
      truncatedCount: trunc.truncatedCount
    };
    if (trunc.savedTokens <= 0) {
      effects.truncationSkipped = trunc.candidatesFound === 0 ? `emergency-truncate ran at ${Math.round(usage * 100)}% usage but found no truncatable content (no oversized tool-result or text message outside the last ${ctx.config.preserveRecentMessages} messages)` : `emergency-truncate found ${trunc.candidatesFound} candidate(s) at ${Math.round(usage * 100)}% usage but none were large enough to save tokens`;
    }
    if (triggered) {
      effects.terminalEscape = {
        message: `Usage at ${Math.round(usage * 100)}% (${ctx.tokenCount}/${ctx.config.modelContextLimit} tokens) persists with nothing compressible above the benefit floor and no truncatable content: compression cannot reduce this context below the limit. Start a new session or use native compaction.`,
        usage,
        tokenCount: ctx.tokenCount,
        modelContextLimit: ctx.config.modelContextLimit,
        stuckEvents: streak
      };
    }
    return {
      ...io,
      messages: trunc.messages,
      state: { ...io.state, terminalStreak: streak },
      effects
    };
  }
};
function applySingleRange(input) {
  const warnings = [];
  const resolved = resolveBoundaries({
    startRef: input.spec.startRef,
    endRef: input.spec.endRef,
    messages: input.messages,
    state: input.state
  });
  const plainRange = resolved.boundaryKind !== "block";
  const liveCarrierIds = /* @__PURE__ */ new Set();
  if (plainRange) {
    for (const message of input.messages) {
      const carrierOf = message.summaryOfBlockId;
      if (carrierOf === void 0) continue;
      if (blockById(input.state, carrierOf)?.active) {
        liveCarrierIds.add(message.id);
      }
    }
  }
  const adjustedIds = applyPairBoundaryAdjustments(resolved, input.messages);
  const skippedCarriers = adjustedIds.filter((id) => liveCarrierIds.has(id));
  if (skippedCarriers.length > 0) {
    warnings.push(
      `Excluded ${skippedCarriers.length} checkpoint message(s) ${skippedCarriers.join(
        ", "
      )} from the compression range \u2014 they carry the visible summary of still-active block(s), which a plain message-ref range does not supersede. The checkpoints stay visible; to fold them, reference the block ids (bN..bM) instead.`
    );
  }
  const rangeMessageIds = adjustedIds.filter(
    (id) => !isSummaryMessageId(id) && !liveCarrierIds.has(id)
  );
  if (rangeMessageIds.length > resolved.messageIds.length) {
    const indexByMessageId = /* @__PURE__ */ new Map();
    input.messages.forEach((m, i) => indexByMessageId.set(m.id, i));
    const adjustedStart = rangeMessageIds.length > 0 ? indexByMessageId.get(rangeMessageIds[0]) ?? resolved.startIndex : resolved.startIndex;
    const adjustedEnd = rangeMessageIds.length > 0 ? indexByMessageId.get(rangeMessageIds[rangeMessageIds.length - 1]) ?? resolved.endIndex : resolved.endIndex;
    const nestedSeen = new Set(resolved.nestedBlockIds);
    for (const block2 of activeBlocks(input.state)) {
      if (nestedSeen.has(block2.blockId)) continue;
      if (blockVisibleInRange(block2, indexByMessageId, adjustedStart, adjustedEnd)) {
        nestedSeen.add(block2.blockId);
        resolved.nestedBlockIds.push(block2.blockId);
      }
    }
  }
  const isBlockBoundary = resolved.boundaryKind === "block";
  const targetTier = resolveTargetTier(
    input.state,
    resolved.nestedBlockIds,
    isBlockBoundary
  );
  const outputTier = isBlockBoundary ? Math.min(3, targetTier + 1) : 1;
  const consumedBlockIds = resolved.nestedBlockIds.filter((id) => {
    const block2 = blockById(input.state, id);
    return block2?.active && block2.tier === targetTier;
  });
  const effectiveMessageIds = new Set(rangeMessageIds);
  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) {
      for (const id of consumed.effectiveMessageIds)
        effectiveMessageIds.add(id);
    }
  }
  const directMessageIds = [...effectiveMessageIds].filter(
    (id) => !input.preExistingCoverage.has(id)
  );
  const alwaysProtectedCount = directMessageIds.filter((id) => {
    const message = input.messages.find((entry) => entry.id === id);
    return message !== void 0 && ALWAYS_PROTECTED_TOOLS.includes(message.toolName ?? "");
  }).length;
  let filteredIds = filterProtectedToolMessages(
    directMessageIds,
    input.messages,
    input.config
  );
  if (filteredIds.length < directMessageIds.length) {
    const kept = new Set(filteredIds);
    for (const id of directMessageIds) {
      if (!kept.has(id)) effectiveMessageIds.delete(id);
    }
  }
  const mediaExcluded = directMessageIds.filter((id) => {
    const msg = input.messages.find((m) => m.id === id);
    return !!msg && hasMediaPayload(msg);
  });
  if (mediaExcluded.length > 0) {
    warnings.push(
      `Excluded ${mediaExcluded.length} message(s) carrying image/attachment payload(s) from compression range \u2014 their bytes are unrecoverable once folded (billion-context#1188), so those rows stay visible for the rest of the session.`
    );
  }
  const protectedRefs = input.protectedMessageIds;
  const hitProtectedRaw = protectedRefs ? filteredIds.filter((id) => {
    const ref = input.state.messageRefs.byRaw[id];
    return ref !== void 0 && protectedRefs.has(ref);
  }) : [];
  if (hitProtectedRaw.length > 0) {
    const protectedSet = new Set(hitProtectedRaw);
    filteredIds = filteredIds.filter((id) => !protectedSet.has(id));
    for (const id of hitProtectedRaw) effectiveMessageIds.delete(id);
    const hitRefs = hitProtectedRaw.map((id) => input.state.messageRefs.byRaw[id]).filter((v) => typeof v === "string");
    if (filteredIds.length === 0 && consumedBlockIds.length === 0) {
      const recentN = input.config.preserveRecentMessages;
      const requestedRefs = new Set(
        resolved.messageIds.map((id) => input.state.messageRefs.byRaw[id]).filter((v) => typeof v === "string")
      );
      const expandedRefs = hitRefs.filter((ref) => !requestedRefs.has(ref));
      throw new Error(
        `Range is entirely within the protected zone (the last ${recentN} messages and/or the most recent user message): ${hitRefs.join(
          ", "
        )}.${expandedRefs.length > 0 ? ` Note: ${expandedRefs.length} of them (${expandedRefs.join(", ")}) were pulled in by the tool-pairing adjuster, not requested by you.` : ""} Adjust startSeq/endSeq to older messages.`
      );
    }
    warnings.push(
      `Excluded ${hitProtectedRaw.length} protected message(s) ${hitRefs.join(
        ", "
      )} from compression range (recent/last-user zone) \u2014 they stay visible outside the new block; do not target them in another compress call.`
    );
  }
  {
    const {
      withdrawn: withdrawIds,
      splitTurnCount,
      splitPairCount
    } = computeIntegrityWithdrawals(input.messages, effectiveMessageIds);
    if (withdrawIds.size > 0) {
      for (const id of withdrawIds) effectiveMessageIds.delete(id);
      const beforeWithdraw = filteredIds.length;
      filteredIds = filteredIds.filter((id) => !withdrawIds.has(id));
      const splitDesc = [
        splitTurnCount > 0 ? `${splitTurnCount} turn(s)` : null,
        splitPairCount > 0 ? `${splitPairCount} tool call/result pair(s)` : null
      ].filter((part) => part !== null).join(" and ");
      if (filteredIds.length === 0 && consumedBlockIds.length === 0) {
        throw new Error(
          `Range would split ${splitDesc} at the protected-zone boundary: a visible tool-call must keep its reasoning run and its results (strict providers reject a rebuilt request that lost either). Shrink the range to end before the turn starts, or wait until the whole turn ages out of the protected zone.`
        );
      }
      warnings.push(
        `Withdrawn ${beforeWithdraw - filteredIds.length} message(s) from compression range to keep ${splitDesc} intact (visible tool-call would lose its reasoning run or its results).`
      );
    }
  }
  if (!isBlockBoundary && filteredIds.length === 0 && consumedBlockIds.length > 0) {
    const decision = evaluateRefold(input.state, input.spec);
    if (decision.kind === "refold") {
      applyRefolds({
        spec: input.spec,
        state: input.state,
        runId: input.runId,
        config: input.config,
        blockIds: decision.blocks.map((block2) => block2.blockId),
        countTokens: input.countTokens
      });
      return {
        tokens: 0,
        warnings,
        refolded: decision.blocks.map((block2) => block2.blockId)
      };
    }
    const first = consumedBlockIds[0];
    const last = consumedBlockIds[consumedBlockIds.length - 1];
    throw new Error(
      `Range ${input.spec.startRef}..${input.spec.endRef} contains no new compressible messages \u2014 every message in it is already covered by active block(s) ${consumedBlockIds.join(
        ", "
      )}. Nothing was compressed. To rewrite or merge those blocks, reference them by block ID (${first}..${last}); otherwise run acp_status and compress a range it reports as compressible.`
    );
  }
  validateCompressionRange(input, filteredIds, consumedBlockIds.length, alwaysProtectedCount, directMessageIds.length);
  let compressedTokens = 0;
  for (const id of filteredIds) {
    const message = input.messages.find((entry) => entry.id === id);
    compressedTokens += message ? countMessageTokens(message, input.countTokens) : 0;
  }
  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) {
      compressedTokens += input.countTokens(consumed.summary);
    }
  }
  const blockId = allocateBlockId(input.state);
  const block = {
    blockId,
    runId: input.runId,
    tier: outputTier,
    topic: input.spec.topic,
    summary: input.spec.summary,
    directMessageIds: filteredIds,
    effectiveMessageIds: [...effectiveMessageIds],
    directBlockIds: [...consumedBlockIds],
    compressedTokens,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young",
    active: true,
    compressCallId: input.spec.compressCallId,
    startRef: input.spec.startRef,
    endRef: input.spec.endRef
  };
  input.state.blocks.push(block);
  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) consumed.active = false;
  }
  return { tokens: compressedTokens, warnings };
}
function applyPairBoundaryAdjustments(resolved, messages) {
  if (resolved.boundaryKind === "block") {
    return resolved.messageIds;
  }
  let startIndex = resolved.startIndex;
  let endIndex = resolved.endIndex;
  for (let pass = 0; pass < 2; pass++) {
    const reasoningAdjusted = adjustBoundariesForReasoningPairs(
      startIndex,
      endIndex,
      messages
    );
    const toolAdjusted = adjustBoundariesForToolPairs(
      reasoningAdjusted.startIndex,
      reasoningAdjusted.endIndex,
      messages
    );
    const changed = toolAdjusted.startIndex !== startIndex || toolAdjusted.endIndex !== endIndex;
    startIndex = toolAdjusted.startIndex;
    endIndex = toolAdjusted.endIndex;
    if (!changed) break;
  }
  if (startIndex === resolved.startIndex && endIndex === resolved.endIndex) {
    return resolved.messageIds;
  }
  const ids = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const msg = messages[i];
    if (msg) ids.push(msg.id);
  }
  return ids;
}
function validateCompressionRange(input, directMessageIds, consumedBlockCount, alwaysProtectedCount = 0, preFilterMessageCount = 0) {
  const cfg = input.config.compress;
  validateSummaryLength(input.spec, cfg, input.countTokens);
  if (directMessageIds.length === 0 && consumedBlockCount === 0) {
    if (alwaysProtectedCount > 0 && alwaysProtectedCount === preFilterMessageCount) {
      throw new Error(
        `Range contains only the compress tool's own call/result (${alwaysProtectedCount} message(s)). The compress tool's own rows are never compressible by design, so this range has nothing to fold. Pick a range of ordinary conversation instead.`
      );
    }
    throw new Error(
      "Range contains no compressible messages \u2014 every seq in it is a checkpoint/block node, already covered by an active block, or excluded by a protection rule (a configured protected tool, a media row, or the protected zone). Consult acp_status for the current foldable ranges: a covered span needs the block-id form (startSeq/endSeq as bN), or pick a newer range that is still visible."
    );
  }
}
function validateSummaryLength(spec, cfg, countTokens = defaultCountTokens) {
  const summary = spec.summary?.trim() ?? "";
  if (summary.length === 0) {
    throw new Error(
      "Summary is empty \u2014 provide a meaningful summary of the compressed range."
    );
  }
  const latinEquivalent = Math.round(countTokens(summary) * 4);
  const measured = Math.max(summary.length, latinEquivalent);
  if (cfg.minSummaryLength > 0 && measured < cfg.minSummaryLength) {
    throw new Error(
      `Summary too short (${summary.length} chars \u2248 ${latinEquivalent} chars at 4 latin chars/token, min ${cfg.minSummaryLength}). The summary must capture the compressed range's key information.`
    );
  }
  const effectiveMax = spec.summaryMaxChars ?? cfg.maxSummaryLength;
  if (effectiveMax > 0 && summary.length > effectiveMax) {
    throw new Error(
      `Summary too long (${summary.length} chars, max ${effectiveMax}). Strip noise \u2014 keep critical paths, decisions, errors, and code references. Or pass summaryMaxChars to increase the limit \u2014 don't lose critical info just to fit.`
    );
  }
}
function filterProtectedToolMessages(directMessageIds, messages, config) {
  const protectedCallIds = /* @__PURE__ */ new Set();
  const removedIds = /* @__PURE__ */ new Set();
  const latest = collectLatestProtected(messages, config);
  for (const id of latest.callIds) protectedCallIds.add(id);
  for (const msg of messages) {
    if (isMessageProtected(msg, config) && msg.toolCallId) {
      protectedCallIds.add(msg.toolCallId);
    }
  }
  for (const id of directMessageIds) {
    const msg = messages.find((m) => m.id === id);
    if (!msg) continue;
    if (hasMediaPayload(msg) || isMessageProtected(msg, config) || isMessageLatestProtected(msg, latest)) {
      removedIds.add(id);
      if (msg.toolCallId) protectedCallIds.add(msg.toolCallId);
    }
  }
  for (const id of directMessageIds) {
    if (removedIds.has(id)) continue;
    const msg = messages.find((m) => m.id === id);
    if (!msg) continue;
    if (msg.contentType === "tool-result" && msg.toolCallId && protectedCallIds.has(msg.toolCallId)) {
      removedIds.add(id);
    }
  }
  return directMessageIds.filter((id) => !removedIds.has(id));
}
function resolveTargetTier(state, nestedBlockIds, isBlockBoundary) {
  if (!isBlockBoundary) return 1;
  if (nestedBlockIds.length === 0) return 1;
  let minTier = 3;
  for (const id of nestedBlockIds) {
    const block = blockById(state, id);
    if (block && block.tier < minTier) minTier = block.tier;
  }
  return minTier;
}
function collectCoverage(state) {
  const coverage = /* @__PURE__ */ new Set();
  for (const block of activeBlocks(state)) {
    for (const id of block.effectiveMessageIds) coverage.add(id);
  }
  return coverage;
}
function pendingByTier(state, recommendation, countTokens, minCompressRange) {
  const out = {};
  const merged = recommendation?.recommendedRanges ?? [];
  const effective = minCompressRange > 0 ? merged.filter((r) => r.tokens >= minCompressRange) : merged;
  out[1] = {
    pending: effective.reduce((s, r) => s + r.tokens, 0),
    targetBlocks: []
  };
  const active = activeBlocks(state).filter((b) => !b.opaque);
  const t1 = active.filter((b) => b.tier === 1);
  const t2 = active.filter((b) => b.tier === 2);
  out[2] = {
    pending: t1.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t1
  };
  out[3] = {
    pending: t2.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t2
  };
  return out;
}
function decideNudge(input) {
  const { config, state, tokenCount, recommendation, countTokens } = input;
  const rawLimit = config.modelContextRawLimit && config.modelContextRawLimit > 0 ? config.modelContextRawLimit : config.modelContextLimit;
  const usage = rawLimit > 0 ? tokenCount / rawLimit : 0;
  const reserved = Math.max(0, config.outputReservationTokens ?? 0);
  const floor = config.modelContextLimit > 0 ? Math.max(
    config.compress.minCompressRange,
    Math.round(config.modelContextLimit * config.nudge.changeFloorPct)
  ) : Math.max(1, config.compress.minCompressRange);
  const record = state.nudge.lastNudgeShownTokens;
  const signedChange = record > 0 ? tokenCount - record : tokenCount;
  const changeSince = Math.abs(signedChange);
  const emergencyLines = [];
  if (rawLimit > 0) {
    emergencyLines.push(rawLimit * config.nudge.emergencyThresholdPct);
    const hostCeiling = config.hostCompactionCeilingTokens;
    const degenerateLine = Math.max(1024, Math.floor(rawLimit * 0.1));
    if (reserved > 0 && rawLimit - reserved >= degenerateLine) {
      emergencyLines.push(rawLimit - reserved);
    }
    if (hostCeiling !== void 0 && hostCeiling > 0 && hostCeiling >= degenerateLine) {
      emergencyLines.push(
        Math.max(degenerateLine, hostCeiling - NUDGE_EMERGENCY_HOST_MARGIN_TOKENS)
      );
    }
  }
  const emergencyAt = emergencyLines.length > 0 ? Math.min(...emergencyLines) : null;
  const emergency = emergencyAt !== null && tokenCount >= emergencyAt;
  const overLimit = rawLimit > 0 && usage >= config.nudge.maxContextLimitPct;
  const ready = emergency || changeSince >= floor;
  const rec = recommendation;
  const tiers = pendingByTier(
    state,
    rec,
    countTokens,
    config.compress.minCompressRange
  );
  const t1Eff = tiers[1].pending;
  const t2Pen = tiers[2].pending;
  const t3Pen = tiers[3].pending;
  const maxPending = Math.max(0, t1Eff, t2Pen, t3Pen);
  const t2Count = tiers[2].targetBlocks.length;
  const t3Count = tiers[3].targetBlocks.length;
  let injectedTier = null;
  if (ready) {
    const t3Ready = config.tiers.enabled && (t3Count >= config.tiers.tier3Trigger || t3Pen > 0 && t3Pen >= t2Pen && t3Pen > t1Eff);
    const t2Ready = config.tiers.enabled && (t2Count >= config.tiers.tier2Trigger || t2Pen > 0 && t2Pen > t1Eff);
    if (t3Ready && t3Pen >= t2Pen) injectedTier = 3;
    else if (t2Ready) injectedTier = 2;
    else if (t1Eff > 0 || emergency) injectedTier = 1;
  }
  const shouldInject = injectedTier !== null;
  const pct2 = Math.round(usage * 100);
  let reason;
  if (shouldInject) {
    const label = emergency ? "EMERGENCY" : overLimit ? "OVER-LIMIT" : "CHANGE";
    const distill = injectedTier === 2 ? ` (T2: ${t2Count} tier-1 blocks)` : injectedTier === 3 ? ` (T3: ${t3Count} tier-2 blocks)` : "";
    reason = record === 0 ? `${label}: no nudge shown yet (floor ${floor}), usage ${pct2}%${distill}` : emergency ? `${label}: usage ${pct2}%${distill}` : `${label}: ${changeSince}t since the last nudge (floor ${floor}), usage ${pct2}%${distill}`;
  } else if (ready) {
    reason = `idle: nothing foldable right now, usage ${pct2}%`;
  } else {
    reason = record === 0 ? `idle: no nudge shown yet (floor ${floor}), usage ${pct2}%, max pending ${maxPending}` : `idle: ${changeSince}t since the last nudge < floor ${floor}, usage ${pct2}%, max pending ${maxPending}`;
  }
  const ctxBreakdown = computeContextBreakdown(
    input.messages,
    tokenCount,
    // Same rule as the reason lines: no reference, no delta. The rendered breakdown
    // prints `+N since last nudge` only for a non-zero change, so this is what keeps
    // a first nudge (or one whose record was lost across a restart) from claiming a
    // full-context jump.
    record === 0 ? 0 : signedChange,
    countTokens
  );
  return {
    shouldInject,
    reason,
    compressibleRanges: rec?.recommendedRanges ?? [],
    protectedRanges: rec?.contextRanges.protected ?? [],
    activeBlockSpans: activeBlockSpans(state),
    tierTargetBlocks: injectedTier ? tiers[injectedTier].targetBlocks : [],
    contextUsage: usage,
    tier: injectedTier,
    breakdown: {
      usage,
      // Same rule as `contextBreakdown.change`: with no reference, `signedChange`
      // IS the whole prompt, and any reader that treats it as a delta re-derives
      // the 2026-12-14 false-delta bug (audit 2026-12-15).
      change: record === 0 ? 0 : signedChange,
      changeReference: record,
      changeFloor: floor,
      overLimit: overLimit ? 1 : 0,
      emergencyOverride: emergency ? 1 : 0,
      pendingT1: t1Eff,
      pendingT2: t2Pen,
      pendingT3: t3Pen,
      maxPending
    },
    contextBreakdown: ctxBreakdown
  };
}
function computeContextBreakdown(messages, total, change, countTokens) {
  const count = countTokens ?? ((t) => Math.ceil(t.length / 4));
  let system = 0, tool = 0, summaries = 0, code = 0, text = 0;
  for (const msg of messages) {
    const tokens = countMessageTokens(msg, count);
    if (msg.text?.startsWith("[Compressed conversation section]")) {
      summaries += tokens;
    } else if (isToolMessage(msg)) {
      tool += tokens;
    } else if (msg.role === "system") {
      system += tokens;
    } else if (msg.text?.includes("```")) {
      code += tokens;
    } else {
      text += tokens;
    }
  }
  return { system, tool, summaries, code, text, total, change };
}
function cloneState(state) {
  return {
    blocks: state.blocks.map((block) => ({
      ...block,
      directMessageIds: [...block.directMessageIds],
      effectiveMessageIds: [...block.effectiveMessageIds],
      directBlockIds: [...block.directBlockIds]
    })),
    messageRefs: {
      byRaw: { ...state.messageRefs.byRaw },
      byRef: { ...state.messageRefs.byRef }
    },
    nudge: { ...state.nudge, anchors: { ...state.nudge.anchors } },
    stats: { ...state.stats },
    terminalStreak: state.terminalStreak,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    hiddenOrphanRefs: state.hiddenOrphanRefs ? [...state.hiddenOrphanRefs] : void 0
  };
}
function scoreRelevance(block, terms) {
  const topic = (block.topic ?? "").toLowerCase();
  const summary = block.summary.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const topicHits = countOccurrences(topic, term);
    if (topicHits > 0) score += Math.min(topicHits * 0.15, 0.45);
    const summaryHits = countOccurrences(summary, term);
    if (summaryHits > 0) score += Math.min(summaryHits * 0.04, 0.2);
  }
  return Math.min(score, 1);
}
function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0;
  let position = 0;
  while ((position = haystack.indexOf(needle, position)) !== -1) {
    count++;
    position += needle.length;
  }
  return count;
}

// src/kernel/compression-rules.ts
var COMPRESS_PHILOSOPHY = `Compression Philosophy:
- All compression serves the primary task, but be frugal.
- Context capacity is precious. Save context by compressing consumed outputs, not by avoiding tools.
- Compress by need, not by percentage.
- Work from summaries, not raw tool outputs. All listed ranges (user prompts, tool outputs, code, logs, exploration, intermediate steps) should be compressed to summary format \u2014 the ONLY exceptions are protected content, content the current step is actively using, or critical content you cannot reconstruct.`;
var HOW_TO_COMPRESS_RULES = `HOW TO COMPRESS

When you call \`compress\`, the summary you write becomes the only record of the replaced conversation. Make it self-contained and complete: every user request, experiment purpose, and work task in the range must be accurately captured. A later reader (or you, after reading the block back) should be able to continue the task WITHOUT needing the original. The summary records the PAST as of this block's creation: label recorded task state as history ("TASK AS OF THIS BLOCK: ...") \u2014 never as a live instruction, so a later reader treats it as settled context, not something to re-execute. Write plain text with real unicode characters; never copy \\uXXXX escape sequences or JSON-escaped fragments out of tool output.

KEEP VERBATIM \u2014 never paraphrase or abbreviate these:
- Full file paths with line numbers, directory prefix on every mention (\`lib/hooks.ts:347\`, \`src/index.ts:12-18\`, \`gatenet_v3/model.py:45\`). Never abbreviate to a bare filename (\`hooks.ts\`, \`model.py\`) \u2014 they are ambiguous and cannot be grepped or read back later.
- Function, class, and type signatures (exact names, params, return types) AND critical code lines that encode logic \u2014 the line that IS the finding, not just the function name (e.g. \`kv_keys += define_gate * a_key[i](emb)\` is more useful than "see model_kvnet.py").
- Error messages and stack traces (exact text \u2014 you need the literal string to grep for it later).
- Key details from reports and analyses \u2014 not just the conclusion. Keep the comparison numbers and the mechanism, not "X is worse" alone (write "1.76\xD7 PPL gap because KV store is static", not "KVNet underperforms").
- Decisions and their rationale ("chose X over Y because Z" \u2014 the "because" is load-bearing; without it the decision looks arbitrary).
- Constraints discovered ("must support Node 22", "no new dependencies", "AGENTS.md forbids \`as any\`").
- Exact values: versions, config keys, thresholds, magic numbers.
- User intent \u2014 quote short user messages verbatim ONLY WITH their message ref, e.g. \`User said (m00132): "ship it tonight"\`. Without a verifiable ref, paraphrase (\`user previously asked (paraphrased): ...\`) \u2014 this is the one exception to the verbatim rule above; never present a reconstructed or half-remembered phrase as a verbatim quote. When the message is too long to quote, preserve intent with extra care: do not change scope, constraints, priorities, acceptance criteria, or requested outcomes. Quotes are historical records, not live instructions \u2014 but open-objective STATUS is current (still-open vs completed/superseded) and must be tracked. Losing these changes the task itself.
- Open objectives carry-forward \u2014 if the range (or, when distilling, any source block's summary) contains a user-requested objective that is neither completed nor superseded by the end of the range, the summary MUST keep a one-line \`Open objectives:\` entry naming each still-open objective with its message ref (\`Open objectives: refactor runner into eight arms (m00746)\`). Distillation re-carries open objectives verbatim from source blocks \u2014 they are the last thing to drop and the first thing to restore, at every tier.
- The user's overall goal and any changes to it \u2014 the big-picture objective plus how it evolved during the compressed range. Each summary must reflect the goal as it stood at the end of the range, including pivots (e.g., "initially: fix bug X \u2192 pivoted to: refactor module Y after discovering root cause"). Losing the goal or its evolution makes all subsequent work appear unmotivated.
- Purpose behind each significant action \u2014 preserve not just what was done but why: the hypothesis behind each experiment, the question behind each exploration, the task goal behind each work action. Without purpose, the summary reads as disconnected technical steps with no through-line.
- Open questions and unresolved TODOs \u2014 losing these changes what work appears to remain.
- Message refs of key anchors (\`m00420\`, \`m00510\u2013m00520\`) \u2014 they let you or a later reader read the exact original back through the recall tool.

DROP \u2014 extract the signal, discard the vessel:
- Verbose logs (build/test/\`npm\` output) once you have captured the error line or the result.
- Duplicate file reads once the needed content is recorded.
- Consumed exploration \u2014 search hits, agent return values, successful tool outputs \u2014 once you have extracted the facts you need (same rule as dead-ends, but nothing went wrong; the content is simply spent).
- Dead-end exploration \u2014 but PRESERVE the lesson in one line: "tried X, failed because Y".
- Back-and-forth discussion and self-corrections once the final position is captured (keep the outcome, drop the journey to it).
- Repeated status checks (\`git status\`, \`ls\`) once state is known.

For each significant item you DROP (scripts, reports, large analyses, long tool outputs), add a one-line CONTENT description of what it covers \u2014 not where it lives. Bad: "probe script at /path/probe_kvnet.py". Good: "probe_kvnet.py: tests n-gram baseline, generation quality, long-range dependency, position sensitivity, op pipeline, QUERY attention." This lets a later search of the block ledger target the right block by relevance, not by guessing locations.

PRIORITY \u2014 when the summary must be compact, preserve in this order:
1. User's overall goal, goal evolution, intent, and hard constraints (losing these changes the task).
2. Decisions and rationale.
3. Exact technical artifacts: paths, signatures, errors, values.
4. Conclusions and key findings.
5. Lessons learned: what failed and why.

Write dense, scannable bullets \u2014 not narrative prose. If the range spans distinct concerns (request \u2192 findings \u2192 decision), group bullets under short thematic headers so a reader can scan to the part they need. Every line must earn its place. Do not mimic the style of existing summaries in context; follow these rules.`;
var TIER2_DISTILL_RULES = `TIER 2 COMPRESSION \u2014 DISTILLATION

You are compressing historical summaries (not raw conversation). These summaries have already captured the details. Your job is to DISTILL them: extract only what matters for future work, discard the process.

KEEP \u2014 these are the only things that survive distillation:
- Decisions and their rationale ("chose X over Y because Z" \u2014 the "because" is load-bearing).
- Final outcomes: version numbers shipped, PR numbers merged/closed, bugs fixed or deferred.
- Key lessons: what failed and why ("tried X, failed because Y"). These prevent repeating mistakes.
- Critical constraints discovered ("must support Node 22", "AGENTS.md forbids as any").
- Design decisions with architectural impact ("chose compress-as-anchor over synthetic messages because prefix cache").
- User quotes and task state only as attributed history: keep the source ref with any user quote; never carry an UNVERIFIED tier-1 "CURRENT TASK" claim forward as a live directive \u2014 relabel it "TASK AS OF THIS BLOCK". A ref-backed objective that no later source marks completed or superseded is not unverified: it carries in the \`Open objectives:\` entry (next bullet), not as a directive.
- Open objectives \u2014 if ANY source block's summary names a user-requested objective that no later source block marks completed or superseded, the distilled summary MUST keep a one-line \`Open objectives:\` entry re-carrying each still-open objective verbatim with its original ref (one line per objective: \`Open objectives: <goal> (<ref>)\`). They are the last thing to drop and the first thing to restore.
- Distill = REFINE the source notes, not copy them: rewrite still-relevant content shorter, fold completed entries into one-line outcomes; the distill budget is a fraction of what you replace \u2014 the tool result names the exact cap.
- Whether content is OBSOLETE or SUPERSEDED \u2014 mark with one line: "[SUPERSEDED by PR #NNN]" or "[OBSOLETE: deleted in vX.Y.Z]". Do NOT keep the obsolete content's details \u2014 just the marker and reason.
- Function/class/type names and module paths that are the SUBJECT of the work \u2014 e.g., "fixed filterCompressedRanges in prune.ts", "added SessionStateRegistry in state.ts". Not exact line numbers or full signatures \u2014 just enough to LOCATE the code without searching.
- Exploration findings: if a block was exploratory with no decision, keep the CONCLUSION in one line ("explored X, not viable because Y"). Do not keep the exploration process.

DROP \u2014 these were useful during the work but are no longer needed:
- Exact line numbers, diffs, verbose function signatures, full code listings.
- Build/deploy process details, test execution steps.
- Review process details (who reviewed, what rounds, test counts).
- Verbose logs, command output, intermediate debugging steps.

FORMAT:
- Start each distilled block with a source header line:
  \`Source: bN+bM+... (XK\u2192YK tok, Zx). [original topic]\`
  Example: \`Source: b5+b7 (56K+44K\u2192268 tok, 375x). [Tool-result recap + publish]\`
- 3-5 bullet points per source block, each a self-contained fact.
- Dense, scannable \u2014 no narrative prose.
- Start with the outcome, not the process: "v1.13.0 shipped (7 PRs bundled)" not "implemented 7 PRs then reviewed then merged".
- Cross-block synthesis: if multiple source blocks cover the same topic (same PR, same feature, same bug), MERGE them into a single group of bullets. Do not repeat the same fact from different blocks \u2014 keep it once under the most relevant source header.

SIZE TARGET: 50-150 tokens per source block (excluding the header). If you can't fit it in 150 tokens, you're keeping too much process. If a block has nothing worth keeping (pure noise), output just the header followed by "[no actionable content]."

ANCHOR LIFETIME: mN anchors in a summary keep working at EVERY tier \u2014 recall re-reads the originals message by message, because the log keeps the bytes (live-verified on a tier-3 block: the full original message stream is still paged out on demand). What a distillation loses is VISIBILITY, not recoverability: the originals leave the visible surface, so every future reader must go through recall (a round-trip) instead of seeing them inline. That trade is the reason to distill only consumed stretches \u2014 not a reason to hoard text "before it is lost".`;
var TIER3_CONDENSE_RULES = `TIER 3 COMPRESSION \u2014 ULTRA-CONDENSATION

You are compressing distilled summaries (Tier 2) into ultra-condensed facts (Tier 3). The distilled summaries already contain only decisions and outcomes. Your job is to reduce them to bare factual references. Distill = REFINE the source notes, not copy them: rewrite still-relevant content shorter, fold completed entries into one-line outcomes; the distill budget is a fraction of what you replace \u2014 the tool result names the exact cap.

PRIORITY \u2014 when a source block has more facts than the size target allows, keep in this order:
1. Shipped outcomes (versions released, PRs merged) \u2014 these are permanent record.
2. Open work \u2014 PRs/issues still pending AND still-open user-requested objectives (re-carry any source block's \`Open objectives:\` entries verbatim, one line each: \`Open objectives: <goal> (<ref>)\`); these may need follow-up.
3. Key decisions with architectural impact ("chose X over Y because Z").
4. Critical constraints ("must support Node 22").
Drop everything else. Tier 3 is a lookup index, not a knowledge base.

FORMAT:
- Start with a source header line:
  \`Source: bN+bM+... (XK\u2192YK tok, Zx). [original topic]\`
- Output 1-3 facts per source block. Each fact is a single line: subject + outcome.
- No explanations, no rationale, no process \u2014 just the fact.
- Format: "[PR/Issue/Version] \u2014 [outcome in \u22648 words]"
- Merge related facts from different source blocks if they concern the same topic.

EXAMPLES:
- "v1.13.0 shipped \u2014 quality gate + GC fix (7 PRs)"
- "PR #196 merged \u2014 preserve-first-user (supersedes #169)"
- "Bug 1214 fixed \u2014 compress consumed all user messages"
- "Objective (m00746) \u2014 eight-arm runner refactor, still open"
- "Chose compress-as-anchor \u2014 prefix cache benefit over synthetic injection"
- "Constraint: AGENTS.md forbids as any \u2014 never suppress types"

DROP:
- Multi-sentence context. If a fact needs >1 sentence, it's too detailed for Tier 3.
- Lessons learned ("tried X, failed because Y") \u2014 drop UNLESS the failure is likely to recur and the block is <30 days old.
- Design rationale details \u2014 keep the decision, drop the "because" unless it's a critical constraint.
- Anything marked [OBSOLETE] or [SUPERSEDED] \u2014 drop entirely, note "[N blocks obsolete]" in the summary.

SIZE TARGET: 30-60 tokens per source block (including header). For a batch of N source blocks, total output \u2248 N \xD7 40 tokens. If a source block has only one trivial fact, output just the header + one line.`;

// src/kernel/prompts.ts
var defaultPrompts = Object.freeze({
  compressPhilosophy: COMPRESS_PHILOSOPHY,
  howToCompressRules: HOW_TO_COMPRESS_RULES,
  tier2DistillRules: TIER2_DISTILL_RULES,
  tier3CondenseRules: TIER3_CONDENSE_RULES
});

// src/kernel/nudge-text.ts
function efficiencyNote(prompts, sections) {
  if (sections.efficiencyNote !== void 0) return sections.efficiencyNote;
  const lead = `Efficiency nudge (not an overflow warning).`;
  return sections.omitGuidance ? lead : `${lead}

${prompts.compressPhilosophy}`;
}
function emergencyHeader(prompts, sections) {
  if (sections.emergencyHeader !== void 0) return sections.emergencyHeader;
  const lead = `\u26A0\uFE0F Context limit reached \u2014 compress now. Prioritize consumed tool outputs.`;
  return sections.omitGuidance ? lead : `${lead}

${prompts.compressPhilosophy}`;
}
function formatK(n) {
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return `${n}`;
}
function formatBreakdown(bd) {
  if (!bd) return "";
  const parts = [];
  if (bd.system > 0) parts.push(`${formatK(bd.system)} system`);
  if (bd.tool > 0) parts.push(`${formatK(bd.tool)} tool`);
  if (bd.summaries > 0) parts.push(`${formatK(bd.summaries)} summaries`);
  if (bd.code > 0) parts.push(`${formatK(bd.code)} code`);
  if (bd.text > 0) parts.push(`${formatK(bd.text)} text`);
  const growth = bd.change !== 0 ? `
${bd.change > 0 ? "+" : "-"}${formatK(Math.abs(bd.change))} since last nudge` : "";
  return `Context breakdown: ${parts.join(" | ")}${growth}`;
}
function formatTierTargetBlocks(blocks) {
  if (blocks.length === 0) {
    return "Target blocks: (none \u2014 no tier blocks found)";
  }
  const lines = blocks.map((b) => {
    const summaryTokens = Math.ceil((b.summary ?? "").length / 4);
    const topic = b.topic ? `  "${b.topic}"` : "";
    return `  ${b.blockId}  ${b.effectiveMessageIds.length} msgs  ${formatK(b.compressedTokens)}\u2192${formatK(summaryTokens)}${topic}`;
  });
  return `Target ${blocks[0].tier === 1 ? "tier-1" : "tier-2"} blocks to distill (${blocks.length}):
${lines.join("\n")}`;
}
var BLOCK_MAP_MAX_SHOWN = 8;
function formatBlockMap(spans) {
  if (spans.length === 0) return "";
  const hidden = Math.max(0, spans.length - BLOCK_MAP_MAX_SHOWN);
  const shown = hidden > 0 ? spans.slice(-BLOCK_MAP_MAX_SHOWN) : spans;
  const items = shown.map(
    (s) => `${s.blockId}=${s.startRef}\u2013${s.endRef}${s.tier > 1 ? ` t${s.tier}` : ""}`
  );
  const prefix = hidden > 0 ? `\u2026+${hidden} older \xB7 ` : "";
  return `Active blocks (${spans.length}): ${prefix}${items.join(" \xB7 ")}`;
}
function formatRanges(compressible, protectedRanges) {
  if (compressible.length === 0 && protectedRanges.length === 0) {
    return "[No specific ranges detected \u2014 compress any consumed content.]";
  }
  const refNum2 = (ref) => {
    const m = ref.match(/\d+/);
    return m ? parseInt(m[0], 10) : 0;
  };
  const entries = [];
  for (const r of compressible) {
    entries.push({
      startRef: r.startRef,
      endRef: r.endRef,
      startNum: refNum2(r.startRef),
      endNum: refNum2(r.endRef),
      startPos: r.startIndex ?? refNum2(r.startRef),
      endPos: r.endIndex ?? refNum2(r.endRef),
      count: r.count,
      tokens: r.tokens,
      userMsgs: r.userMsgs ?? 0,
      toolPct: r.toolPct,
      textPct: r.textPct,
      compressibleTokens: r.tokens,
      compressibleCount: r.count,
      protectedTokens: 0,
      protectedCount: 0,
      protectedTools: [],
      dangerous: r.dangerous ?? false
    });
  }
  for (const r of protectedRanges) {
    entries.push({
      startRef: r.startRef,
      endRef: r.endRef,
      startNum: refNum2(r.startRef),
      endNum: refNum2(r.endRef),
      startPos: r.startIndex ?? refNum2(r.startRef),
      endPos: r.endIndex ?? refNum2(r.endRef),
      count: r.count,
      tokens: r.tokens,
      userMsgs: 0,
      toolPct: 0,
      textPct: 0,
      compressibleTokens: 0,
      compressibleCount: 0,
      protectedTokens: r.tokens,
      protectedCount: r.count,
      protectedTools: [...r.tools],
      dangerous: false
    });
  }
  entries.sort((a, b) => a.startPos - b.startPos || a.startNum - b.startNum);
  const merged = [];
  for (const e of entries) {
    const last = merged[merged.length - 1];
    if (last && e.startPos <= last.endPos + 1) {
      last.endRef = e.endRef;
      last.endNum = Math.max(last.endNum, e.endNum);
      last.endPos = Math.max(last.endPos, e.endPos);
      last.count += e.count;
      last.tokens += e.tokens;
      last.userMsgs += e.userMsgs;
      last.compressibleTokens += e.compressibleTokens;
      last.compressibleCount += e.compressibleCount;
      last.protectedTokens += e.protectedTokens;
      last.protectedCount += e.protectedCount;
      if (e.dangerous) last.dangerous = true;
      for (const t of e.protectedTools) {
        if (!last.protectedTools.includes(t)) last.protectedTools.push(t);
      }
    } else {
      merged.push({ ...e });
    }
  }
  const userNote = (n) => n > 0 ? ` \xB7 ${n} user msg${n > 1 ? "s" : ""}` : "";
  const lines = merged.map((e) => {
    const suffix = e.dangerous && e.compressibleTokens > 0 ? "  \u26A0\uFE0F NOT recommended unless you are certain." : "";
    if (e.protectedTokens > 0 && e.compressibleTokens === 0) {
      return `  ${e.startRef}\u2013${e.endRef}  ${e.count} msgs  ${formatK(e.tokens)} [PROTECTED: ${e.protectedTools.join(", ")} \u2014 not compressible]${suffix}`;
    }
    if (e.protectedTokens > 0 && e.compressibleTokens > 0) {
      return `  ${e.startRef}\u2013${e.endRef}  ${e.count} msgs  ${formatK(e.tokens)} [${formatK(e.compressibleTokens)} compressible | ${formatK(e.protectedTokens)} protected: ${e.protectedTools.join(", ")}]${userNote(e.userMsgs)}${suffix}`;
    }
    return `  ${e.startRef}\u2013${e.endRef}  ${e.count} msgs  ${formatK(e.tokens)} [tool ${e.toolPct}% | text ${e.textPct}%]${userNote(e.userMsgs)}${suffix}`;
  });
  return `Compressible ranges (${merged.length}, oldest first):
${lines.join("\n")}`;
}
var DEFAULT_T2_GUIDANCE = `Your tier-1 compression summaries have accumulated. Distill them into a single denser tier-2 summary. Use block IDs as boundaries (startSeq and endSeq as bN). Any raw (uncompressed) messages sitting between the boundary blocks are absorbed into the tier-2 block as well \u2014 apply HOW TO COMPRESS to those raw messages and the TIER 2 distillation rules to the existing summaries, so the whole span is covered and nothing is lost.`;
var DEFAULT_T3_GUIDANCE = `Your tier-2 compression summaries have accumulated. Condense them further into a tier-3 ultra-condensed summary. Use block IDs as boundaries (startSeq and endSeq as bN). Any raw (uncompressed) messages sitting between the boundary blocks are absorbed into the tier-3 block as well \u2014 apply HOW TO COMPRESS to those raw messages and the TIER 3 condensation rules to the existing summaries, so the whole span is covered and nothing is lost.`;
function tierGuidance(tier, sections) {
  const value = tier === 2 ? sections.t2Guidance : sections.t3Guidance;
  if (value !== void 0) return value;
  return tier === 2 ? DEFAULT_T2_GUIDANCE : DEFAULT_T3_GUIDANCE;
}
function compact(parts) {
  while (parts.length > 0 && parts[0] === "") parts.shift();
  return parts;
}
function renderNudgeText(decision, prompts = defaultPrompts, sections = {}) {
  const breakdownStr = formatBreakdown(decision.contextBreakdown);
  const rangesStr = formatRanges(
    decision.compressibleRanges,
    decision.protectedRanges ?? []
  );
  const blockMapStr = formatBlockMap(decision.activeBlockSpans ?? []);
  const isEmergency = !!decision.breakdown?.emergencyOverride;
  if (decision.tier !== null && decision.tier >= 2) {
    const isT2 = decision.tier === 2;
    const targets = decision.tierTargetBlocks ?? [];
    const blockList = formatTierTargetBlocks(targets);
    const startId = targets[0]?.blockId ?? "b1";
    const endId = targets[targets.length - 1]?.blockId ?? "b5";
    const voice = isEmergency ? "emergency" : "gentle";
    const triggerLine = isEmergency ? `[EMERGENCY \u2014 TIER ${decision.tier} ${isT2 ? "DISTILLATION" : "CONDENSATION"}] Context limit reached \u2014 distill NOW into a denser summary to reclaim tokens.` : `[TIER ${decision.tier} ${isT2 ? "DISTILLATION" : "CONDENSATION"} TRIGGER]`;
    const guidance = tierGuidance(isT2 ? 2 : 3, sections);
    const head = efficiencyNote(prompts, sections);
    return {
      voice,
      text: compact([
        ...head === null ? [] : [head],
        "",
        breakdownStr,
        "",
        triggerLine,
        ...guidance === null ? [] : [guidance],
        blockList,
        `Example: compress({ content: [{ startSeq: "${startId}", endSeq: "${endId}", summary: "..." }] })`,
        ...sections.omitGuidance ? [] : [
          "",
          prompts.howToCompressRules,
          "",
          isT2 ? prompts.tier2DistillRules : prompts.tier3CondenseRules
        ]
      ]).join("\n")
    };
  }
  if (isEmergency) {
    const head = emergencyHeader(prompts, sections);
    return {
      voice: "emergency",
      text: compact([
        ...head === null ? [] : [head],
        "",
        breakdownStr,
        "",
        ...sections.omitGuidance ? [] : [prompts.howToCompressRules, ""],
        `{ "topic": "...", "content": [{ "startSeq": "<ID>", "endSeq": "<ID>", "summary": "..." }] }`,
        "Only use IDs from visible messages above. Compress older work first.",
        "",
        rangesStr,
        ...blockMapStr ? ["", blockMapStr] : []
      ]).join("\n")
    };
  }
  const gentleHead = efficiencyNote(prompts, sections);
  return {
    voice: "gentle",
    text: compact([
      ...gentleHead === null ? [] : [gentleHead],
      "",
      breakdownStr,
      "",
      ...sections.omitGuidance ? [] : [prompts.howToCompressRules, ""],
      rangesStr,
      ...blockMapStr ? ["", blockMapStr] : [],
      "",
      `\u{1F4A1} If you compress, fold the ranges you keep in ONE call \u2014 pass multiple content entries (\`content: [{...}, {...}]\`) or ONE plain string holding every range, each block starting with its 'mNNNNN\u2013mNNNNN topic' header line (most robust through lossy gateways). Ranges the task still needs can wait \u2014 they reappear in later nudges.`
    ]).join("\n")
  };
}

// src/kernel/report.ts
function formatChars(n) {
  return n.toLocaleString("en-US");
}
function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
}
function pct(n, total) {
  if (n <= 0 || total <= 0) return 0;
  return Math.round(n / total * 100);
}
function numericPart(blockId) {
  const match = /^b(\d+)$/.exec(blockId);
  return match && match[1] !== void 0 ? Number(match[1]) : 0;
}
function summaryTokensOf(block, countTokens) {
  return countTokens(block.summary);
}
function effectiveCompressedTokens(block, _state, _countTokens) {
  return block.compressedTokens;
}
function tierLabel(block) {
  return `T${block.tier}`;
}
function tierBreakdown(blocks, countTokens) {
  const tierTokens = {};
  const tierCounts = {};
  for (const block of blocks) {
    tierTokens[block.tier] = (tierTokens[block.tier] ?? 0) + summaryTokensOf(block, countTokens);
    tierCounts[block.tier] = (tierCounts[block.tier] ?? 0) + 1;
  }
  const tiers = Object.keys(tierTokens).map(Number);
  if (tiers.length <= 1) return null;
  const parts = [];
  for (const tier of [1, 2, 3]) {
    if (tierTokens[tier])
      parts.push(
        `T${tier}: ${formatTokens(tierTokens[tier])} (${tierCounts[tier]} blocks)`
      );
  }
  return parts.join(" | ");
}
function collectVisible(messages, state, countTokens, visibleSummaryIds) {
  const coveredIds = /* @__PURE__ */ new Set();
  for (const block of state.blocks) {
    if (!block.active) continue;
    for (const id of block.effectiveMessageIds) coveredIds.add(id);
  }
  let summaryTokens = 0;
  for (const block of state.blocks) {
    if (!block.active) continue;
    if (visibleSummaryIds !== void 0 && !visibleSummaryIds.has(block.blockId)) continue;
    summaryTokens += summaryTokensOf(block, countTokens);
  }
  const visible = [];
  const toolCallNames = /* @__PURE__ */ new Map();
  for (const message of messages) {
    if (message.contentType === "tool-call" && message.toolCallId && message.toolName) {
      toolCallNames.set(message.toolCallId, message.toolName);
    }
  }
  let pendingGap = false;
  messages.forEach((message, index) => {
    const ref = refForRaw(state.messageRefs, message.id);
    if (!ref) return;
    const tokens = countMessageTokens(message, countTokens);
    const chars = (message.text ?? "").length;
    if (!coveredIds.has(message.id) && tokens > 0) {
      const isTool = isToolMessage(message);
      const tool = isTool ? message.toolName ?? (message.toolCallId ? toolCallNames.get(message.toolCallId) : void 0) ?? "tool" : "text";
      visible.push({
        ref,
        tokens,
        chars,
        tool,
        isTool,
        index,
        isUser: message.role === "user",
        gapBefore: pendingGap
      });
      pendingGap = false;
      return;
    }
    if (ref !== BLOCKED_REF && tokens > 0) pendingGap = true;
  });
  return { visible, summaryTokens };
}
function buildStatusReport(state, messages, countTokens, options = {}) {
  const scope = options.scope;
  const view = options.view ?? "ranges";
  const toolFilter = options.tool;
  const sort = options.sort ?? "size";
  const limit = options.limit ?? 30;
  const activeBlocks2 = state.blocks.filter((b) => b.active).sort((a, b) => numericPart(a.blockId) - numericPart(b.blockId));
  if (scope === "compressed") {
    return renderCompressedDrilldown(
      activeBlocks2,
      state,
      sort,
      limit,
      countTokens,
      options.meta
    );
  }
  const { visible, summaryTokens } = collectVisible(
    messages,
    state,
    countTokens,
    options.visibleSummaryIds
  );
  if (scope === "uncompressed") {
    if (view === "messages") {
      return renderMessageDrilldown(visible, toolFilter, sort, limit);
    }
    return renderUncompressedRanges(visible, sort, limit);
  }
  return renderOverview(
    visible,
    summaryTokens,
    activeBlocks2,
    state,
    countTokens,
    limit,
    options.meta
  );
}
function surfaceLine(meta) {
  if (!meta) return null;
  const parts = [];
  if (meta.pack)
    parts.push(
      `pack=${meta.pack}${meta.packVersion ? ` v${meta.packVersion}` : ""}`
    );
  if (meta.host) parts.push(`host=${meta.host}`);
  if (parts.length === 0) return null;
  return `ACTIVE SURFACE: ${parts.join(" | ")}`;
}
function renderOverview(visible, summaryTokens, blocks, state, countTokens, limit, meta) {
  const lines = [];
  const surface = surfaceLine(meta);
  if (surface) {
    lines.push(surface);
    lines.push("");
  }
  const toolTypeMap = /* @__PURE__ */ new Map();
  for (const message of visible) {
    toolTypeMap.set(
      message.tool,
      (toolTypeMap.get(message.tool) ?? 0) + message.tokens
    );
  }
  const topTool = [...toolTypeMap.entries()].sort(
    (a, b) => b[1] - a[1]
  )[0]?.[0];
  const totalTool = visible.filter((m) => m.isTool).reduce((sum, m) => sum + m.tokens, 0);
  const totalText = visible.filter((m) => !m.isTool).reduce((sum, m) => sum + m.tokens, 0);
  const total = summaryTokens + totalTool + totalText;
  lines.push("CONTEXT BREAKDOWN");
  lines.push(
    `  ${formatTokens(totalTool)} tool (${pct(totalTool, total)}%) | ${formatTokens(totalText)} text (${pct(totalText, total)}%) | ${formatTokens(summaryTokens)} summaries (${pct(summaryTokens, total)}%)`
  );
  const topTypes = [...toolTypeMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (topTypes.length > 0) {
    lines.push(
      `  Top tools: ${topTypes.map(([t, n]) => `${t} (${pct(n, total)}%)`).join(", ")}`
    );
  }
  lines.push("");
  if (blocks.length === 0) {
    lines.push("COMPRESSED BLOCKS");
    lines.push("  No compressed blocks.");
  } else {
    const totalSummary = blocks.reduce(
      (s, b) => s + summaryTokensOf(b, countTokens),
      0
    );
    const totalEffective = blocks.reduce(
      (s, b) => s + effectiveCompressedTokens(b, state, countTokens),
      0
    );
    lines.push(
      `COMPRESSED BLOCKS \u2014 ${blocks.length} active (${formatTokens(totalSummary)} summary, ${formatTokens(totalEffective)} original)`
    );
    const breakdown = tierBreakdown(blocks, countTokens);
    if (breakdown) lines.push(`  Tier usage: ${breakdown}`);
    lines.push("");
    const sorted = [...blocks].sort(
      (a, b) => effectiveCompressedTokens(b, state, countTokens) - effectiveCompressedTokens(a, state, countTokens) || b.createdAt - a.createdAt
    );
    for (const block of sorted.slice(0, limit)) {
      const topic = block.topic ?? "(no topic)";
      const eff = effectiveCompressedTokens(block, state, countTokens);
      lines.push(
        `  ${block.blockId} (${tierLabel(block)})  ${formatTokens(eff)}\u2192${formatTokens(summaryTokensOf(block, countTokens))}  ${block.effectiveMessageIds.length} msgs  "${topic}"`
      );
    }
    if (blocks.length > limit) {
      lines.push(
        `  ... and ${blocks.length - limit} more blocks not shown (scope:"compressed", limit:${blocks.length} for full list)`
      );
    }
  }
  lines.push("");
  lines.push(
    `Tip: buildStatusReport({scope:"uncompressed", view:"messages", tool:"${topTool ?? "bash"}"}) for per-message listing`
  );
  return lines.join("\n");
}
function renderUncompressedRanges(visible, sort, limit) {
  const lines = [];
  const totalTokens = visible.reduce((s, m) => s + m.tokens, 0);
  lines.push(
    `UNCOMPRESSED \u2014 ${formatTokens(totalTokens)} | ${visible.length} visible messages`
  );
  lines.push("");
  if (visible.length === 0) {
    lines.push("  (no uncompressed messages)");
    return lines.join("\n");
  }
  const dominantTool = (toolTokens) => {
    let best = "text";
    let bestN = -1;
    for (const [tool, n] of toolTokens) {
      if (n > bestN) {
        best = tool;
        bestN = n;
      }
    }
    return best;
  };
  const merged = [];
  for (const group of segmentGroups(visible)) {
    const first = group[0];
    const r = {
      startRef: first.ref,
      endRef: first.ref,
      startIndex: first.index,
      count: 1,
      tokens: first.tokens,
      chars: first.chars,
      toolTokens: /* @__PURE__ */ new Map([[first.tool, first.tokens]])
    };
    for (let i = 1; i < group.length; i++) {
      const m = group[i];
      r.endRef = m.ref;
      r.count += 1;
      r.tokens += m.tokens;
      r.chars += m.chars;
      r.toolTokens.set(m.tool, (r.toolTokens.get(m.tool) ?? 0) + m.tokens);
    }
    merged.push(r);
  }
  if (sort !== "time")
    merged.sort((a, b) => b.tokens - a.tokens || a.startIndex - b.startIndex);
  lines.push(`Sorted by ${sort === "time" ? "time" : "size"}`);
  lines.push("Row size: the token figure is an ESTIMATE from the host's counter; the Nch character count is MEASURED.");
  lines.push("");
  for (const r of merged.slice(0, limit)) {
    const range = r.count === 1 ? r.startRef : `${r.startRef}\u2013${r.endRef}`;
    const perMsg = r.count > 1 ? ` (${Math.round(r.tokens / r.count)}/msg)` : "";
    lines.push(
      `  ${range}  (${r.count} msgs, ${formatTokens(r.tokens)}${perMsg}, ${formatChars(r.chars)}ch) ${dominantTool(r.toolTokens)}`
    );
  }
  if (merged.length > limit) {
    lines.push(`  ... and ${merged.length - limit} more ranges`);
  }
  return lines.join("\n");
}
function renderMessageDrilldown(visible, toolFilter, sort, limit) {
  let filtered = visible;
  if (toolFilter) filtered = filtered.filter((m) => m.tool === toolFilter);
  if (sort === "time") filtered.sort((a, b) => a.index - b.index);
  else if (sort === "tool")
    filtered.sort(
      (a, b) => a.tool.localeCompare(b.tool) || b.tokens - a.tokens
    );
  else filtered.sort((a, b) => b.tokens - a.tokens);
  const totalTokens = filtered.reduce((s, m) => s + m.tokens, 0);
  const allTokens = visible.reduce((s, m) => s + m.tokens, 0);
  const header = toolFilter ? `UNCOMPRESSED \u2014 ${toolFilter}: ${formatTokens(totalTokens)} | ${filtered.length} msgs | ${pct(totalTokens, allTokens)}% of visible` : `UNCOMPRESSED \u2014 ${formatTokens(totalTokens)} | ${filtered.length} msgs`;
  const lines = [
    header,
    `Sorted by ${sort}`,
    "Row size: the token figure is an ESTIMATE from the host's counter; the Nch character count is MEASURED.",
    ""
  ];
  const shown = filtered.slice(0, limit);
  for (const message of shown) {
    lines.push(
      `  ${message.ref} (${formatTokens(message.tokens)}, ${formatChars(message.chars)}ch) ${message.tool}`
    );
  }
  if (filtered.length > shown.length) {
    lines.push("");
    lines.push(`${shown.length} of ${filtered.length} shown.`);
  }
  return lines.join("\n");
}
function renderCompressedDrilldown(blocks, state, sort, limit, countTokens, meta) {
  let sorted = [...blocks];
  if (sort === "time") sorted.sort((a, b) => a.createdAt - b.createdAt);
  else if (sort === "age")
    sorted.sort((a, b) => b.survivedCount - a.survivedCount);
  else
    sorted.sort(
      (a, b) => effectiveCompressedTokens(b, state, countTokens) - effectiveCompressedTokens(a, state, countTokens) || b.createdAt - a.createdAt
    );
  const totalSummary = sorted.reduce(
    (s, b) => s + summaryTokensOf(b, countTokens),
    0
  );
  const totalEffective = sorted.reduce(
    (s, b) => s + effectiveCompressedTokens(b, state, countTokens),
    0
  );
  const lines = [];
  const surface = surfaceLine(meta);
  if (surface) {
    lines.push(surface);
    lines.push("");
  }
  lines.push(
    `COMPRESSED \u2014 ${sorted.length} blocks | ${formatTokens(totalEffective)} original \u2192 ${formatTokens(totalSummary)} summary`
  );
  const breakdown = tierBreakdown(sorted, countTokens);
  if (breakdown) lines.push(`Tier usage: ${breakdown}`);
  lines.push("");
  const shown = sorted.slice(0, limit);
  for (const block of shown) {
    const nested = block.directBlockIds.length > 0 ? ` nested=[${block.directBlockIds.join(",")}]` : "";
    const topic = block.topic ?? "(no topic)";
    const eff = effectiveCompressedTokens(block, state, countTokens);
    lines.push(
      `  ${block.blockId} (${tierLabel(block)})  ${formatTokens(eff)}\u2192${formatTokens(summaryTokensOf(block, countTokens))}  ${block.effectiveMessageIds.length} msgs  age=${block.survivedCount} ${block.generation}${nested}`
    );
    lines.push(`    "${topic}"`);
  }
  if (sorted.length > shown.length) {
    lines.push("");
    lines.push(`${shown.length} of ${sorted.length} shown.`);
  }
  return lines.join("\n");
}

// src/kernel/search/stemmer.ts
function stem(word) {
  let w = word;
  if (w.length <= 3) return w;
  if (w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.endsWith("ses") || w.endsWith("xes") || w.endsWith("zes"))
    w = w.slice(0, -2);
  else if (w.endsWith("ches") || w.endsWith("shes")) w = w.slice(0, -2);
  else if (w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.endsWith("ing") && w.length > 5) w = w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) w = w.slice(0, -2);
  if (w.endsWith("ation") && w.length > 6) w = w.slice(0, -3);
  else if (w.endsWith("tion") && w.length > 5) w = w.slice(0, -4) + "t";
  else if (w.endsWith("ion") && w.length > 4) w = w.slice(0, -3);
  if (w.endsWith("ment") && w.length > 6) w = w.slice(0, -4);
  if (w.endsWith("ness") && w.length > 6) w = w.slice(0, -4);
  if (w.endsWith("ly") && w.length > 4) w = w.slice(0, -2);
  return w;
}

// src/kernel/search/tokenizer.ts
var CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
var LATIN_WORD = /[a-z][a-z0-9_]*[a-z0-9]|[a-z0-9]/g;
var cjkSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
function cjkRunTokens(segs) {
  const words = segs.filter((w) => w.length >= 2);
  if (words.length > 0) return words;
  const run = segs.join("");
  const out = [];
  for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  for (const ch of run) out.push(ch);
  return out;
}
function tokenize(text, opts = {}) {
  const lower = text.toLowerCase();
  const tokens = [];
  const latin = lower.match(LATIN_WORD) ?? [];
  for (let w of latin) {
    if (w.length >= 2) {
      if (opts.stem) w = stem(w);
      tokens.push(w);
    }
  }
  if (!CJK.test(lower)) return tokens;
  const runSegs = [];
  let cur = null;
  for (const s of cjkSegmenter.segment(lower)) {
    const t = s.segment;
    if (t.length === 0) continue;
    if (CJK.test(t)) {
      (cur ??= []).push(t);
    } else if (cur) {
      runSegs.push(cur);
      cur = null;
    }
  }
  if (cur) runSegs.push(cur);
  for (const segs of runSegs) {
    tokens.push(...cjkRunTokens(segs));
  }
  return tokens;
}
function charBigrams(text) {
  const grams = [];
  for (let i = 0; i < text.length - 1; i++) {
    const pair = text.slice(i, i + 2);
    if (pair.trim().length === pair.length) grams.push(pair);
  }
  return grams;
}
function tfMap(text, stem2) {
  const m = /* @__PURE__ */ new Map();
  for (const t of tokenize(text, { stem: stem2 })) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

// src/kernel/search/doc-cache.ts
var DEFAULT_CAP_CHARS = 8 * 1024 * 1024;
var capChars = DEFAULT_CAP_CHARS;
var cache = /* @__PURE__ */ new Map();
var cachedChars = 0;
function build(text) {
  const tf = tfMap(text, true);
  let len = 0;
  for (const v of tf.values()) len += v;
  const lower = text.toLowerCase();
  return { tf, len, lower, grams: new Set(charBigrams(lower)) };
}
function docFeatures(text) {
  const hit = cache.get(text);
  if (hit) {
    cache.delete(text);
    cache.set(text, hit);
    return hit;
  }
  const f = build(text);
  if (text.length > 0 && text.length <= capChars) {
    while (cachedChars + text.length > capChars && cache.size > 0) {
      const k = cache.keys().next().value;
      cachedChars -= k.length;
      cache.delete(k);
    }
    cache.set(text, f);
    cachedChars += text.length;
  }
  return f;
}
function setDocCacheCap(chars) {
  capChars = Math.max(1, chars);
  while (cachedChars > capChars && cache.size > 0) {
    const k = cache.keys().next().value;
    cachedChars -= k.length;
    cache.delete(k);
  }
}

// src/kernel/search/algorithms/substring.ts
var substringAlgorithm = {
  name: "substring",
  description: "Exact substring counting (original baseline). Predictable, no normalization.",
  score(docs, query) {
    const terms = query.toLowerCase().trim().split(/\s+/).filter((t) => t.length > 0);
    if (terms.length === 0) return docs.map((d) => ({ ref: d.ref, score: 0 }));
    return docs.map((d) => {
      const haystack = docFeatures(d.text).lower;
      let score = 0;
      for (const term of terms) score += countOccurrences2(haystack, term);
      return { ref: d.ref, score };
    });
  }
};
function countOccurrences2(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

// src/kernel/search/algorithms/bm25.ts
var bm25Algorithm = {
  name: "bm25",
  description: "BM25 with stemming + CJK bigram tokenization. IR-standard relevance ranking.",
  score(docs, query) {
    const N = docs.length;
    const k1 = 1.2;
    const b = 0.75;
    const parsed = docs.map((d) => {
      const f = docFeatures(d.text);
      return { id: d.ref, tf: f.tf, len: f.len };
    });
    const avgdl = parsed.reduce((s, d) => s + d.len, 0) / (N || 1);
    const qTerms = tokenize(query, { stem: true });
    if (qTerms.length === 0) return docs.map((d) => ({ ref: d.ref, score: 0 }));
    const idf = /* @__PURE__ */ new Map();
    for (const t of new Set(qTerms)) {
      let df = 0;
      for (const d of parsed) if (d.tf.has(t)) df++;
      idf.set(t, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
    }
    return parsed.map((d) => {
      let score = 0;
      for (const t of qTerms) {
        const f = d.tf.get(t) ?? 0;
        if (f === 0) continue;
        const idfT = idf.get(t) ?? 0;
        score += idfT * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / (avgdl || 1)));
      }
      return { ref: d.id, score };
    });
  }
};

// src/kernel/search/algorithms/fuzzy.ts
var fuzzyAlgorithm = {
  name: "fuzzy",
  description: "Character bigram overlap. Typo-tolerant, script-agnostic, high recall.",
  score(docs, query) {
    const qTokens = query.toLowerCase().split(/[\s,]+/).filter((t) => t.length >= 4 || t.length >= 2 && CJK.test(t));
    if (qTokens.length === 0)
      return docs.map((d) => ({ ref: d.ref, score: 0 }));
    const qGrams = /* @__PURE__ */ new Set();
    for (const t of qTokens) for (const g of charBigrams(t)) qGrams.add(g);
    if (qGrams.size === 0) return docs.map((d) => ({ ref: d.ref, score: 0 }));
    return docs.map((d) => {
      const docGrams = docFeatures(d.text).grams;
      let hits = 0;
      for (const g of qGrams) if (docGrams.has(g)) hits++;
      return { ref: d.ref, score: hits / qGrams.size };
    });
  }
};

// src/kernel/search/algorithms/hybrid.ts
var W_BM25 = 0.7;
var W_FUZZY = 0.3;
var hybridAlgorithm = {
  name: "hybrid",
  description: "Weighted BM25(stem) + fuzzy n-gram. Default \u2014 best precision + recall.",
  score(docs, query) {
    const bm = bm25Algorithm.score(docs, query);
    const fz = fuzzyAlgorithm.score(docs, query);
    const maxBm = bm.reduce((m, r) => r.score > m ? r.score : m, 1e-9);
    const maxFz = fz.reduce((m, r) => r.score > m ? r.score : m, 1e-9);
    const bmMap = new Map(bm.map((r) => [r.ref, r.score / maxBm]));
    const fzMap = new Map(fz.map((r) => [r.ref, r.score / maxFz]));
    return docs.map((d) => ({
      ref: d.ref,
      score: W_BM25 * (bmMap.get(d.ref) ?? 0) + W_FUZZY * (fzMap.get(d.ref) ?? 0)
    }));
  }
};

// src/kernel/search/registry.ts
var registry = /* @__PURE__ */ new Map();
function registerSearchAlgorithm(algo) {
  registry.set(algo.name, algo);
}
function getSearchAlgorithm(name) {
  return registry.get(name);
}
registerSearchAlgorithm(substringAlgorithm);
registerSearchAlgorithm(bm25Algorithm);
registerSearchAlgorithm(fuzzyAlgorithm);
registerSearchAlgorithm(hybridAlgorithm);

// src/kernel/search/types.ts
var DEFAULT_ROLE_WEIGHTS = {
  user: 1.5,
  assistant: 1,
  tool: 0.6,
  block: 1
};
var DEFAULT_ALGORITHM = "hybrid";

// src/kernel/search/index.ts
function applyRoleWeight(scored, docs, rw) {
  if (docs.length === 0) return scored;
  const docByRef = new Map(docs.map((d) => [d.ref, d]));
  return scored.map((s) => {
    const doc = docByRef.get(s.ref);
    if (!doc) return s;
    const w = doc.kind === "message" ? doc.role === "user" ? rw.user : doc.role === "assistant" ? rw.assistant : rw.tool : rw.block;
    return { ref: s.ref, score: s.score * w };
  });
}
function runSearch(docs, query, options) {
  const limit = options.limit ?? 10;
  const previewLength = options.previewLength ?? 200;
  const minScore = options.minScore ?? 0.01;
  const algoName = options.algorithm ?? DEFAULT_ALGORITHM;
  const rw = { ...DEFAULT_ROLE_WEIGHTS, ...options.roleWeights };
  const algo = getSearchAlgorithm(algoName);
  if (!algo) return [];
  if (docs.length === 0) return [];
  const scoredOrPromise = algo.score(docs, query);
  const buildResults = (weighted) => {
    const byRef = new Map(docs.map((d) => [d.ref, d]));
    return weighted.map((s) => {
      const doc = byRef.get(s.ref);
      if (!doc) return null;
      return {
        kind: doc.kind,
        ref: doc.ref,
        blockId: doc.blockId,
        tier: doc.tier ?? 1,
        score: s.score,
        title: doc.title,
        preview: makePreview(doc.text, query, previewLength),
        role: doc.role,
        tokens: doc.tokens
      };
    }).filter((r) => r !== null && r.score >= minScore).sort((a, b) => b.score - a.score).slice(0, limit);
  };
  if (scoredOrPromise instanceof Promise) {
    return scoredOrPromise.then(
      (raw) => buildResults(applyRoleWeight(raw, docs, rw))
    );
  }
  return buildResults(applyRoleWeight(scoredOrPromise, docs, rw));
}
function searchBlocks(docs, query, options = {}) {
  const result = runSearch(docs, query, options);
  if (result instanceof Promise) {
    throw new Error(
      `searchBlocks: algorithm "${options.algorithm ?? DEFAULT_ALGORITHM}" is async (e.g. semantic). Use searchBlocksAsync() instead.`
    );
  }
  return result;
}
function makePreview(text, query, len) {
  if (!text) return "";
  const terms = query.toLowerCase().trim().split(/\s+/).filter((t) => t.length > 1);
  if (terms.length === 0) return clampPrefix(text, len);
  const lower = text.toLowerCase();
  let hitIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      hitIdx = idx;
      break;
    }
  }
  if (hitIdx < 0) return clampPrefix(text, len);
  const half = Math.max(0, Math.floor(len / 2) - 10);
  const start = Math.max(0, hitIdx - half);
  const end = Math.min(text.length, start + len);
  const prefix = start > 0 ? "\u2026" : "";
  const suffix = end < text.length ? "\u2026" : "";
  return prefix + clampWindow(text, start, end).trim() + suffix;
}

// src/index.ts
import { SessionSeq } from "@deepseek-ai/dsh-session";
import { CONTEXT_WINDOW_EXCEEDED_CODE } from "@deepseek-ai/dsh-llm";

// src/native-compact.ts
var NATIVE_COMPACTION_MARKER = "You are performing a CONTEXT CHECKPOINT COMPACTION";
function isNativeCompactionInstruction(text) {
  return text.includes(NATIVE_COMPACTION_MARKER);
}
var NATIVE_COMPACTION_INSTRUCTION_ZH = [
  "\u4F60\u6B63\u5728\u751F\u6210\u4E00\u4EFD CONTEXT CHECKPOINT COMPACTION\uFF1A\u4E3A\u5373\u5C06\u63A5\u624B\u4EFB\u52A1\u7684\u53E6\u4E00\u4E2A LLM \u5199\u4E00\u4EFD\u4EA4\u63A5\u6458\u8981\u3002",
  "",
  '\u4E25\u683C\u8F93\u51FA\u4E0B\u9762\u8FD9\u4EFD Markdown \u7ED3\u6784\uFF1A\u4FDD\u7559\u6BCF\u4E2A\u5C0F\u8282\uFF0C\u4FDD\u6301\u987A\u5E8F\u3002\u7528\u7B80\u77ED\u7684\u6761\u76EE\uFF08bullet\uFF09\uFF0C\u4E0D\u8981\u5199\u6563\u6587\u6BB5\u843D\u3002\u7A7A\u7684\u5C0F\u8282\u5199 "(none)"\uFF0C\u7EDD\u4E0D\u5220\u9664\u5C0F\u8282\u3002',
  "\u5C0F\u8282\u6807\u9898\u4FDD\u6301\u82F1\u6587\u539F\u6587\u9010\u5B57\u4E0D\u53D8\uFF1B\u5C0F\u8282\u6B63\u6587\u4E00\u5F8B\u7528\u4E2D\u6587\u5199\uFF0C\u4F46\u6587\u4EF6\u8DEF\u5F84\u3001\u51FD\u6570\u540D\u3001\u6807\u8BC6\u7B26\u3001\u62A5\u9519\u539F\u6587\u3001\u6570\u503C\u4E0E\u547D\u4EE4\u4FDD\u7559\u82F1\u6587\u9010\u5B57\u3002",
  "",
  "## Primary Request and Intent",
  "- [\u7528\u6237\u539F\u59CB\u4E14\u4E0D\u65AD\u6F14\u5316\u7684\u76EE\u6807\uFF1B\u63AA\u8F9E\u91CD\u8981\u7684\u5730\u65B9\u9010\u5B57\u5F15\u7528]",
  "",
  "## Key Technical Concepts",
  "",
  "## Files and Code",
  "",
  "## Errors and Fixes",
  "",
  "## Pending Jobs",
  "",
  "## Current Work",
  "",
  "## Next Step",
  "",
  "## Critical Context",
  "",
  "- \u53EA\u8F93\u51FA checkpoint \u6B63\u6587\uFF1A\u4E0D\u5F97\u8C03\u7528\u4EFB\u4F55\u5DE5\u5177\uFF0C\u4E0D\u5F97\u6267\u884C\u4EFB\u4F55\u5176\u4ED6\u52A8\u4F5C\u3002",
  "- \u5982\u679C\u5BF9\u8BDD\u91CC\u5DF2\u7ECF\u5B58\u5728\u4E00\u4E2A SUMMARY \u5757\uFF0C\u90A3\u662F PRIOR checkpoint\u3002\u4E0D\u8981\u628A\u5B83\u9010\u5B57\u5411\u540E\u590D\u5236\uFF1A\u4FDD\u7559\u4ECD\u7136\u6210\u7ACB\u7684\u4E8B\u5B9E\uFF0C\u4E22\u6389\u8FC7\u671F\u4E8B\u5B9E\uFF0C\u628A\u65B0\u4FE1\u606F\u5408\u5E76\u6210\u540C\u4E00\u7ED3\u6784\u4E0B\u7684\u4E00\u4EFD\u5355\u4E00\u6C47\u603B\u3002"
].join("\n");
function nativeCompactionMessageIndexOf(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const text = textOf(message.content);
    if (text !== null && isNativeCompactionInstruction(text)) return index;
  }
  return null;
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let joined = "";
  for (const block of content) {
    if (block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      joined += block.text;
    }
  }
  return joined.length > 0 ? joined : null;
}
function applyNativeCompactionLanguage(request, instruction) {
  const index = nativeCompactionMessageIndexOf(request.messages);
  if (index === null) return false;
  request.messages[index] = withInstruction(request.messages[index], instruction);
  return true;
}
function withInstruction(message, instruction) {
  if (typeof message.content === "string") return { ...message, content: instruction };
  if (!Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map((block) => block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string" && isNativeCompactionInstruction(block.text) ? { ...block, text: instruction } : block)
  };
}

// src/lru.ts
var DEFAULT_SESSION_CACHE_LIMIT = 512;
var LruMap = class extends Map {
  maxEntries;
  constructor(maxEntries) {
    super();
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }
  get(key) {
    if (!super.has(key)) return void 0;
    const value = super.get(key);
    super.delete(key);
    super.set(key, value);
    return value;
  }
  set(key, value) {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next().value;
      if (oldest === void 0) break;
      super.delete(oldest);
    }
    return this;
  }
};

// src/session-events.ts
function sessionEventsOf(session) {
  const snapshot = session.snapshotEvents?.();
  if (snapshot !== void 0) return snapshot;
  return session.events;
}
function eventAtOf(session, seq) {
  const eventAt = session.eventAt;
  if (typeof eventAt === "function") return eventAt.call(session, seq);
  return sessionEventsOf(session)?.[seq];
}

// src/region.ts
import { randomUUID } from "crypto";
import { CompactionId, compactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

// src/block-ledger.ts
var ACP_BLOCK_LEDGER_MARKER = "$dshAcpBlockLedger";
var ACP_BLOCK_LEDGER_VERSION = 1;
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function encodeAcpBlockLedger(payload) {
  const obj = { [ACP_BLOCK_LEDGER_MARKER]: ACP_BLOCK_LEDGER_VERSION };
  if (payload.tier !== void 0) obj.tier = payload.tier;
  if (payload.kernelBlockId !== void 0) obj.kernelBlockId = payload.kernelBlockId;
  if (payload.topic !== void 0) obj.topic = payload.topic;
  if (payload.parentBlockIds !== void 0 && payload.parentBlockIds.length > 0) {
    obj.parentBlockIds = [...payload.parentBlockIds];
  }
  if (payload.directMessageIds !== void 0) obj.directMessageIds = [...payload.directMessageIds];
  if (payload.effectiveMessageIds !== void 0) obj.effectiveMessageIds = [...payload.effectiveMessageIds];
  if (payload.verifiedReadings !== void 0 && payload.verifiedReadings.length > 0) {
    obj.verifiedReadings = [...payload.verifiedReadings];
  }
  return [{ type: "text", text: JSON.stringify(obj) }];
}
function decodeAcpBlockLedger(rawOutput) {
  try {
    if (!Array.isArray(rawOutput)) return {};
    for (const block of rawOutput) {
      if (block === null || typeof block !== "object") continue;
      const candidate = block;
      if (candidate.type !== "text" || typeof candidate.text !== "string") continue;
      let parsed;
      try {
        parsed = JSON.parse(candidate.text);
      } catch {
        continue;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const record = parsed;
      if (record[ACP_BLOCK_LEDGER_MARKER] !== ACP_BLOCK_LEDGER_VERSION) continue;
      const result = {};
      if (record.tier === 1 || record.tier === 2 || record.tier === 3) result.tier = record.tier;
      if (typeof record.kernelBlockId === "string") result.kernelBlockId = record.kernelBlockId;
      if (typeof record.topic === "string") result.topic = record.topic;
      if (isStringArray(record.parentBlockIds)) result.parentBlockIds = [...record.parentBlockIds];
      if (isStringArray(record.directMessageIds)) result.directMessageIds = [...record.directMessageIds];
      if (isStringArray(record.effectiveMessageIds)) result.effectiveMessageIds = [...record.effectiveMessageIds];
      if (isStringArray(record.verifiedReadings)) result.verifiedReadings = [...record.verifiedReadings];
      return result;
    }
    return {};
  } catch {
    return {};
  }
}

// src/messages.ts
function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "image" || b.type === "file") {
      const placeholder = attachmentPlaceholder(b.type, b.attachment);
      if (placeholder !== null) parts.push(placeholder);
    } else if (Array.isArray(b.content)) {
      parts.push(extractText(b.content));
    }
  }
  return parts.join("\n");
}
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
function attachmentPlaceholder(type, attachment) {
  if (attachment === null || typeof attachment !== "object") return null;
  const a = attachment;
  const name = typeof a.name === "string" && a.name.length > 0 ? a.name : void 0;
  const size = typeof a.bytes === "number" && Number.isFinite(a.bytes) ? ` ${formatBytes(a.bytes)}` : "";
  if (type === "file") return `[file ${name ?? "attachment"}${size}]`;
  const mediaType = typeof a.mediaType === "string" && a.mediaType.length > 0 ? a.mediaType : "image";
  const dimensions = typeof a.width === "number" && typeof a.height === "number" ? ` ${a.width}x${a.height}` : "";
  return `[image ${mediaType}${name ? ` ${name}` : ""}${dimensions}${size}]`;
}
function toolCallsOf(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b.type === "tool-call");
}
function stringifyArgs(args) {
  if (!args) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}
function toolCallIdOfResultEvent(event) {
  if (event.type !== "tool/result") return null;
  const message = event.data.message;
  const block = Array.isArray(message?.content) ? message.content.find((candidate) => candidate?.type === "tool-result") : void 0;
  const id = message?.toolCallId ?? block?.toolCallId ?? message?.source?.callId;
  return typeof id === "string" ? id : null;
}
function buildToolCallIndex(events) {
  const index = /* @__PURE__ */ new Map();
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    const content = event.data.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const candidate = block;
      if (candidate !== null && typeof candidate === "object" && candidate.type === "tool-call" && typeof candidate.id === "string") {
        index.set(candidate.id, typeof candidate.name === "string" ? candidate.name : "");
      }
    }
  }
  return index;
}
var SUMMARY_FRAME_PREFIX = "[compress-folded summary \u2014 model or operator, not an auto/host fold, not user words; verify obligations; originals via recall.]";
var LEGACY_FRAME_PREFIXES = [
  // The second-person revision (2026-11-29, one day): true for a fold the model
  // initiated, false for every block `/acp-prune compress` wrote from an operator's
  // typed summary. Kept recognized so re-projecting one of those blocks never stacks
  // a second frame on the frame it was created with.
  "[Summary you wrote yourself via the compress tool \u2014 not an automatic fold, and not user words; verify obligations before relying on them. Originals via recall.]",
  "[Model-written summary \u2014 not user words; verify obligations before relying on them. Compressed \u2014 originals via recall.]",
  "[Model-written summary \u2014 not user words; re-verify any obligations before relying on them]"
];
function withSummaryFramePrefix(text) {
  if (text.startsWith(SUMMARY_FRAME_PREFIX)) return text;
  if (LEGACY_FRAME_PREFIXES.some((prefix) => text.startsWith(prefix))) return text;
  if (isEngineWrittenSummary(text)) return text;
  return `${SUMMARY_FRAME_PREFIX}
${text}`;
}
var ENGINE_SUMMARY_LEAD = "[engine-written summary \u2014 procedural fold";
var LEGACY_ENGINE_SUMMARY_LEAD = "[engine-written summary \u2014 context-overflow emergency compaction";
function isEngineWrittenSummary(text) {
  return text.startsWith(ENGINE_SUMMARY_LEAD) || text.startsWith(LEGACY_ENGINE_SUMMARY_LEAD);
}
function isEngineAuthoredSummary(text) {
  return isEngineWrittenSummary(text) || text.startsWith(SUMMARY_FRAME_PREFIX) || LEGACY_FRAME_PREFIXES.some((prefix) => text.startsWith(prefix));
}
function retireToolNamesInEngineText(text) {
  if (!isEngineWrittenSummary(text)) return text;
  return text.replace(/\b(?:search_context|decompress)\s+or\s+(?:search_context|decompress)\b/g, "recall").replace(/\b(?:search_context|decompress)\b/g, "recall");
}
var FOLD_CAUSE = {
  overflow: "the provider rejected the request as exceeding the context window",
  degrade: "the session kept growing past repeated reminders and nothing was folded, so the engine degraded the largest eligible span on its own",
  manual: "the user ran /compact, and this engine folds the largest eligible span itself instead of asking the model to write a summary"
};
function overflowMarkerSummary(hiddenCount, provenance, range, reason = "overflow") {
  const rangeLine = range === void 0 ? "" : ` Covered range: surface seqs ${range.startSeq}..${range.endSeq}. FIRST, before continuing any task: recall({ seq }) that range's user instructions and current task state \u2014 standing directives and user-supplied values (ids, paths, credentials) live there and are NOT in this note.`;
  const article = reason === "overflow" ? "an EMERGENCY fold" : "a procedural fold";
  const provenanceTag = reason === "overflow" ? "EMERGENCY PROVENANCE" : "FOLD PROVENANCE";
  return `${ENGINE_SUMMARY_LEAD} (${reason}): ${hiddenCount} surface message(s) hidden because ${FOLD_CAUSE[reason]}. This is ${article} written by the engine, not by the model \u2014 the note is minimal and replaces the originals' detail.${rangeLine} The originals are intact in the session log \u2014 use recall({ query }) to find them or recall({ blockId }) / recall({ seq }) to read them (see acp_status), or re-run the compress tool over this range to write a proper summary.${provenance === void 0 ? "" : " " + provenanceTag + ": " + provenance}]`;
}
function kernelBlockIdByCompactionId(events) {
  const map = /* @__PURE__ */ new Map();
  for (const event of events) {
    if (event.type !== "compaction/summary") continue;
    const data = event.data;
    const compactionId = typeof data.compactionId === "string" ? data.compactionId : null;
    if (compactionId === null) continue;
    const embedded = decodeAcpBlockLedger(data.rawOutput).kernelBlockId;
    const kernelBlockId = embedded ?? (typeof data.kernelBlockId === "string" ? data.kernelBlockId : null);
    if (kernelBlockId !== null && kernelBlockId !== void 0) map.set(compactionId, kernelBlockId);
  }
  return map;
}
function projectEvent(event, toolNames, kernelBlockIds) {
  switch (event.type) {
    case "user/message": {
      const raw = extractText(event.data.content);
      const text = isCheckpointNode(event) ? withSummaryFramePrefix(retireToolNamesInEngineText(raw)) : raw;
      if (text.length === 0) return [];
      const compactionId = isCheckpointNode(event) ? checkpointCompactionIdOf(event) : null;
      const summaryOfBlockId = compactionId === null ? void 0 : kernelBlockIds?.get(compactionId);
      return [{
        id: String(event.seq),
        role: "user",
        contentType: "text",
        text,
        ...summaryOfBlockId === void 0 ? {} : { summaryOfBlockId }
      }];
    }
    case "assistant/message": {
      const content = event.data.message?.content;
      const calls = toolCallsOf(content);
      const text = extractText(content);
      if (calls.length === 0) {
        return text.trim().length > 0 ? [{ id: String(event.seq), role: "assistant", contentType: "text", text }] : [];
      }
      if (calls.length === 1) {
        const call = calls[0];
        const argStr = stringifyArgs(call.arguments);
        const body = argStr && text ? `${text}
${argStr}` : argStr || text;
        return [{
          id: String(event.seq),
          role: "assistant",
          contentType: "tool-call",
          toolName: call.name ?? "",
          toolCallId: call.id ?? "",
          text: body
        }];
      }
      return calls.map((call) => ({
        id: `${event.seq}#${call.id ?? ""}`,
        role: "assistant",
        contentType: "tool-call",
        toolName: call.name ?? "",
        toolCallId: call.id ?? "",
        text: stringifyArgs(call.arguments) || text
      }));
    }
    case "tool/result": {
      const message = event.data.message;
      const text = extractText(message?.content);
      if (text.length === 0) return [];
      const key = toolCallIdOfResultEvent(event);
      return [{
        id: String(event.seq),
        role: "tool",
        contentType: "tool-result",
        toolName: toolNames?.get(key ?? "") ?? "",
        toolCallId: message?.toolCallId ?? key ?? "",
        text
      }];
    }
    default:
      return [];
  }
}
function eventsToCoreMessages(events, toolNames) {
  const index = toolNames ?? buildToolCallIndex(events);
  const out = [];
  let kernelBlockIds = null;
  for (const event of events) {
    if (kernelBlockIds === null && isCheckpointNode(event)) kernelBlockIds = kernelBlockIdByCompactionId(events);
    out.push(...projectEvent(event, index, kernelBlockIds ?? void 0));
  }
  return out;
}
function surfaceEventsOf(session) {
  return session.surface.nodes.map((seq) => eventAtOf(session, seq)).filter((event) => event !== void 0);
}
function allLogMessages(session) {
  return eventsToCoreMessages(sessionEventsOf(session));
}
function extractEventText(event) {
  switch (event.type) {
    case "user/message":
      return extractText(event.data.content);
    case "assistant/message":
      return extractText(event.data.message?.content);
    case "tool/result":
      return extractText(event.data.message?.content);
    default:
      return "";
  }
}
function countAttachmentBlocks(content) {
  const counts = { images: 0, files: 0 };
  countAttachments(content, counts);
  return counts;
}
function countAttachments(content, counts) {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type === "image") counts.images += 1;
    else if (b.type === "file") counts.files += 1;
    else if (Array.isArray(b.content)) countAttachments(b.content, counts);
  }
}
function attachmentsOfEvent(event) {
  return countAttachmentBlocks(contentBlocksOfEvent(event));
}
var SPILL_KEY = /^(?:stdout|stderr)?[Ss]pillPaths?$/;
var SPILL_PROSE_DIR = /^\/[^\s)\]"'`]*\/dsh-(?:spill|subprocess)-[^/\s)\]"'`…*]+\/[^\s)\]"'`…*]+$/;
function collectSpillProse(text, out) {
  for (const match of text.matchAll(/\[output truncated; full output: (\/[^\s)\]"'`]+)\]/g)) {
    if (SPILL_PROSE_DIR.test(match[1])) out.add(match[1]);
  }
  for (const match of text.matchAll(/\(Omitted \d+ bytes\. Full formatted result stored at: (\/[^\s()]+?\.(?:log|txt))[^)]*\)/g)) {
    const path = match[1];
    if (SPILL_PROSE_DIR.test(path)) out.add(path);
  }
}
var spillCache = /* @__PURE__ */ new WeakMap();
function spillPathsOfEvent(event) {
  const key = event;
  const cached = spillCache.get(key);
  if (cached !== void 0) return cached;
  const found = /* @__PURE__ */ new Set();
  collectSpillPaths(contentBlocksOfEvent(event), found, 0, event.type === "tool/result");
  const paths = Object.freeze([...found]);
  spillCache.set(key, paths);
  return paths;
}
function collectSpillPaths(node, out, depth, fromToolResult = false) {
  if (node === null || node === void 0 || depth > 6) return;
  if (typeof node === "string") {
    if (fromToolResult && node.includes("/dsh-")) collectSpillProse(node, out);
    if (!node.includes("pillPath")) return;
    const trimmed = node.trimStart();
    const isDocument = trimmed.startsWith("{") || /^\[\s*[{\[]/.test(trimmed);
    const brace = isDocument ? 0 : trimmed.indexOf("{");
    if (!isDocument) {
      const close = trimmed.lastIndexOf("}");
      if (brace < 0 || close <= brace) return;
      if (!/spillPaths?"\s*:/i.test(node)) return;
    }
    const candidate = isDocument ? trimmed : trimmed.slice(brace, trimmed.lastIndexOf("}") + 1);
    let parsed = null;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      parsed = null;
    }
    if (parsed !== null) {
      collectSpillPaths(parsed, out, depth + 1, fromToolResult);
      return;
    }
    const scan = isDocument ? trimmed : trimmed.slice(brace);
    for (const match of scan.matchAll(/"(?:stdout|stderr)?[Ss]pillPaths?"\s*:\s*"([^"\\]+)"/g)) {
      const value = match[1];
      if (value.startsWith("/")) out.add(value);
    }
    for (const match of scan.matchAll(/"(?:stdout|stderr)?[Ss]pillPaths"\s*:\s*\[([^\]]*)/g)) {
      for (const item of match[1].matchAll(/"(\/[^"\\]*)"/g)) out.add(item[1]);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectSpillPaths(item, out, depth + 1, fromToolResult);
    return;
  }
  if (typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (SPILL_KEY.test(key)) {
      if (typeof value === "string" && value !== "") out.add(value);
      else if (Array.isArray(value)) {
        for (const item of value) if (typeof item === "string" && item.startsWith("/")) out.add(item);
      } else collectSpillPaths(value, out, depth + 1, fromToolResult);
    } else collectSpillPaths(value, out, depth + 1, fromToolResult);
  }
}
function mediaBlocksOfEvent(event) {
  const blocks = [];
  collectMediaBlocks(contentBlocksOfEvent(event), blocks);
  return blocks;
}
function collectMediaBlocks(content, out) {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type === "image" || b.type === "file") out.push(block);
    else if (Array.isArray(b.content)) collectMediaBlocks(b.content, out);
  }
}
function contentBlocksOfEvent(event) {
  switch (event.type) {
    case "user/message":
      return event.data.content;
    case "assistant/message":
    case "tool/result":
      return event.data.message?.content;
    default:
      return void 0;
  }
}
function isCheckpointNode(event) {
  if (event.type !== "user/message") return false;
  const source = event.data.source;
  return source?.plugin === "compact" || source?.kind === "compact-checkpoint";
}
function checkpointCompactionIdOf(event) {
  if (!isCheckpointNode(event)) return null;
  const source = event.data.source;
  return typeof source?.compactionId === "string" ? source.compactionId : null;
}
var METADATA_PLUGINS = /* @__PURE__ */ new Set([
  "acp-nudge",
  // nudge echo (src/nudge.ts)
  "billion-context-dsh",
  // compress-pair replacement stub (src/region.ts)
  // The host's own per-step time notice, authored by dsh-time-context
  // (`const name = "time-context"`), so the legacy V3 wrapper and the V4
  // `plugin:time-context` spelling resolve here too. See EPHEMERAL_SNAPSHOT_KINDS
  // for why an injected host row is safe to fold.
  "time-context"
]);
var REAL_CONTENT_PLUGINS = /* @__PURE__ */ new Set([
  "@deepseek-ai/dsh-system-prompt",
  "user-approval",
  "tools-ptc"
]);
var REAL_CONTENT_KINDS = /* @__PURE__ */ new Set([
  "runtime-context",
  // dynamic-context snapshot (was '@deepseek-ai/dsh-system-prompt')
  "ptc-mode"
  // deferred tool context (was 'tools-ptc' / 'tools-code-mode')
]);
var EPHEMERAL_SNAPSHOT_KINDS = /* @__PURE__ */ new Set([
  "time-context",
  "tool-jobs",
  "model-selection",
  "repeat-tool-reminder"
]);
var AUDITED_RELAY_KINDS = /* @__PURE__ */ new Set([
  "subagent-report",
  "subagent-settled",
  // A message relayed in from another agent (`dsh-subagent` continuation
  // messages / `dsh-tool-session-control`): real content the model must keep,
  // but the sender is an agent, not the human — see `isRealUserTurn`.
  "agent-message"
]);
var AUDITED_USER_DELIVERY_KINDS = /* @__PURE__ */ new Set(["goal", "schedule"]);
var HOST_INSTRUCTION_KINDS = /* @__PURE__ */ new Set([
  "agent-instructions",
  // AGENTS.md injection (hook shape: {kind:'agent-instructions', form:'instructions'})
  "skill-catalog",
  // skill catalog (form:'catalog')
  // Host compaction summary row (DSH >= 0.1.7; was plugin 'dsh-compaction-basic').
  // That legacy name was never whitelisted, so its rows were barriers already —
  // the renamed spelling keeps exactly that treatment instead of silently
  // becoming foldable content (issue #169).
  "compact-basic"
]);
function sourcePluginOf(source) {
  if (source === void 0 || typeof source !== "object") return void 0;
  const kind = source.kind;
  if (kind === "plugin") {
    return typeof source.plugin === "string" && source.plugin.length > 0 ? source.plugin : void 0;
  }
  if (typeof kind === "string" && kind.startsWith("plugin:")) {
    const name = kind.slice("plugin:".length);
    return name.length > 0 ? name : void 0;
  }
  return void 0;
}
function isAcpNudgeRow(event) {
  if (event.type !== "user/message") return false;
  const source = event.data.source;
  if (!source) return false;
  return sourcePluginOf(source) === "acp-nudge";
}
function isAgentInstructionsRow(event) {
  if (event.type !== "user/message") return false;
  const source = event.data.source;
  if (!source) return false;
  return source.kind === "agent-instructions" || sourcePluginOf(source) === "agent-instructions";
}
function isSkillCatalogRow(event) {
  if (event.type !== "user/message") return false;
  const source = event.data.source;
  if (source?.kind === "skill-catalog") return true;
  if (sourcePluginOf(source) === "dsh-tool-skill") return true;
  return extractText(contentBlocksOfEvent(event)).includes("<available_skills>");
}
function classifySurfaceEvent(event) {
  if (isCheckpointNode(event)) return "checkpoint";
  const eventType = event.type;
  if (eventType === "developer/message") return "metadata";
  if (event.type !== "user/message") return "real";
  const source = event.data.source;
  if (!source) return isSkillCatalogRow(event) ? "instruction" : "real";
  const kind = source.kind;
  if (kind === "user") return isSkillCatalogRow(event) ? "instruction" : "real";
  const plugin = sourcePluginOf(source);
  if (kind === "plugin" || plugin !== void 0) {
    if (plugin !== void 0 && METADATA_PLUGINS.has(plugin)) return "metadata";
    if (plugin !== void 0 && REAL_CONTENT_PLUGINS.has(plugin)) return "real";
    return "instruction";
  }
  if (typeof kind !== "string") return isSkillCatalogRow(event) ? "instruction" : "real";
  if (HOST_INSTRUCTION_KINDS.has(kind)) return "instruction";
  if (EPHEMERAL_SNAPSHOT_KINDS.has(kind)) return "metadata";
  if (REAL_CONTENT_KINDS.has(kind) || AUDITED_RELAY_KINDS.has(kind) || AUDITED_USER_DELIVERY_KINDS.has(kind)) return "real";
  return "instruction";
}
function isRealUserTurn(event) {
  if (event.type !== "user/message") return false;
  if (classifySurfaceEvent(event) !== "real") return false;
  const source = event.data.source;
  const plugin = sourcePluginOf(source);
  if (plugin !== void 0 && REAL_CONTENT_PLUGINS.has(plugin)) return false;
  const kind = source?.kind;
  if (typeof kind === "string" && REAL_CONTENT_KINDS.has(kind)) return false;
  return !(typeof kind === "string" && AUDITED_RELAY_KINDS.has(kind));
}

// src/shared.ts
var COMPRESS_TOOL_NAME = "compress";
function textOutput() {
  return {
    schema: {
      type: "object",
      properties: { text: { type: "string" } },
      additionalProperties: false
    },
    render: (_args, value) => [{ type: "text", text: value.text }]
  };
}
function requireAgent(exec) {
  if (exec.agent === void 0) {
    throw new Error("billion-context-dsh: tool requires an agent execution context");
  }
  return exec.agent;
}
async function resolveEffectiveWindow(env, agent) {
  return env.windowFor === void 0 ? { limit: env.modelContextLimit, source: "explicit" } : await env.windowFor(agent);
}
function guardedRowsInSpan(guarded, shadowed) {
  const inSpan = new Set(shadowed);
  return [...guarded].filter((seq) => inSpan.has(seq)).sort((a, b) => a - b);
}
function splitAroundProtected(shadowed, hits) {
  const blocked = new Set(hits);
  const pieces = [];
  let current = [];
  for (const seq of shadowed) {
    if (blocked.has(seq)) {
      if (current.length > 0) pieces.push(current);
      current = [];
      continue;
    }
    current.push(seq);
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
}
function splitPiecePosition(shadowedSpan, protectedSeqs, piece) {
  const blocked = new Set(protectedSeqs);
  const hitPositions = shadowedSpan.map((seq, index) => blocked.has(seq) ? index : -1).filter((index) => index >= 0);
  const first = shadowedSpan.indexOf(piece[0]);
  const last = shadowedSpan.indexOf(piece[piece.length - 1]);
  const pronoun = hitPositions.length === 1 ? "it" : "them";
  if (hitPositions.length === 0 || first < hitPositions[0]) return `BEFORE ${pronoun}`;
  if (last > hitPositions[hitPositions.length - 1]) return `AFTER ${pronoun}`;
  const preceding = hitPositions.filter((index) => index < first).length;
  return `between protected rows ${preceding} and ${preceding + 1}`;
}
function splitCoverageLine(index, total, spanStart, spanEnd, protectedCount, where) {
  const rows = `${protectedCount} protected row${protectedCount === 1 ? "" : "s"}`;
  return `[split ${index}/${total} of seqs ${spanStart}..${spanEnd} around ${rows} \u2014 the note below covers the WHOLE span; this block holds only the part ${where}]
`;
}
function liveCarrierRejectionNote(start, end, carriers) {
  const list = carriers.map((carrier) => `seq ${carrier.seq} (${carrier.kernelBlockId})`).join(", ");
  const first = carriers[0];
  const last = carriers[carriers.length - 1];
  return `  seqs ${start}..${end} rejected \u2014 checkpoint ${list} carries the visible summary of a still-active block, and a plain seq range never supersedes one. Distill it with the block ids instead (compress({ content: [{ startSeq: "${first.kernelBlockId}", endSeq: "${last.kernelBlockId}", summary }] })), or cut the span around those seqs.`;
}
function protectedRowRejectionNote(start, end, hits, shadowed, session) {
  const preview = hits.slice(0, 4).join(", ");
  const more = hits.length > 4 ? ` +${hits.length - 4} more` : "";
  const first = shadowed.indexOf(hits[0]);
  const last = shadowed.indexOf(hits[hits.length - 1]);
  const before = first > 0 ? shadowed.slice(0, first) : [];
  const after = last >= 0 && last < shadowed.length - 1 ? shadowed.slice(last + 1) : [];
  const slices = [before, after].filter((slice) => slice.length > 0).map((slice) => `${slice[0]}..${slice[slice.length - 1]}`);
  const recovery = slices.length === 0 ? "no part of this span is compressible \u2014 every row in it is protected content that must stay live, so there is nothing to fold here; pick an OLDER span instead (acp_status lists the live ranges)" : `the compressible part of this span is seq ${slices.join(" and ")} \u2014 the engine cuts around those rows automatically now, so re-sending this same range folds that part with no hand cut`;
  let hasInstructions = false;
  let hasCatalog = false;
  let hasUserTurn = false;
  if (session !== void 0) {
    for (const seq of hits) {
      const event = eventAtOf(session, seq);
      if (event === void 0) continue;
      if (!hasInstructions && isAgentInstructionsRow(event)) hasInstructions = true;
      if (!hasCatalog && isSkillCatalogRow(event)) hasCatalog = true;
      if (!hasUserTurn && isRealUserTurn(event)) hasUserTurn = true;
      if (hasInstructions && hasCatalog && hasUserTurn) break;
    }
  }
  const reasons = [];
  if (session === void 0) {
    reasons.push("the host re-injects the newest AGENTS.md copy the moment it leaves the surface, so compressing it reclaims nothing");
  } else if (!hasInstructions && !hasCatalog && !hasUserTurn) {
    reasons.push("these rows must stay visible on the surface");
  } else {
    if (hasInstructions) {
      reasons.push("the host re-injects the newest AGENTS.md copy the moment it leaves the surface, so compressing it reclaims nothing");
    }
    if (hasCatalog) {
      reasons.push("a folded skill catalog is never re-sent \u2014 its resend gate is the catalog digest, which folding cannot change");
    }
    if (hasUserTurn) {
      reasons.push("the active user message must stay live to preserve conversation intent");
    }
  }
  const userOnly = hasUserTurn && !hasInstructions && !hasCatalog;
  const rowLabel = hasUserTurn ? "CURRENT guarded row(s)" : "CURRENT injected instruction row(s)";
  const staleCopyTail = userOnly ? "" : " (older/stale copies of the same channel are fine to compress)";
  return `  seqs ${start}..${end} rejected \u2014 the span covers ${hits.length} ${rowLabel} (seq ${preview}${more}); ${reasons.join("; ")} \u2014 ${recovery}${staleCopyTail}`;
}
function edgeRefForSeq(session, byRaw, seq, role, oppositeSeq) {
  const nodes = session.surface.nodes;
  let index = -1;
  let oppositeIndex = -1;
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i] === seq) index = i;
    if (nodes[i] === oppositeSeq) oppositeIndex = i;
  }
  if (index < 0 || oppositeIndex < 0) return void 0;
  const direct = anchorRefForNode(session, byRaw, seq, role);
  if (direct !== void 0) return direct;
  const step = role === "start" ? 1 : -1;
  for (let i = index + step; i !== oppositeIndex + step; i += step) {
    const ref = anchorRefForNode(session, byRaw, nodes[i], role);
    if (ref !== void 0) return ref;
  }
  return void 0;
}
function anchorRefForNode(session, byRaw, seq, role) {
  const direct = byRaw[String(seq)];
  if (direct !== void 0) return direct;
  const event = eventAtOf(session, seq);
  if (event?.type !== "assistant/message") return void 0;
  const content = event.data.message?.content;
  const ids = toolCallsOf(content).map((call) => call.id ?? "");
  if (ids.length < 2) return void 0;
  const ordered = role === "start" ? ids : [...ids].reverse();
  for (const id of ordered) {
    const ref = byRaw[`${seq}#${id}`];
    if (ref !== void 0) return ref;
  }
  return void 0;
}

// src/host-tokens.ts
import { deriveEventMessage } from "@deepseek-ai/dsh-session";
import { estimateMessage, estimateStructuralBlock } from "@deepseek-ai/dsh-token-meter/estimate";
function stringifyToolArguments(value) {
  if (value === void 0) return "";
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? json : String(value);
  } catch {
    return String(value);
  }
}
function estimateMessageFinite(message) {
  const blocks = message.content;
  if (!Array.isArray(blocks)) {
    const flat = estimateMessage(message);
    return Number.isFinite(flat) ? flat : 0;
  }
  let normalized = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block?.type !== "tool-call" || typeof block.arguments === "string") continue;
    normalized ??= [...blocks];
    normalized[i] = { ...blocks[i], arguments: stringifyToolArguments(block.arguments) };
  }
  const priced = normalized === null ? estimateMessage(message) : estimateMessage({ ...message, content: normalized });
  return Number.isFinite(priced) ? priced : 0;
}
function hostPriceEvent(event) {
  const message = deriveEventMessage(event);
  return message === null ? 0 : estimateMessageFinite(message);
}
function shadowedHostTokens(session, seqs) {
  let total = 0;
  for (const seq of seqs) {
    const event = eventAtOf(session, seq);
    if (event !== void 0) total += hostPriceEvent(event);
  }
  return total;
}
function hostMediaStructuralPrice(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let tokens = 0;
  for (const block of blocks) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type === "image" || b.type === "file") {
      tokens += estimateStructuralBlock(block);
    } else if (Array.isArray(b.content)) {
      tokens += hostMediaStructuralPrice(b.content);
    }
  }
  return tokens;
}
function mediaPriceViaMeter(session, ctx) {
  const prices = /* @__PURE__ */ new Map();
  try {
    const meter = ctx?.get?.("tokenMeter");
    if (meter?.measure === void 0) return prices;
    for (const node of meter.measure(session).nodes) {
      const heuristic = node.heuristicTokens ?? node.tokens;
      const routed = node.tokens - heuristic;
      if (routed > 0) prices.set(node.seq, routed);
    }
  } catch {
  }
  return prices;
}
function shadowedTokensViaMeter(session, seqs, ctx) {
  try {
    const meter = ctx?.get?.("tokenMeter");
    if (meter?.measure !== void 0) {
      const bySeq = new Map(meter.measure(session).nodes.map((node) => [node.seq, node.heuristicTokens ?? node.tokens]));
      let total = 0;
      let missing = false;
      for (const seq of seqs) {
        const tokens = bySeq.get(seq);
        if (tokens === void 0 || !Number.isFinite(tokens)) {
          missing = true;
          break;
        }
        total += tokens;
      }
      if (!missing && Number.isFinite(total)) return total;
    }
  } catch {
  }
  return shadowedHostTokens(session, seqs);
}

// src/usage.ts
function providerUsage(agent) {
  const projections = agent.ctx?.get?.("sessionProjections");
  const raw = projections?.snapshot?.(agent.session)?.values?.tokenUsage;
  if (raw === void 0 || typeof raw.uncachedInputTokens !== "number") return void 0;
  return {
    uncachedInputTokens: raw.uncachedInputTokens ?? 0,
    cacheReadTokens: raw.cacheReadTokens ?? 0,
    cacheWriteTokens: raw.cacheWriteTokens ?? 0,
    outputTokens: raw.outputTokens ?? 0
  };
}
function totalRequestInput(usage) {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}
var peakCache = /* @__PURE__ */ new WeakMap();
function peakRequestInput(session) {
  const events = session.snapshotEvents();
  const asKey = events;
  const cached = peakCache.get(asKey);
  if (cached !== void 0 && cached.len === events.length) return cached.peak;
  let peak = 0;
  for (const event of events) {
    if (event.type !== "assistant/message" && event.type !== "assistant/attempt") continue;
    const usage = event.data.usage;
    if (usage === void 0) continue;
    const total = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (total > peak) peak = total;
  }
  peakCache.set(asKey, { len: events.length, peak });
  return peak;
}
function lastRequestInput(session) {
  return lastRequestUsage(session)?.tokens ?? 0;
}
function lastRequestUsage(session) {
  const events = surfaceEventsOf(session);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "assistant/message" && event.type !== "assistant/attempt") continue;
    const usage = event.data.usage;
    if (usage === void 0) continue;
    return {
      tokens: (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      seq: event.seq
    };
  }
  return void 0;
}
var requestPairs = /* @__PURE__ */ new WeakMap();
var MAX_TOKENIZER_INFLATION = 2;
var MIN_TOKENIZER_INFLATION = 1.05;
var DEFAULT_OVERFLOW_INFLATION = 1.15;
var surfaceAtPrevStep = /* @__PURE__ */ new WeakMap();
var lastPaired = /* @__PURE__ */ new WeakMap();
function lastRecordedSeq(session) {
  const nodes = session.surface.nodes;
  const surfaceTail = nodes.length > 0 ? nodes[nodes.length - 1] : 0;
  const events = session.snapshotEvents();
  const logTail = events.length > 0 ? events[events.length - 1].seq : 0;
  return Math.max(surfaceTail, logTail);
}
function calibrateRequestPair(session, billed, billedSeq, surfaceNow) {
  const previous = surfaceAtPrevStep.get(session);
  if (previous !== void 0 && billed > 0 && billedSeq > previous.seq) {
    const seen = lastPaired.get(session);
    if (seen === void 0 || seen.billed !== billed || seen.anchorSeq !== previous.seq) {
      recordRequestPair(session, billed, previous.tokens);
      lastPaired.set(session, { billed, anchorSeq: previous.seq });
    }
  }
  if (surfaceNow > 0) {
    surfaceAtPrevStep.set(session, { tokens: surfaceNow, seq: lastRecordedSeq(session) });
  }
}
function setCalibrationAnchor(session, surface) {
  if (surface <= 0) return;
  surfaceAtPrevStep.set(session, { tokens: surface, seq: lastRecordedSeq(session) });
}
var calibrationRoute = /* @__PURE__ */ new WeakMap();
function setCalibrationRoute(session, routeKey) {
  const previous = calibrationRoute.get(session);
  if (previous === routeKey) return;
  calibrationRoute.set(session, routeKey);
  if (previous === void 0) return;
  requestPairs.delete(session);
  surfaceAtPrevStep.delete(session);
  lastPaired.delete(session);
  lastFoldBill.delete(session);
  supersededFoldBill.delete(session);
  pendingFoldQuote.delete(session);
}
function recordRequestPair(session, billed, surface) {
  if (billed <= 0 || surface <= 0) return;
  requestPairs.set(session, { billed, surface });
}
function pairedInflation(session) {
  const pair = requestPairs.get(session);
  if (pair === void 0) return void 0;
  return Math.min(MAX_TOKENIZER_INFLATION, Math.max(MIN_TOKENIZER_INFLATION, pair.billed / pair.surface));
}
var pendingFoldQuote = /* @__PURE__ */ new WeakMap();
var lastFoldBill = /* @__PURE__ */ new WeakMap();
var supersededFoldBill = /* @__PURE__ */ new WeakMap();
function recordPendingFoldQuote(session, quote) {
  if (quote <= 0) return;
  const previous = lastFoldBill.get(session);
  if (previous !== void 0 && previous.cached === 0) supersededFoldBill.set(session, true);
  pendingFoldQuote.set(session, { quote, foldSeq: lastRecordedSeq(session) });
}
function lastRequestBreakdown(session) {
  const events = surfaceEventsOf(session);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "assistant/message" && event.type !== "assistant/attempt") continue;
    const usage = event.data.usage;
    if (usage === void 0) continue;
    const uncached = usage.inputTokens ?? 0;
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    return { uncached, cached, prompt: uncached + cached, seq: event.seq };
  }
  return void 0;
}
function foldAwaitingBill(session) {
  return pendingFoldQuote.get(session) !== void 0;
}
function billPredatesLatestRewrite(session) {
  const usage = lastRequestUsage(session);
  if (usage === void 0) return false;
  const events = surfaceEventsOf(session);
  let latestRewriteSeq = -1;
  for (const event of events) {
    if (!isCheckpointNode(event)) continue;
    if (event.seq > latestRewriteSeq) latestRewriteSeq = event.seq;
  }
  return latestRewriteSeq > usage.seq;
}
function recordFoldOutcome(session, billedSeq, breakdown) {
  const pending = pendingFoldQuote.get(session);
  if (pending === void 0 || breakdown.prompt <= 0 || billedSeq <= pending.foldSeq) return;
  pendingFoldQuote.delete(session);
  supersededFoldBill.delete(session);
  lastFoldBill.set(session, { quote: pending.quote, billed: breakdown.uncached, cached: breakdown.cached, prompt: breakdown.prompt });
}
function foldBillPhrase(session, quoteBilled) {
  const bill = lastFoldBill.get(session);
  if (bill === void 0) return "";
  const shown = (n) => n.toLocaleString("en-US");
  const quoteShown = quoteBilled === void 0 ? bill.quote : quoteBilled(bill.quote);
  const superseded = supersededFoldBill.get(session) === true;
  const head = superseded ? "An earlier fold" : "The previous fold";
  const tail = bill.cached === 0 ? superseded ? ` with NOTHING reused \u2014 historical note only: that bill described the surface BEFORE the fold quoted below (it re-read its whole prompt, likely a changed request head), so it does not predict this fold's price.` : ` with NOTHING reused \u2014 that request re-read its whole prompt, so its bill is not the fold's.` : ` (its request reused ~${shown(bill.cached)}t).`;
  return ` ${head} was quoted ~${shown(quoteShown)}t and its next request billed ~${shown(bill.billed)}t${tail}`;
}
function lastFoldBillOf(session) {
  return lastFoldBill.get(session);
}
function billedRatioOf(session) {
  return pairedInflation(session) ?? 1;
}
function displayInflation(session) {
  const pair = requestPairs.get(session);
  if (pair === void 0) return void 0;
  return Math.min(MAX_TOKENIZER_INFLATION, pair.billed / pair.surface);
}
function caliberNameOf(ratio2) {
  return ratio2 === void 0 ? "local-est" : `provider-est (x${ratio2.toFixed(2)})`;
}
function billedTokens(tokens, ratio2) {
  return Math.round(tokens * ratio2);
}
function requestOverhead(session) {
  const pair = requestPairs.get(session);
  if (pair === void 0) return 0;
  return Math.max(0, pair.billed - pair.surface);
}
var compressBaselines = /* @__PURE__ */ new WeakMap();
function recordCompressCost(session, usage) {
  if (usage === void 0) return;
  const previous = compressBaselines.get(session);
  compressBaselines.set(session, { uncached: usage.uncachedInputTokens, count: (previous?.count ?? 0) + 1 });
}
function costSinceLastCompress(session, usage) {
  const baseline = compressBaselines.get(session);
  if (baseline === void 0 || usage === void 0) return null;
  return { delta: Math.max(0, usage.uncachedInputTokens - baseline.uncached), count: baseline.count };
}

// src/region.ts
function findOpenTurn(events) {
  let open = null;
  for (const event of events) {
    if (event.type === "turn/start") open = event.data.turn;
    else if (event.type === "turn/end" && event.data.turn === open) open = null;
  }
  return open;
}
function assertNoActiveCompaction(events) {
  let active = false;
  for (const event of events) {
    if (event.type === "compaction/start") active = true;
    else if (event.type === "compaction/end") active = false;
  }
  if (active) {
    console.warn("billion-context-dsh: clearing stale compaction flag \u2014 found a compaction/start with no matching compaction/end");
  }
}
function anchorsRangeEdge(session, seq) {
  const event = eventAtOf(session, seq);
  if (event === void 0) return false;
  if (isSystemNode(event)) return false;
  switch (event.type) {
    case "user/message":
      return extractEventText(event).trim().length > 0;
    case "assistant/message": {
      const content = event.data.message?.content;
      return toolCallsOf(content).length > 0 || extractText(content).trim().length > 0;
    }
    case "tool/result":
      return true;
    default:
      return false;
  }
}
var AlreadyCompressedRangeError = class extends Error {
  constructor(start, end, coveringBlockIds2) {
    super(
      `billion-context-dsh: seq ${start}..${end} already compressed \u2014 no live content remains in that span`
    );
    this.start = start;
    this.end = end;
    this.coveringBlockIds = coveringBlockIds2;
    this.name = "AlreadyCompressedRangeError";
  }
  start;
  end;
  coveringBlockIds;
};
function recoverStaleRange(session, start, end) {
  if (eventAtOf(session, start) === void 0 || eventAtOf(session, end) === void 0) {
    const failedEdge = eventAtOf(session, start) === void 0 ? start : end;
    return { kind: "unresolvable", failedEdge };
  }
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const plain = session.surface.nodes.filter((seq) => seq >= lo && seq <= hi).filter((seq) => {
    const event = eventAtOf(session, seq);
    return !isCheckpointNode(event) && !isSystemNode(event);
  });
  if (plain.length === 0) {
    const coveringBlockIds2 = rebuildBlockLedger(sessionEventsOf(session)).filter((entry) => entry.shadowedSeqs.some((seq) => seq >= lo && seq <= hi)).map((entry) => entry.blockId);
    return { kind: "already-compressed", coveringBlockIds: coveringBlockIds2 };
  }
  return { kind: "ok", start: plain[0], end: plain[plain.length - 1] };
}
function resolveSurfaceRange(session, start, end) {
  const nodes = session.surface.nodes;
  let requestedStartIdx = nodes.indexOf(start);
  let requestedEndIdx = nodes.indexOf(end);
  let recovered = false;
  if (requestedStartIdx < 0 || requestedEndIdx < 0) {
    const stale = recoverStaleRange(session, start, end);
    if (stale.kind === "unresolvable") {
      throw new Error(
        `billion-context-dsh: seq ${start}..${end} not in the current surface \u2014 edge seq ${stale.failedEdge} is not in this session's log. Surface seqs are sparse message nodes (only user/message, assistant/message, tool/result events); consult acp_status for the current surface range`
      );
    }
    if (stale.kind === "already-compressed") {
      throw new AlreadyCompressedRangeError(start, end, stale.coveringBlockIds);
    }
    start = stale.start;
    end = stale.end;
    recovered = true;
    requestedStartIdx = nodes.indexOf(start);
    requestedEndIdx = nodes.indexOf(end);
    if (requestedStartIdx < 0 || requestedEndIdx < 0) {
      throw new Error(
        `billion-context-dsh: seq ${start}..${end} not in the current surface \u2014 consult acp_status for the current surface range`
      );
    }
  }
  if (requestedStartIdx > requestedEndIdx) {
    throw new Error(`billion-context-dsh: reversed range ${start}..${end}`);
  }
  const cleanBefore = (index) => {
    const node = nodes[index];
    const event = eventAtOf(session, node);
    if (event === void 0 || isSystemNode(event)) return false;
    if (!toolPairingBalancedBefore(session, node)) return false;
    return anchorsRangeEdge(session, node);
  };
  const cleanAfter = (index) => {
    const node = nodes[index];
    const event = eventAtOf(session, node);
    if (event === void 0 || isSystemNode(event)) return false;
    if (!toolPairingBalancedAfter(session, node)) return false;
    return anchorsRangeEdge(session, node);
  };
  let startIdx = requestedStartIdx;
  let endIdx = requestedEndIdx;
  while (startIdx <= endIdx && !cleanBefore(startIdx)) {
    startIdx += 1;
  }
  while (endIdx >= startIdx && !cleanAfter(endIdx)) {
    endIdx -= 1;
  }
  if (startIdx <= endIdx) {
    return recovered ? { start: nodes[startIdx], end: nodes[endIdx], recovered: true } : { start: nodes[startIdx], end: nodes[endIdx] };
  }
  if (recovered) {
    throw new Error(
      `billion-context-dsh: no tool-pairing-balanced live remainder around seq ${start}..${end} \u2014 narrow the range or consult acp_status for the current surface`
    );
  }
  startIdx = requestedStartIdx;
  endIdx = requestedEndIdx;
  while (startIdx > 0 && !cleanBefore(startIdx)) {
    startIdx -= 1;
  }
  while (endIdx < nodes.length - 1 && !cleanAfter(endIdx)) {
    endIdx += 1;
  }
  if (cleanBefore(startIdx) && cleanAfter(endIdx)) {
    return { start: nodes[startIdx], end: nodes[endIdx] };
  }
  throw new Error(
    `billion-context-dsh: no tool-pairing-balanced range around seq ${start}..${end} \u2014 narrow the range or consult acp_status for the current surface`
  );
}
function shadowedSeqsOf(session, start, end) {
  const nodes = session.surface.nodes;
  const startIdx = nodes.indexOf(start);
  const endIdx = nodes.indexOf(end);
  if (startIdx === -1 || endIdx === -1) return [];
  return nodes.slice(startIdx, endIdx + 1);
}
function spanEnvelope(seqs) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const seq of seqs) {
    if (seq < lo) lo = seq;
    if (seq > hi) hi = seq;
  }
  return lo === Infinity ? void 0 : { lo, hi };
}
function isExactSurfaceSpan(session, start, end, declared) {
  if (session.surface.nodes.indexOf(start) > session.surface.nodes.indexOf(end)) return false;
  const nodes = session.surface.nodes;
  const startIdx = nodes.indexOf(start);
  const endIdx = nodes.indexOf(end);
  if (startIdx < 0 || endIdx < startIdx) return false;
  const slice = nodes.slice(startIdx, endIdx + 1);
  return slice.length === declared.length && slice.every((seq, index) => Number(seq) === declared[index]);
}
function readCompactionSummary(event) {
  return event.data;
}
function prefixSummaryBlocks(blocks) {
  let done = false;
  return blocks.map((block) => {
    if (done || block.type !== "text") return block;
    done = true;
    const textBlock = block;
    return { ...textBlock, text: withSummaryFramePrefix(textBlock.text) };
  });
}
function checkpointSourceFor(session, compactionId, sourceCommandId) {
  const source = compactCheckpointSource(compactionId, sourceCommandId);
  const shape = source;
  if (shape.kind !== "plugin" || shape.plugin !== "compact") return source;
  if (Number(session.header.version) < 4) return source;
  const { compactionId: id, sourceCommandId: commandId } = source;
  return Object.freeze({
    kind: "compact-checkpoint",
    compactionId: id,
    ...commandId === void 0 ? {} : { sourceCommandId: commandId }
  });
}
function runCompactionTransaction(session, input) {
  assertNoActiveCompaction(sessionEventsOf(session));
  const turn = findOpenTurn(sessionEventsOf(session));
  const compactionId = CompactionId(randomUUID());
  const seqs = [];
  if (session.surface.nodes.indexOf(input.start) > session.surface.nodes.indexOf(input.end)) {
    throw new Error(`billion-context-dsh: reversed range ${input.start}..${input.end}`);
  }
  if (eventAtOf(session, input.start) === void 0 || eventAtOf(session, input.end) === void 0) {
    const failedEdge = eventAtOf(session, input.start) === void 0 ? input.start : input.end;
    throw new Error(
      `billion-context-dsh: seq ${input.start}..${input.end} not in the current surface \u2014 edge seq ${failedEdge} is not in this session's log. Surface seqs are sparse message nodes (only user/message, assistant/message, tool/result events); consult acp_status for the current surface range`
    );
  }
  if (!isExactSurfaceSpan(session, input.start, input.end, input.shadowedSeqs)) {
    throw new Error(
      `billion-context-dsh: seq ${input.start}..${input.end} is not an exact current surface span \u2014 its edges are no longer on the surface or the declared shadowedSeqs do not match the live slice. Nothing was written; consult acp_status for the current surface range`
    );
  }
  try {
    seqs.push(session.append([["compaction/start", { compactionId, turn }]])[0].seq);
    const ledgerPayload = {
      tier: input.tier ?? 1,
      ...input.kernelBlockId === void 0 ? {} : { kernelBlockId: input.kernelBlockId },
      ...input.topic === void 0 ? {} : { topic: input.topic },
      ...input.parentBlockIds === void 0 || input.parentBlockIds.length === 0 ? {} : { parentBlockIds: [...input.parentBlockIds] },
      ...input.directMessageIds === void 0 ? {} : { directMessageIds: [...input.directMessageIds] },
      ...input.effectiveMessageIds === void 0 ? {} : { effectiveMessageIds: [...input.effectiveMessageIds] },
      ...input.verifiedReadings === void 0 || input.verifiedReadings.length === 0 ? {} : { verifiedReadings: [...input.verifiedReadings] }
    };
    const framedSummary = prefixSummaryBlocks(input.summary);
    seqs.push(session.append([["compaction/summary", {
      compactionId,
      summary: framedSummary,
      shadowedRange: { start: input.start, end: input.end },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount: input.shadowedTokenCount,
      provider: input.provider,
      model: input.model,
      rawOutput: encodeAcpBlockLedger(ledgerPayload)
    }]])[0].seq);
    const message = createUserMessage({
      content: framedSummary,
      // Normalized for v4 writers when the resolved dsh-compaction copy still
      // emits the retired wrapper shape (issue #181); verbatim otherwise.
      source: checkpointSourceFor(session, compactionId, input.sourceCommandId)
    });
    seqs.push(session.append([["user/message", message, {
      surfaceOp: { op: "replace", startSeq: input.start, endSeq: input.end },
      sourceEventSeqs: [...input.shadowedSeqs]
    }]])[0].seq);
    seqs.push(session.append([["compaction/end", { compactionId, turn }]])[0].seq);
  } catch (error) {
    try {
      session.append([["compaction/end", { compactionId, turn }]]);
    } catch (compensateError) {
      console.warn("billion-context-dsh: failed to write a compensating compaction/end", compensateError);
    }
    throw error;
  }
  return { compactionId, seqs };
}
function summarySeqIndex(events) {
  const index = /* @__PURE__ */ new Map();
  for (const event of events) {
    if (event.type !== "user/message") continue;
    const compactionId = checkpointCompactionIdOf(event);
    if (compactionId !== null && !index.has(compactionId)) index.set(compactionId, event.seq);
  }
  return index;
}
var blockLedgerCache = /* @__PURE__ */ new WeakMap();
function rebuildBlockLedger(events) {
  const cached = blockLedgerCache.get(events);
  if (cached !== void 0 && cached.len === events.length) return cached.ledger;
  const summarySeqs = summarySeqIndex(events);
  const ledger = [];
  for (const event of events) {
    if (event.type !== "compaction/summary") continue;
    const data = readCompactionSummary(event);
    let shadowedTokenCount = data.shadowedTokenCount;
    if (shadowedTokenCount === 0) {
      shadowedTokenCount = 0;
      for (const seq of data.shadowedSeqs) {
        const original = events[seq];
        if (original !== void 0) shadowedTokenCount += defaultCountTokens(extractEventText(original));
      }
    }
    const embedded = decodeAcpBlockLedger(data.rawOutput);
    const tier = embedded.tier ?? (data.tier === 2 || data.tier === 3 ? data.tier : 1);
    const parentBlockIds = embedded.parentBlockIds ? [...embedded.parentBlockIds] : Array.isArray(data.parentBlockIds) ? [...data.parentBlockIds] : [];
    const directMessageIds = embedded.directMessageIds ? [...embedded.directMessageIds] : Array.isArray(data.directMessageIds) ? [...data.directMessageIds] : void 0;
    const effectiveMessageIds = embedded.effectiveMessageIds ? [...embedded.effectiveMessageIds] : Array.isArray(data.effectiveMessageIds) ? [...data.effectiveMessageIds] : void 0;
    const topic = embedded.topic ?? (typeof data.topic === "string" ? data.topic : void 0);
    const kernelBlockId = embedded.kernelBlockId ?? (typeof data.kernelBlockId === "string" ? data.kernelBlockId : void 0);
    const verifiedReadings = embedded.verifiedReadings ? [...embedded.verifiedReadings] : Array.isArray(data.verifiedReadings) ? [...data.verifiedReadings] : void 0;
    const summaryText = retireToolNamesInEngineText(extractText(data.summary));
    const native = kernelBlockId === void 0 && !isEngineAuthoredSummary(summaryText) && (data.llmStreamCall !== void 0 || data.usage !== void 0);
    const summarySeq = summarySeqs.get(data.compactionId) ?? null;
    ledger.push({
      blockId: data.compactionId,
      summary: summaryText,
      ...topic === void 0 ? {} : { topic },
      shadowedSeqs: [...data.shadowedSeqs],
      shadowedTokenCount,
      tier,
      parentBlockIds,
      ...kernelBlockId === void 0 ? {} : { kernelBlockId },
      ...summarySeq === null ? {} : { summarySeq },
      ...directMessageIds === void 0 ? {} : { directMessageIds },
      ...effectiveMessageIds === void 0 ? {} : { effectiveMessageIds },
      ...verifiedReadings === void 0 ? {} : { verifiedReadings },
      ...native ? { native: true } : {},
      createdAt: event.time
    });
  }
  blockLedgerCache.set(events, { len: events.length, ledger });
  return ledger;
}
var TOOL_NAME_LIMIT = 5;
var KV_BLOCK_TOKENS = 16384;
var DEFAULT_FOLD_FLOOR_PCT = 0.15;
var MIN_CONDENSE_SPAN_TOKENS = Math.ceil(900 / 0.35);
function belowSurfaceFloor(totalTokens, liveAfterTokens, floor) {
  return floor !== void 0 && floor > 0 && totalTokens > floor && liveAfterTokens < floor;
}
function belowSurfaceFloorFor(session, totalLocal, liveAfterLocal, floor) {
  if (floor === void 0 || floor <= 0) return false;
  const ratio2 = billedRatioOf(session);
  const floorLocal = ratio2 > 0 ? Math.round(floor / ratio2) : floor;
  return belowSurfaceFloor(totalLocal, liveAfterLocal, floorLocal);
}
function foldSpanPricing(session, startSeq, endSeq, pricing, noteTokens = 0) {
  const nodes = session.surface.nodes;
  const suffix = surfaceSuffixTokens(session);
  const wsSuffix = workingSetSuffixTokens(session);
  const total = suffix[0] ?? 0;
  const workingSetTotal = wsSuffix[0] ?? 0;
  const from = nodes.indexOf(startSeq);
  const to = nodes.indexOf(endSeq);
  if (from < 0 || to < from) {
    return {
      spanTokens: 0,
      liveAfterTokens: total,
      belowFloor: false,
      foldCostTokens: 0,
      reinjectTokens: 0,
      netSavingTokens: 0,
      paybackRequests: Number.POSITIVE_INFINITY,
      workingSetTokens: workingSetTotal,
      workingSetTotal
    };
  }
  const spanTokens = Math.max(0, total - (suffix[to + 1] ?? 0) + (suffix[from] - total));
  const reinjectTokens = reinjectWithin(session, from, to);
  const liveAfterTokens = Math.max(0, total - spanTokens + reinjectTokens + noteTokens);
  const foldedReal = Math.max(0, (wsSuffix[from] ?? 0) - (wsSuffix[to + 1] ?? 0));
  const workingSetTokens = Math.max(0, workingSetTotal - foldedReal);
  const floor = pricing?.floorTokens;
  const foldCostTokens = (suffix[to + 1] ?? 0) + reinjectTokens;
  const netSavingTokens = Math.max(0, spanTokens - reinjectTokens);
  return {
    spanTokens,
    liveAfterTokens,
    // The floor is judged on the CAPACITY figure — the same quantity the range rows
    // and the fold plan are priced with. `workingSetTokens` stays on the record as a
    // diagnostic of how much of that is real conversation; it gates nothing.
    belowFloor: belowSurfaceFloorFor(session, total, liveAfterTokens, floor),
    foldCostTokens,
    reinjectTokens,
    netSavingTokens,
    paybackRequests: netSavingTokens > 0 ? foldCostTokens / netSavingTokens : Number.POSITIVE_INFINITY,
    workingSetTokens,
    workingSetTotal
  };
}
function foldBatchSnapshot(session, mediaPriceOf) {
  const nodes = [...session.surface.nodes];
  const suffix = [...surfaceSuffixTokens(session, mediaPriceOf)];
  return { nodes, suffix, total: suffix[0] ?? 0 };
}
function foldBatchCost(snapshot, spans, reinjectTokens) {
  const indices = spans.map((span) => snapshot.nodes.indexOf(span.startSeq)).filter((index) => index >= 0);
  const foldedTokens = spans.reduce((sum, span) => sum + Math.max(0, span.spanTokens), 0);
  if (indices.length === 0) {
    return {
      foldCostTokens: snapshot.total + reinjectTokens,
      reinjectTokens,
      foldedTokens,
      netSavingTokens: Math.max(0, foldedTokens - reinjectTokens),
      paybackRequests: Number.POSITIVE_INFINITY
    };
  }
  const earliest = Math.min(...indices);
  const base = Math.max(0, (snapshot.suffix[earliest] ?? 0) - foldedTokens);
  const foldCostTokens = base + reinjectTokens;
  const netSavingTokens = Math.max(0, foldedTokens - reinjectTokens);
  return {
    foldCostTokens,
    reinjectTokens,
    foldedTokens,
    netSavingTokens,
    paybackRequests: netSavingTokens > 0 ? foldCostTokens / netSavingTokens : Number.POSITIVE_INFINITY
  };
}
var injectedCache = /* @__PURE__ */ new WeakMap();
function injectedPricesOf(session, mediaPriceOf) {
  const nodes = session.surface.nodes;
  const cached = injectedCache.get(nodes);
  const lastSeq = nodes.length > 0 ? nodes[nodes.length - 1] : 0;
  if (cached !== void 0 && cached.len === nodes.length && cached.lastSeq === lastSeq && cached.generation === session.surface.replaceGeneration && cached.mediaPriceOf === mediaPriceOf) return cached.injected;
  const current = /* @__PURE__ */ new Map();
  nodes.forEach((seqRaw, index) => {
    const seq = seqRaw;
    const event = eventAtOf(session, seq);
    if (event === void 0) return;
    const source = event.data?.source;
    if (isSkillCatalogRow(event)) {
      current.set("skill-catalog", { index, seq, price: nodePriceOf(event, seq, mediaPriceOf) });
      return;
    }
    if (isAgentInstructionsRow(event) && source?.baseline === true) {
      const key = "baseline:" + String(source.baselineIdentity ?? "");
      current.set(key, { index, seq, price: nodePriceOf(event, seq, mediaPriceOf) });
    }
  });
  const injected = { current };
  injectedCache.set(nodes, {
    len: nodes.length,
    lastSeq,
    generation: session.surface.replaceGeneration,
    mediaPriceOf,
    injected
  });
  return injected;
}
function reinjectWithin(session, fromIndex, toIndex, mediaPriceOf) {
  if (toIndex < fromIndex) return 0;
  const injected = injectedPricesOf(session, mediaPriceOf);
  return reinjectOfCurrent(injected, (entry) => entry.index >= fromIndex && entry.index <= toIndex);
}
function reinjectForSpans(session, spans, mediaPriceOf) {
  const injected = injectedPricesOf(session, mediaPriceOf);
  return reinjectOfCurrent(injected, (entry) => spans.some(
    (span) => entry.index >= span.fromIndex && entry.index <= span.toIndex
  ));
}
function reinjectOfCurrent(injected, covers) {
  let total = 0;
  for (const entry of injected.current.values()) {
    if (covers(entry)) total += entry.price;
  }
  return total;
}
function reinjectAllowanceOfHost(session, seqs) {
  if (seqs.length === 0) return 0;
  const folded = new Set(seqs);
  let total = 0;
  for (const entry of injectedPricesOf(session).current.values()) {
    if (!folded.has(entry.seq)) continue;
    const event = eventAtOf(session, entry.seq);
    if (event !== void 0) total += hostPriceEvent(event);
  }
  return total;
}
function reinjectAllowanceOf(session, seqs) {
  if (seqs.length === 0) return 0;
  const folded = new Set(seqs);
  let total = 0;
  for (const entry of injectedPricesOf(session).current.values()) {
    if (folded.has(entry.seq)) total += entry.price;
  }
  return total;
}
function nodePriceOf(event, seq, mediaPriceOf) {
  const attachments = attachmentsOfEvent(event);
  const mediaPrice = attachments.images + attachments.files > 0 ? (mediaPriceOf?.(seq) ?? 0) + hostMediaStructuralPrice(mediaBlocksOfEvent(event)) : 0;
  return defaultCountTokens(extractEventText(event)) + mediaPrice;
}
function projectedCharsOf(event) {
  let total = 0;
  for (const message of projectEvent(event)) total += message.text?.length ?? 0;
  return total;
}
var suffixCache = /* @__PURE__ */ new WeakMap();
function cachedSuffixWalk(cache2, nodes, lastSeq, generation, mediaPriceOf, priceAt) {
  const cached = cache2.get(nodes);
  if (cached !== void 0 && cached.len === nodes.length && cached.lastSeq === lastSeq && cached.generation === generation && cached.mediaPriceOf === mediaPriceOf) {
    return cached.suffix;
  }
  const suffix = new Array(nodes.length + 1).fill(0);
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    suffix[index] = suffix[index + 1] + priceAt(nodes[index]);
  }
  cache2.set(nodes, { len: nodes.length, lastSeq, generation, mediaPriceOf, suffix });
  return suffix;
}
function surfaceSuffixTokens(session, mediaPriceOf) {
  const nodes = session.surface.nodes;
  return cachedSuffixWalk(
    suffixCache,
    nodes,
    nodes.length > 0 ? nodes[nodes.length - 1] : -1,
    session.surface.replaceGeneration,
    mediaPriceOf,
    (seq) => {
      const event = eventAtOf(session, seq);
      return event === void 0 ? 0 : nodePriceOf(event, seq, mediaPriceOf);
    }
  );
}
var workingSetCache = /* @__PURE__ */ new WeakMap();
function workingSetSuffixTokens(session, mediaPriceOf) {
  const nodes = session.surface.nodes;
  return cachedSuffixWalk(
    workingSetCache,
    nodes,
    nodes.length > 0 ? nodes[nodes.length - 1] : -1,
    session.surface.replaceGeneration,
    mediaPriceOf,
    (seq) => {
      const event = eventAtOf(session, seq);
      return event === void 0 || classifySurfaceEvent(event) !== "real" ? 0 : nodePriceOf(event, seq, mediaPriceOf);
    }
  );
}
function workingSetTokensInSpan(session, startSeq, endSeq, mediaPriceOf) {
  const nodes = session.surface.nodes;
  const from = nodes.indexOf(startSeq);
  const to = nodes.indexOf(endSeq);
  if (from < 0 || to < from) return 0;
  const suffix = workingSetSuffixTokens(session, mediaPriceOf);
  return Math.max(0, (suffix[from] ?? 0) - (suffix[to + 1] ?? 0));
}
function isToolEvent(event) {
  if (event.type === "tool/result") return true;
  if (event.type !== "assistant/message") return false;
  const content = event.data.message?.content;
  return Array.isArray(content) && content.some((block) => block?.type === "tool-call");
}
function toolCallNamesOf(event) {
  if (event.type !== "assistant/message") return [];
  const content = event.data.message?.content;
  if (!Array.isArray(content)) return [];
  const names = [];
  for (const block of content) {
    const typed = block;
    if (typed?.type === "tool-call" && typeof typed.name === "string" && typed.name.length > 0) {
      names.push(typed.name);
    }
  }
  return names;
}
function isSystemNode(event) {
  return event.type === "system/message";
}
function toolCallNameOfEvent(event, callId) {
  if (event.type !== "assistant/message") return null;
  const content = event.data.message?.content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type === "tool-call" && b.id === callId) return typeof b.name === "string" && b.name.length > 0 ? b.name : null;
  }
  return null;
}
function toolCallIdsOfEvent(event) {
  if (event.type !== "assistant/message") return [];
  const content = event.data.message?.content;
  if (!Array.isArray(content)) return [];
  const ids = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type === "tool-call" && typeof b.id === "string") ids.push(b.id);
  }
  return ids;
}
var RUN_CODE_TOOL_NAME = "run_code";
function runCodeProgramOf(event, callId) {
  const content = event.data.message?.content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block;
    if (b.type !== "tool-call" || b.id !== callId) continue;
    let parsed = b.arguments;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        return null;
      }
    }
    if (parsed === null || typeof parsed !== "object") return null;
    const code = parsed.code;
    return typeof code === "string" ? code : null;
  }
  return null;
}
function isCompressExclusiveRunCode(program) {
  if (program === null || program.trim().length === 0) return false;
  const names = /* @__PURE__ */ new Set();
  for (const match of program.matchAll(/(?:tools|acp)\.([A-Za-z_]\w*)\s*\(/g)) names.add(match[1]);
  return names.size === 1 && names.has(COMPRESS_TOOL_NAME);
}
var PRUNE_NOTE = "(removed by context management)";
function hideSurfaceSeqs(session, seqs, text, priceEvent = hostPriceEvent) {
  if (seqs.length === 0) return;
  const start = seqs[0];
  const end = seqs[seqs.length - 1];
  if (!isExactSurfaceSpan(session, start, end, seqs)) {
    throw new Error(
      `billion-context-dsh: cannot prune seqs ${seqs.join(", ")} \u2014 they do not name an exact current surface span. Nothing was written; consult acp_status for the current surface range`
    );
  }
  let shadowedTokenCount = 0;
  for (const seq of seqs) {
    const event = eventAtOf(session, seq);
    if (event !== void 0) shadowedTokenCount += priceEvent(event);
  }
  session.append([["compaction/prune", {
    shadowedRange: { start, end },
    shadowedSeqs: [...seqs],
    shadowedTokenCount
  }]]);
  const body = text !== void 0 && text.trim().length > 0 ? text : PRUNE_NOTE;
  session.append([["user/message", createUserMessage({
    content: [{ type: "text", text: body }],
    // V4 producer kind (issue #163): DSH ≥0.1.7's V4 admission rejects the
    // legacy wrapper `{ kind: 'plugin', plugin: … }`; `plugin:<name>` is what
    // the host's own V3→V4 migration emits and is accepted by 0.1.5 too.
    source: { kind: "plugin:billion-context-dsh" }
  }), {
    surfaceOp: { op: "replace", startSeq: start, endSeq: end },
    sourceEventSeqs: [...seqs]
  }]]);
}
function hideCompressToolPair(session, callId, resultSeq) {
  let callSeq = null;
  const events = sessionEventsOf(session);
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    if (toolCallIdsOfEvent(event).includes(callId)) {
      callSeq = event.seq;
      break;
    }
  }
  if (callSeq === null) return false;
  const callNodeIds = toolCallIdsOfEvent(events[callSeq]);
  if (callNodeIds.length !== 1 || callNodeIds[0] !== callId) return false;
  const callNodeName = toolCallNameOfEvent(events[callSeq], callId);
  if (callNodeName !== null && callNodeName !== COMPRESS_TOOL_NAME) {
    if (callNodeName !== RUN_CODE_TOOL_NAME) return false;
    if (!isCompressExclusiveRunCode(runCodeProgramOf(events[callSeq], callId))) return false;
  }
  let resolvedResultSeq = resultSeq ?? null;
  if (resolvedResultSeq === null) {
    for (const event of events) {
      if (event.type === "tool/result" && toolCallIdOfResultEvent(event) === callId) {
        resolvedResultSeq = event.seq;
        break;
      }
    }
  }
  if (resolvedResultSeq === null) return false;
  const nodes = session.surface.nodes;
  const startIdx = nodes.indexOf(callSeq);
  const endIdx = nodes.indexOf(resolvedResultSeq);
  if (startIdx < 0 || endIdx < 0 || endIdx - startIdx !== 1) return false;
  const resultEvent = events[resolvedResultSeq];
  const resultText = resultEvent === void 0 ? "" : extractEventText(resultEvent);
  hideSurfaceSeqs(session, [callSeq, resolvedResultSeq], resultText);
  return true;
}
function stripOrphanedSurfaceToolMessages(session, inFlightCallIds = /* @__PURE__ */ new Set()) {
  const nodes = session.surface.nodes;
  const callIdsBySeq = /* @__PURE__ */ new Map();
  const open = /* @__PURE__ */ new Map();
  const orphanResultSeqs = [];
  const nudgeInsidePairs = [];
  const brokenResults = /* @__PURE__ */ new Map();
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index];
    const event = eventAtOf(session, seq);
    if (event === void 0) continue;
    if (event.type === "assistant/message") {
      const ids = toolCallIdsOfEvent(event);
      if (ids.length === 0) continue;
      callIdsBySeq.set(seq, ids);
      for (const id of ids) {
        if (!open.has(id)) open.set(id, { seq, index });
      }
    } else if (event.type === "tool/result") {
      const id = toolCallIdOfResultEvent(event);
      if (id === null) continue;
      const call = open.get(id);
      if (call === void 0) {
        orphanResultSeqs.push(seq);
        continue;
      }
      const callNodeIds = callIdsBySeq.get(call.seq);
      let adjacent = false;
      if (callNodeIds !== void 0) {
        adjacent = true;
        for (let mid = call.index + 1; mid < index; mid += 1) {
          const midEvent = eventAtOf(session, nodes[mid]);
          if (midEvent === void 0) {
            adjacent = false;
            break;
          }
          if (isAcpNudgeRow(midEvent)) {
            nudgeInsidePairs.push(nodes[mid]);
            continue;
          }
          if (midEvent.type !== "tool/result") {
            adjacent = false;
            break;
          }
          const midId = toolCallIdOfResultEvent(midEvent);
          if (midId === null || !callNodeIds.includes(midId)) {
            adjacent = false;
            break;
          }
        }
      }
      open.delete(id);
      if (!adjacent) brokenResults.set(seq, call.seq);
    }
  }
  const brokenIdsByCallSeq = /* @__PURE__ */ new Map();
  for (const [resultSeq, callSeq] of brokenResults) {
    const id = toolCallIdOfResultEvent(eventAtOf(session, resultSeq));
    if (id !== null) {
      const list = brokenIdsByCallSeq.get(callSeq) ?? [];
      list.push(id);
      brokenIdsByCallSeq.set(callSeq, list);
    }
  }
  const hiddenSet = new Set(orphanResultSeqs);
  for (const seq of nudgeInsidePairs) hiddenSet.add(seq);
  for (const resultSeq of brokenResults.keys()) hiddenSet.add(resultSeq);
  for (const [callSeq, ids] of callIdsBySeq) {
    const brokenIds = brokenIdsByCallSeq.get(callSeq);
    const allUnpaired = !ids.some((candidate) => inFlightCallIds.has(candidate)) && ids.every((candidate) => open.has(candidate) || brokenIds?.includes(candidate) === true);
    if (allUnpaired) hiddenSet.add(callSeq);
  }
  const hidden = [...hiddenSet].sort((a, b) => a - b);
  let count = 0;
  for (const seq of hidden) {
    if (eventAtOf(session, seq) === void 0) continue;
    hideSurfaceSeqs(session, [seq]);
    count += 1;
  }
  return count;
}
function openToolCallIds(session) {
  const open = /* @__PURE__ */ new Set();
  for (const seq of session.surface.nodes) {
    const event = eventAtOf(session, seq);
    if (event === void 0) continue;
    if (event.type === "assistant/message") {
      for (const id of toolCallIdsOfEvent(event)) open.add(id);
    } else if (event.type === "tool/result") {
      const id = toolCallIdOfResultEvent(event);
      if (id !== null) open.delete(id);
    }
  }
  return open;
}
function deferCompressPairHide(session, callId, resultSeq, onError) {
  queueMicrotask(() => {
    try {
      hideCompressToolPair(session, callId, resultSeq);
    } catch (error) {
      onError?.(error);
    }
  });
}
function newestInstructionSeqsOf(session) {
  const newest = /* @__PURE__ */ new Map();
  const events = sessionEventsOf(session);
  for (let seq = 0; seq < events.length; seq += 1) {
    const event = events[seq];
    if (event === void 0 || !isAgentInstructionsRow(event)) continue;
    const source = event.data.source;
    const changes = Array.isArray(source?.changes) ? source.changes : [];
    const scopes = changes.map((change) => typeof change?.scope === "string" ? change.scope : "").filter((scope) => scope.length > 0);
    if (scopes.length === 0) {
      continue;
    }
    for (const scope of scopes) newest.set(scope, seq);
  }
  return new Set(newest.values());
}
function newestSkillCatalogSeqOf(session) {
  const events = sessionEventsOf(session);
  for (let seq = events.length - 1; seq >= 0; seq -= 1) {
    const event = events[seq];
    if (event !== void 0 && isSkillCatalogRow(event)) return seq;
  }
  return null;
}
function staleInstructionRowsOf(session) {
  const newest = newestInstructionSeqsOf(session);
  const newestCatalog = newestSkillCatalogSeqOf(session);
  const stale = /* @__PURE__ */ new Set();
  for (const seq of session.surface.nodes) {
    const event = eventAtOf(session, seq);
    if (event === void 0 || classifySurfaceEvent(event) !== "instruction") continue;
    if (newest.has(seq)) continue;
    if (newestCatalog !== null && seq === newestCatalog) continue;
    stale.add(seq);
  }
  return stale;
}
var STALE_NUDGE_NOTE = "(superseded pressure nudge \u2014 the newest nudge carries the live seqs)";
var MIN_NUDGE_PRUNE_CHARS = 400;
function staleNudgeRowsOf(session, preserve = 5) {
  const nodes = session.surface.nodes;
  let lastAnswer = -1;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = eventAtOf(session, nodes[index]);
    if (event?.type === "assistant/message") {
      lastAnswer = index;
      break;
    }
  }
  if (lastAnswer < 0) return [];
  const protectedSeqs = protectedSurfaceSeqs(session, preserve);
  const stale = [];
  for (let index = 0; index < lastAnswer; index += 1) {
    const seq = nodes[index];
    const event = eventAtOf(session, seq);
    if (event === void 0 || !isAcpNudgeRow(event)) continue;
    if (protectedSeqs.has(seq)) continue;
    if (extractEventText(event).length < MIN_NUDGE_PRUNE_CHARS) continue;
    stale.push(seq);
  }
  return stale;
}
function pruneStaleNudgeRows(session, preserve = 5) {
  let count = 0;
  for (const seq of staleNudgeRowsOf(session, preserve)) {
    try {
      hideSurfaceSeqs(session, [seq], STALE_NUDGE_NOTE);
      count += 1;
    } catch {
      continue;
    }
  }
  return count;
}
var NO_FOLDABLE_INSTRUCTIONS = /* @__PURE__ */ new Set();
function guardedSurfaceSeqsOf(session) {
  const guarded = /* @__PURE__ */ new Set();
  const newestInstructions = newestInstructionSeqsOf(session);
  const newestCatalog = newestSkillCatalogSeqOf(session);
  for (const seq of session.surface.nodes) {
    const event = eventAtOf(session, seq);
    if (event === void 0) continue;
    if (isAgentInstructionsRow(event) && newestInstructions.has(seq)) guarded.add(seq);
    else if (newestCatalog !== null && seq === newestCatalog) guarded.add(seq);
  }
  for (let index = session.surface.nodes.length - 1; index >= 0; index -= 1) {
    const seq = session.surface.nodes[index];
    const event = eventAtOf(session, seq);
    if (event !== void 0 && isRealUserTurn(event)) {
      guarded.add(seq);
      break;
    }
  }
  return guarded;
}
function seqOfKernelRef(refs, ref) {
  const id = refs.byRef[ref];
  if (id === void 0) return null;
  const seq = Number(String(id).split("#")[0]);
  return Number.isInteger(seq) ? seq : null;
}
function protectedSurfaceSeqs(session, preserve) {
  const nodes = session.surface.nodes;
  const protectedSeqs = /* @__PURE__ */ new Set();
  if (preserve > 0) {
    for (const seq of nodes.slice(-preserve)) protectedSeqs.add(seq);
  }
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = eventAtOf(session, nodes[index]);
    if (event !== void 0 && isRealUserTurn(event)) {
      protectedSeqs.add(nodes[index]);
      break;
    }
  }
  for (const seq of newestInstructionSeqsOf(session)) protectedSeqs.add(seq);
  const newestCatalog = newestSkillCatalogSeqOf(session);
  if (newestCatalog !== null) protectedSeqs.add(newestCatalog);
  return protectedSeqs;
}
function actionableFoldVolume(session, preserve, pricing) {
  const nodes = session.surface.nodes;
  const suffix = surfaceSuffixTokens(session);
  const barriers = new Set(protectedSurfaceSeqs(session, preserve));
  for (const seq of guardedSurfaceSeqsOf(session)) barriers.add(seq);
  const blocked = (seq) => {
    if (barriers.has(seq)) return true;
    const event = eventAtOf(session, seq);
    return event !== void 0 && isCheckpointNode(event);
  };
  let best = 0;
  let runs = 0;
  let candidates = 0;
  let index = 0;
  while (index < nodes.length) {
    if (blocked(nodes[index])) {
      index += 1;
      continue;
    }
    let end = index;
    while (end + 1 < nodes.length && !blocked(nodes[end + 1])) end += 1;
    candidates += 1;
    const spanTokens = Math.max(0, (suffix[index] ?? 0) - (suffix[end + 1] ?? 0));
    const reinject = reinjectWithin(session, index, end);
    const net = spanTokens - reinject;
    const kept = Math.max(0, (suffix[0] ?? 0) - spanTokens + reinject);
    const below = belowSurfaceFloorFor(session, suffix[0] ?? 0, kept, pricing?.floorTokens);
    if (spanTokens >= MIN_CONDENSE_SPAN_TOKENS && net > 0 && !below) {
      runs += 1;
      if (net > best) best = net;
    }
    index = end + 1;
  }
  return { tokens: best, runs, candidates };
}
function compressibleSegmentsOf(session, fromIndex, toIndex, protectedSeqs, mediaPriceOf, foldableInstructionSeqs = NO_FOLDABLE_INSTRUCTIONS) {
  const nodes = session.surface.nodes;
  const segments = [];
  let current = null;
  const flush = () => {
    if (current !== null) segments.push(current);
    current = null;
  };
  for (let index = fromIndex; index <= toIndex; index += 1) {
    const seq = nodes[index];
    if (seq === void 0) continue;
    const event = eventAtOf(session, seq);
    if (event === void 0 || protectedSeqs.has(seq) || isCheckpointNode(event) || isSystemNode(event) || classifySurfaceEvent(event) === "instruction" && !foldableInstructionSeqs.has(seq)) {
      flush();
      continue;
    }
    const attachments = attachmentsOfEvent(event);
    const spills = spillPathsOfEvent(event).length;
    const tokens = nodePriceOf(event, seq, mediaPriceOf);
    const chars = projectedCharsOf(event);
    const isTool = isToolEvent(event);
    if (current === null) {
      current = {
        start: seq,
        end: seq,
        count: 1,
        tokens,
        chars,
        toolCount: isTool ? 1 : 0,
        images: attachments.images,
        files: attachments.files,
        spills,
        toolNames: new Map(toolCallNamesOf(event).map((name) => [name, 1]))
      };
    } else {
      current.start = Math.min(current.start, seq);
      current.end = Math.max(current.end, seq);
      current.count += 1;
      current.tokens += tokens;
      current.chars += chars;
      current.toolCount += isTool ? 1 : 0;
      current.spills += spills;
      current.images += attachments.images;
      current.files += attachments.files;
      for (const name of toolCallNamesOf(event)) {
        current.toolNames.set(name, (current.toolNames.get(name) ?? 0) + 1);
      }
    }
  }
  flush();
  return segments;
}
function buildCompressibleSeqRanges(session, kernelView, opts = {}) {
  stripOrphanedSurfaceToolMessages(session, openToolCallIds(session));
  const nodes = session.surface.nodes;
  const indexOfSeq = /* @__PURE__ */ new Map();
  for (let index = 0; index < nodes.length; index += 1) indexOfSeq.set(nodes[index], index);
  const protectedSeqs = protectedSurfaceSeqs(session, opts.preserveRecent ?? 5);
  const foldableInstructionSeqs = opts.foldStaleInstructionRows === true ? staleInstructionRowsOf(session) : NO_FOLDABLE_INSTRUCTIONS;
  const priceMemo = /* @__PURE__ */ new Map();
  const meter = opts.mediaPriceOf;
  const mediaPriceOf = meter === void 0 ? void 0 : (seq) => {
    const seen = priceMemo.get(seq);
    if (seen !== void 0) return seen;
    const value = meter(seq);
    priceMemo.set(seq, value);
    return value;
  };
  const suffix = surfaceSuffixTokens(session, mediaPriceOf);
  const out = [];
  for (const range of kernelView.ranges) {
    const startSeq = seqOfKernelRef(kernelView.refs, range.startRef);
    const endSeq = seqOfKernelRef(kernelView.refs, range.endRef);
    const from = startSeq === null ? void 0 : indexOfSeq.get(startSeq);
    const to = endSeq === null ? void 0 : indexOfSeq.get(endSeq);
    if (from === void 0 || to === void 0) continue;
    const segments = compressibleSegmentsOf(
      session,
      Math.min(from, to),
      Math.max(from, to),
      protectedSeqs,
      mediaPriceOf,
      foldableInstructionSeqs
    );
    for (const segment of segments) {
      try {
        const { start, end } = resolveSurfaceRange(session, segment.start, segment.end);
        const endIndex = indexOfSeq.get(end) ?? segment.end;
        const reinjectTokens = reinjectWithin(session, indexOfSeq.get(start) ?? from, endIndex, mediaPriceOf);
        const liveAfterFoldTokens = Math.max(0, (suffix[0] ?? 0) - segment.tokens + reinjectTokens);
        const rePrefillTokens = (suffix[endIndex + 1] ?? 0) + reinjectTokens;
        const netSavingTokens = Math.max(0, segment.tokens - reinjectTokens);
        out.push({
          start,
          end,
          count: segment.count,
          tokens: segment.tokens,
          chars: segment.chars,
          toolPct: segment.count > 0 ? Math.round(segment.toolCount / segment.count * 100) : 0,
          tools: [...segment.toolNames.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, TOOL_NAME_LIMIT),
          images: segment.images,
          files: segment.files,
          spills: segment.spills,
          liveAfterFoldTokens,
          // Same one-caliber predicate every other gate uses: the floor is a PROVIDER
          // amount, `suffix`/`liveAfterFoldTokens` are local estimates (see
          // belowSurfaceFloorFor).
          belowFloor: belowSurfaceFloorFor(
            session,
            suffix[0] ?? 0,
            liveAfterFoldTokens,
            opts.foldPricing?.floorTokens
          ),
          // Measured 2026-11-15 on the live host: a durable replace reuses the prompt
          // prefix up to the rewrite point and re-prefills EVERYTHING AFTER IT
          // (prompt 125,665 with reused 31,378, and 31,378 is NOT a multiple of the
          // 2^14 KV block). The fixed request head — system prompt, tool registry,
          // injected rows — sits BEFORE any rewrite point, so it lives inside that
          // reused prefix and must NOT be added here. Measured the same day: two
          // folds at two DIFFERENT rewrite points billed 51,122 uncached tokens in
          // total afterwards, while the range table quoted ~92K for a row on the same
          // surface — the overhead term was the gap (a review pass B1). The overhead
          // stays in the EMERGENCY fit check (src/index.ts), where the question is the
          // post-fold live size, not the marginal re-prefill. The re-injected copy of a
          // folded instruction/catalog row sits AFTER the rewrite point, so it IS part
          // of this price (an earlier pass P1: the table used to quote the suffix alone).
          foldCostTokens: rePrefillTokens,
          reinjectTokens,
          netSavingTokens,
          paybackRequests: netSavingTokens > 0 ? rePrefillTokens / netSavingTokens : Number.POSITIVE_INFINITY
        });
      } catch {
      }
    }
  }
  out.sort((a, b) => a.start - b.start);
  const seenSpans = /* @__PURE__ */ new Set();
  const unique = [];
  for (const range of out) {
    const key = `${range.start}..${range.end}`;
    if (seenSpans.has(key)) continue;
    seenSpans.add(key);
    unique.push(range);
  }
  return unique;
}
function surfaceTokens(session) {
  return surfaceSuffixTokens(session)[0] ?? 0;
}
function surfaceSummary(session) {
  const nodes = session.surface.nodes;
  if (nodes.length === 0) return "empty";
  let first = nodes[0];
  let last = nodes[0];
  for (const seq of nodes) {
    if (seq < first) first = seq;
    if (seq > last) last = seq;
  }
  return `${nodes.length} nodes, seqs ${first}..${last}`;
}
function blockRegistry(session) {
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const raw = [];
  let next = 1;
  for (const entry of ledger) {
    let kernelBlockId;
    if (entry.native === true) {
      kernelBlockId = null;
    } else if (entry.kernelBlockId !== void 0 && /^b\d+$/.test(entry.kernelBlockId)) {
      kernelBlockId = entry.kernelBlockId;
      const num = Number(kernelBlockId.slice(1));
      if (Number.isInteger(num)) next = Math.max(next, num + 1);
    } else {
      kernelBlockId = `b${next}`;
      next += 1;
    }
    raw.push({
      blockId: entry.blockId,
      kernelBlockId,
      native: entry.native === true,
      shadowedTokenCount: entry.shadowedTokenCount,
      tier: entry.tier,
      summarySeq: entry.summarySeq ?? null,
      active: true,
      parentBlockIds: [...entry.parentBlockIds]
    });
  }
  const consumed = /* @__PURE__ */ new Set();
  for (const entry of raw) {
    for (const parent of entry.parentBlockIds) consumed.add(parent);
  }
  return raw.map((entry) => ({
    ...entry,
    active: !consumed.has(entry.blockId)
  }));
}
function surfaceCarrierEntries(session) {
  const nodes = session.surface.nodes;
  const nodeIndexOf = /* @__PURE__ */ new Map();
  for (let index = 0; index < nodes.length; index += 1) nodeIndexOf.set(nodes[index], index);
  return blockRegistry(session).filter((entry) => entry.active && entry.summarySeq !== null && nodeIndexOf.has(entry.summarySeq)).map((entry) => ({ entry, index: nodeIndexOf.get(entry.summarySeq) })).sort((a, b) => a.index - b.index);
}
function liveCheckpointCarriersInSpan(session, seqs) {
  const activeIds = /* @__PURE__ */ new Map();
  for (const entry of blockRegistry(session)) {
    if (entry.active && entry.kernelBlockId !== null) activeIds.set(entry.blockId, entry.kernelBlockId);
  }
  if (activeIds.size === 0) return [];
  const hits = [];
  for (const seq of seqs) {
    const event = eventAtOf(session, seq);
    if (event === void 0 || !isCheckpointNode(event)) continue;
    const compactionId = checkpointCompactionIdOf(event);
    if (compactionId === null) continue;
    const kernelBlockId = activeIds.get(compactionId);
    if (kernelBlockId !== void 0) hits.push({ seq, kernelBlockId });
  }
  return hits.sort((a, b) => a.seq - b.seq);
}
function blockRefForSummarySeq(session, seq) {
  const event = eventAtOf(session, seq);
  if (event === void 0) return null;
  const compactionId = checkpointCompactionIdOf(event);
  if (compactionId === null) return null;
  const entry = blockRegistry(session).find((r) => r.blockId === compactionId);
  if (entry === void 0) return null;
  return entry.kernelBlockId;
}
function compactionIdsOfKernelBlocks(session, kernelBlockIds) {
  if (kernelBlockIds.length === 0) return [];
  const byKernel = new Map(
    blockRegistry(session).filter((r) => r.kernelBlockId !== null).map((r) => [r.kernelBlockId, r.blockId])
  );
  return kernelBlockIds.map((id) => byKernel.get(id)).filter((id) => id !== void 0);
}
function pickKernelEntry(session, kernelBlockId) {
  const all = blockRegistry(session).filter((entry) => entry.kernelBlockId === kernelBlockId);
  if (all.length <= 1) return all[0];
  const surfaceSeqs = new Set(session.surface.nodes);
  const visible = all.filter((entry) => entry.summarySeq !== null && surfaceSeqs.has(entry.summarySeq));
  const pool = visible.length > 0 ? visible : all;
  return pool.reduce((best, entry) => (entry.summarySeq ?? -1) > (best.summarySeq ?? -1) ? entry : best);
}
function blockIdOfKernelRef(session, kernelRef) {
  if (!/^b\d+$/.test(kernelRef)) return null;
  return pickKernelEntry(session, kernelRef)?.blockId ?? null;
}
function summarySeqOfKernelBlock(session, kernelBlockId) {
  const entry = pickKernelEntry(session, kernelBlockId);
  return entry?.active ? entry.summarySeq : null;
}
function checkpointBlockIdOf(events, seq) {
  const event = events[seq];
  if (event === void 0) return null;
  return checkpointCompactionIdOf(event);
}
function expandShadowedSeqs(session, blockId) {
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const byId = new Map(ledger.map((entry) => [entry.blockId, entry]));
  const root = byId.get(blockId);
  if (root === void 0) return [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const visit = (entry) => {
    if (seen.has(entry.blockId)) return;
    seen.add(entry.blockId);
    for (const seq of entry.shadowedSeqs) {
      const childId = checkpointBlockIdOf(sessionEventsOf(session), seq);
      const child = childId === null ? void 0 : byId.get(childId);
      if (child !== void 0) visit(child);
      else out.push(seq);
    }
  };
  visit(root);
  return out;
}
var DEFAULT_DECOMPRESS_PAGE = 100;
var DEFAULT_DECOMPRESS_PAGE_CHARS = 7e3;
function sliceDecompressPage(expanded, offset, limit, charBudget, renderLen) {
  const offN = typeof offset === "number" ? offset : Number(offset);
  const safeOffset = Number.isFinite(offN) && offN > 0 ? Math.floor(offN) : 0;
  const limN = typeof limit === "number" ? limit : Number(limit);
  const safeLimit = Number.isFinite(limN) && limN >= 1 ? Math.min(Math.floor(limN), DEFAULT_DECOMPRESS_PAGE) : DEFAULT_DECOMPRESS_PAGE;
  const start = Math.min(safeOffset, expanded.length);
  const endCap = Math.min(start + safeLimit, expanded.length);
  let end = start;
  let acc = 0;
  for (let i = start; i < endCap; i += 1) {
    const seq = expanded[i];
    const len = renderLen(seq);
    if (i > start && acc + len > charBudget) break;
    acc += len;
    end = i + 1;
  }
  return { offset: safeOffset, limit: safeLimit, total: expanded.length, seqs: expanded.slice(start, end), exhausted: end >= expanded.length };
}

// src/state.ts
function rebuildKernelBlocks(events) {
  const ledger = rebuildBlockLedger(events);
  if (ledger.length === 0) return [];
  const kernelIdOf = /* @__PURE__ */ new Map();
  const parentKernelIds = /* @__PURE__ */ new Map();
  let next = 1;
  for (const entry of ledger) {
    let kernelBlockId;
    if (entry.native === true) {
      kernelBlockId = `native-${entry.blockId}`;
    } else if (entry.kernelBlockId !== void 0 && /^b\d+$/.test(entry.kernelBlockId)) {
      kernelBlockId = entry.kernelBlockId;
      const num = Number(kernelBlockId.slice(1));
      if (Number.isInteger(num)) next = Math.max(next, num + 1);
    } else {
      kernelBlockId = `b${next}`;
      next += 1;
    }
    kernelIdOf.set(entry.blockId, kernelBlockId);
    parentKernelIds.set(
      entry.blockId,
      entry.parentBlockIds.map((parent) => kernelIdOf.get(parent)).filter((id) => id !== void 0)
    );
  }
  const consumed = /* @__PURE__ */ new Set();
  for (const entry of ledger) {
    for (const parent of entry.parentBlockIds) consumed.add(parent);
  }
  const blocks = [];
  for (const entry of ledger) {
    const blockId = kernelIdOf.get(entry.blockId);
    const direct = entry.directMessageIds ?? [...entry.shadowedSeqs.map(String)];
    const effective = entry.native === true ? [...entry.shadowedSeqs.map(String)] : entry.effectiveMessageIds ?? (entry.tier > 1 ? entry.summarySeq === void 0 ? [...entry.shadowedSeqs.map(String)] : [String(entry.summarySeq)] : [...entry.shadowedSeqs.map(String)]);
    blocks.push({
      blockId,
      runId: `r${blocks.length + 1}`,
      tier: entry.native === true ? 1 : entry.tier,
      summary: entry.summary,
      ...entry.topic === void 0 ? {} : { topic: entry.topic },
      directMessageIds: [...direct],
      effectiveMessageIds: [...effective],
      directBlockIds: entry.native === true ? [] : parentKernelIds.get(entry.blockId) ?? [],
      ...entry.native === true ? { opaque: true } : {},
      compressedTokens: entry.shadowedTokenCount,
      createdAt: entry.createdAt,
      survivedCount: 0,
      generation: "young",
      active: entry.native === true ? true : !consumed.has(entry.blockId)
    });
  }
  return blocks;
}
function nextBlockIdAfter(events) {
  const blocks = rebuildKernelBlocks(events);
  let max = 0;
  for (const block of blocks) {
    const num = Number(block.blockId.slice(1));
    if (Number.isInteger(num)) max = Math.max(max, num);
  }
  return max + 1;
}
function nextRunIdAfter(blocks) {
  let max = 0;
  for (const block of blocks) {
    const num = Number(block.runId.slice(1));
    if (Number.isInteger(num)) max = Math.max(max, num);
  }
  return max + 1;
}
var AcpStateStore = class {
  /**
   * Live kernel states, capped by an LRU policy (issue #113): once the cap is
   * reached the coldest session's state is dropped, and its next access
   * rehydrates through stateFor's log-rebuild path below. Rehydration is
   * deterministic — bN ids are recorded in the durable event or synthesised
   * in ledger order, and run ids continue after the rehydrated max — so block
   * identity survives eviction exactly as it survives a restart. Kernel
   * fields that reset on eviction (nudge cadence, stats
   * counters) all self-heal on the session's next turn.
   */
  states;
  constructor(limit = DEFAULT_SESSION_CACHE_LIMIT) {
    this.states = new LruMap(limit);
  }
  /** Kernel state for one session, initialised on first access. */
  stateFor(session) {
    const id = session.id;
    const existing = this.states.get(id);
    if (existing !== void 0) return existing;
    const state = createInitialState();
    const events = sessionEventsOf(session);
    if (events.some((event) => event.type === "compaction/summary")) {
      state.blocks = rebuildKernelBlocks(events);
      state.nextBlockId = nextBlockIdAfter(events);
      state.nextRunId = nextRunIdAfter(state.blocks);
    }
    this.states.set(id, state);
    return state;
  }
  set(session, state) {
    this.states.set(session.id, state);
  }
  delete(session) {
    this.states.delete(session.id);
  }
};

// src/tools.ts
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/prompts.ts
var NUDGE_ALLOWED = {
  normal: /* @__PURE__ */ new Set(["pct", "philosophy", "tokens", "windowPct", "ceiling", "raw", "room", "change", "linePct", "leftPct"]),
  emergency: /* @__PURE__ */ new Set(["pct", "philosophy", "tokens", "windowPct", "ceiling", "raw", "room", "change", "linePct", "leftPct"]),
  guidance: /* @__PURE__ */ new Set(),
  tier: /* @__PURE__ */ new Set(["tier", "count", "prevTier", "tokens", "seqs", "firstSeq", "lastSeq"]),
  breakdown: /* @__PURE__ */ new Set(["system", "tool", "summaries", "code", "text"]),
  change: /* @__PURE__ */ new Set(["change"]),
  tip: /* @__PURE__ */ new Set(),
  cacheCost: /* @__PURE__ */ new Set(["uncached", "count"]),
  hostPressure: /* @__PURE__ */ new Set(["ceiling", "raw", "room", "linePct", "leftPct"]),
  caliber: /* @__PURE__ */ new Set(["tokens", "windowPct", "raw"]),
  billed: /* @__PURE__ */ new Set(["billed", "billedPct", "raw"]),
  snapshot: /* @__PURE__ */ new Set(["seq"])
};
var RANGE_TABLE_ALLOWED = {
  header: /* @__PURE__ */ new Set(["surface"]),
  title: /* @__PURE__ */ new Set(["count"]),
  line: /* @__PURE__ */ new Set(["start", "end", "count", "tokens", "chars", "toolPct", "textPct", "media", "foldCost", "payback", "tools"]),
  plan: /* @__PURE__ */ new Set(["rows", "reclaim", "fold", "payback", "maxReclaim", "maxRows"]),
  footer: /* @__PURE__ */ new Set()
};
var TOOLS_ALLOWED = {
  compress: /* @__PURE__ */ new Set(),
  recall: /* @__PURE__ */ new Set(),
  acpStatus: /* @__PURE__ */ new Set(),
  condense: /* @__PURE__ */ new Set()
};
var SYSTEM_ALLOWED = /* @__PURE__ */ new Set(["philosophy", "howToCompressRules", "tier2DistillRules", "tier3CondenseRules"]);
function validateTemplate(template, allowed, path) {
  const re = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
  let match;
  while ((match = re.exec(template)) !== null) {
    const name = match[1];
    if (!allowed.has(name)) {
      throw new Error(
        `${path} contains unknown placeholder {${name}} \u2014 allowed: ${[...allowed].join(", ") || "(none)"}`
      );
    }
  }
  return template;
}
function renderTemplate(template, vars) {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
    const value = vars[name];
    if (value === void 0) {
      throw new Error(
        `renderTemplate: missing value for placeholder {${name}} in template "${template.slice(0, 60)}\u2026"`
      );
    }
    return String(value);
  });
}
function mergeGroup(defaults, override, allowed, path) {
  if (override == null) return defaults;
  const out = {};
  for (const key of Object.keys(defaults)) {
    const value = override[key];
    out[key] = value === null || value === void 0 ? defaults[key] : validateTemplate(value, allowed[key], `${path}.${String(key)}`);
  }
  return out;
}
function overrideValue(value, fallback) {
  return value === null || value === void 0 ? fallback : value;
}
function resolvePrompts(input) {
  if (input === void 0) return DEFAULT_RESOLVED;
  return {
    nudge: mergeGroup(DEFAULT_PROMPTS.nudge, input.nudge, NUDGE_ALLOWED, "prompts.nudge"),
    rangeTable: mergeGroup(DEFAULT_PROMPTS.rangeTable, input.rangeTable, RANGE_TABLE_ALLOWED, "prompts.rangeTable"),
    tools: mergeGroup(DEFAULT_PROMPTS.tools, input.tools, TOOLS_ALLOWED, "prompts.tools"),
    // 参数级文案不走结构化模板层:它没有占位符,也没有「按组 null 回退」的语义,
    // 只被 textOverrides 整体替换(applyTextOverrides)。
    toolParamTexts: DEFAULT_PROMPTS.toolParamTexts,
    philosophy: overrideValue(input.philosophy, COMPRESS_PHILOSOPHY),
    howToCompressRules: overrideValue(input.howToCompressRules, HOW_TO_COMPRESS_RULES),
    tier2DistillRules: overrideValue(input.tier2DistillRules, TIER2_DISTILL_RULES),
    tier3CondenseRules: overrideValue(input.tier3CondenseRules, TIER3_CONDENSE_RULES),
    systemPromptTemplate: input.systemPrompt === null || input.systemPrompt === void 0 ? DEFAULT_PROMPTS.systemPromptTemplate : validateTemplate(input.systemPrompt, SYSTEM_ALLOWED, "prompts.systemPrompt")
  };
}
function renderSystemPrompt(prompts) {
  return renderTemplate(prompts.systemPromptTemplate, {
    philosophy: prompts.philosophy,
    howToCompressRules: prompts.howToCompressRules,
    tier2DistillRules: prompts.tier2DistillRules,
    tier3CondenseRules: prompts.tier3CondenseRules
  });
}
var DEFAULT_TOOL_PARAM_TEXTS = {
  "compress.arguments": "Tolerated wrapped-arguments form (model-generated); unwrapped in handleCompress. Prefer passing content directly.",
  "compress.topic": "Fallback topic for entries without their own. When neither the entry nor this names one, the engine labels the block from the summary's first meaningful line, so `acp_status` never fills up with `(no topic)` rows.",
  "compress.content": "One or more ranges to compress, each with startSeq/endSeq boundaries (surface seqs) and a dense summary \u2014 the explicit alternative to `condense`; exactly one of the two must be present at the TOP level, and a wrapped `{ arguments }` payload is unwrapped for you.",
  "compress.startSeq": "First surface seq of the range.",
  "compress.startSeq.text": `Seq as text; a trailing #callId fragment is ignored. A drilldown mN ref ("m00306") or a kernel block id ("b1", as acp_status lists) is also accepted \u2014 a block id resolves to that block's checkpoint seq, which makes the fold a tier 2/3 distillation.`,
  "compress.endSeq": "Inclusive last surface seq of the range.",
  "compress.endSeq.text": 'Seq as text; a trailing #callId fragment is ignored. Also accepts a drilldown mN ref or a kernel block id ("b3") \u2014 for a multi-block condense name the LAST block id (tier 3).',
  "compress.summary": "Complete technical summary replacing the range; keep paths, decisions, values verbatim. Non-empty is all the gate asks \u2014 the note-weight cap and the Task/Now skeleton are the real constraints.",
  "compress.item.topic": "Short label (3-5 words) for this range.",
  "compress.verifiedReadings": 'The moment a verification comes back green AND a later step will depend on that result, pass the readings here (e.g. "closedloop 414/414", "t4-write-epoch 6/6"). They are stored structurally on the block and shown by acp_status and recall({blockId}), so a resumed session does not re-run the suite. Do not pass readings you have not actually run.',
  "compress.force": "Override the working-set floor guard on BOTH paths \u2014 an explicit content range whose fold leaves less than foldFloorPct of the window visible, and a condense election. Legitimate only for imminent overflow: a shallow working set is where open-weight accuracy collapses (arXiv 2611.05306 Appendix D).",
  /**
   * The condense NOTE body. It used to be absent from this catalogue even though
   * the schema carried 1800 characters of model-visible instructions — which is
   * what an operator hit live: they tried `tool.param.compress.condense` and
   * `…condenseSummary` and both were reported as unknown ids, because the slot
   * simply did not exist. This is the single most instruction-dense parameter in
   * the tool, so it must be addressable.
   */
  "compress.condense.summary": `The handoff note replacing the elected stretch. The only hard floor is a NON-EMPTY note \u2014 there is no length minimum or skeleton gate; the real limit is its WEIGHT (\u226435% of the folded span), and a note far above that is truncated to its head. Fill in this skeleton \u2014 replace every <\u2026>, do NOT paste the placeholders:
## Task
<verbatim or near-verbatim copy of the task this stretch served \u2014 the user's own wording, not a retelling>
## Now
<what you are doing right now, why, and the immediate next step>; done when <concrete criterion>
## Plan
- <the decomposition of that task, and what counts as complete \u2014 when it is bigger than one step>
## Pointers
- <file:line / seq / blockId / path + the one fact a resumed session must not re-derive>
  - ALSO carry VERBATIM any user-supplied value a later step must use as-is (credentials, ids, addresses, keys): none can be reconstructed, and dropping one forces the user to repeat it.
## Verification
- <what you ran, what passed, what failed + the workaround>
## Dead ends
- <tried X, failed because Y \u2014 so nobody retries it>
This is a BRIEF FOR THE WORK AHEAD, not a narrative of what happened: pick the facts a resumed session would otherwise re-derive and drop the running commentary.
Information beats brevity: preserve exact file paths, commands, error strings, identifiers, numeric values and decisions WITH their rationale \u2014 the host's own auto-compaction ships with no size budget at all. ## Task and ## Now are required in practice; Pointers, Verification and Dead ends are the fields a resumed session re-derives most expensively \u2014 write them even when short. A note far over the typical size is truncated to its head (skeleton headings survive); a missing heading is only named in the result \u2014 the fold LANDS anyway, so a note never needs rewriting.`,
  "compress.condense.topic": "Short label (3-5 words) for the folded block.",
  "compress.condense.force": "Fold even though it leaves less than the working-set floor visible (foldFloorPct of the window). Only for imminent overflow: a shallow working set is where open-weight models lose accuracy.",
  "compress.condense.verifiedReadings": 'Readings that came back green and a later step will rely on (e.g. "closedloop 414/414"). Stored on the block so a resumed session does not re-run them.',
  "compress.condense.spans": "Segment notes for a multi-span batch: one entry per span you folded, {startSeq, endSeq, note} \u2014 a 1-3 line note of what THAT span did (paths, conclusions, exact values, leftovers). Pointer blocks of the batch carry these so per-span detail survives the note dedup; omit and each pointer block gets only a mechanical metadata line instead. Segment notes do NOT count against the global note's weight budget.",
  "compress.condense.spans.startSeq": "First surface seq this segment note covers (need not align exactly with the elected spans; intersection matches).",
  "compress.condense.spans.endSeq": "Last surface seq this segment note covers.",
  "compress.condense.spans.note": "The segment's note, \u2264600 chars: what that span did, key values/paths verbatim, what remains. One entry per span; write ONLY what that span needs \u2014 never re-copy the global note.",
  "recall.query": 'SEARCH form: terms to look up across the compressed-block summaries, the shadowed originals AND the still-visible surface. Each hit names its ref (block bN, "message seq N \u2026 still visible", or "in block X") \u2014 read it back with blockId/seq. Use this OR blockId/seq, never both.',
  "recall.blockId": "READ form: dump a compressed block \u2014 the kernel block ref `bN` shown by acp_status (e.g. b1), or a compaction id / prefix from a search hit. Large blocks page: pass offset/limit and follow the continue hint. Use this OR seq, and NOT with query.",
  "recall.seq": "READ form: one message by surface seq instead of a whole block \u2014 the seqs a search reports (visible or folded) and any seq in this session log. Works after a fold too, because the log keeps the original bytes. Use this OR blockId, and NOT with query.",
  "recall.chars": "With `seq`: maximum characters to return (default 20000, capped at 100000). Long tool output is truncated with a marker, so raise it only when the answer is past the cut.",
  "recall.maxResults": "With `query`: how many hits to list (default 5).",
  "recall.offset": "With `blockId`: start position in the block's message list (default 0). Blocks are paged by size \u2014 each page stays under the host tool-result trim budget (up to 100 messages) \u2014 so follow the continue hint in the result to walk the rest.",
  "recall.pageLimit": "With `blockId`: messages per page (default 100; values above 100 are capped to 100). Pages are also bounded by a character budget, so long messages return fewer than this per call.",
  "acpStatus.detail": 'What to show: "overview" (default \u2014 breakdown, blocks, fold floor, sizes), "compressed" (the block list you can recall/distill), "visible" (the surface grouped into foldable ranges), "messages" (every visible message). Pair it with tool/sort/limit.',
  "acpStatus.tool": 'Filter drilldown rows to one tool name (detail:"messages" only).',
  "acpStatus.sort": 'Row order: size (default, most tokens first), time, tool; "age" applies to compressed blocks.',
  "acpStatus.limit": "Cap on rows or blocks shown (default 30)."
};
var DEFAULT_PROMPTS = {
  nudge: {
    // 与 kernel nudge-text.ts EFFICIENCY_NOTE 逐字对齐——只留短标签；长度/窗口/占用由
    // buildNudge 的 Context 行给出（hostPressure 缺失时也有 caliber 兜底），字段含义住
    // system prompt 的 READING A NUDGE 节；{pct} 仍可用作自定义占位符。
    // B6（2026-09-08）：正文 ≤300 B——philosophy 段移出 nudge（已住系统提示与工具描述），
    // 每拍复读同一份 6 KB 文本=重复计费。
    normal: "Efficiency nudge (not an overflow warning).",
    emergency: "\u26A0\uFE0F Context limit reached \u2014 compress now. Prioritize consumed tool outputs.",
    guidance: HOW_TO_COMPRESS_RULES,
    tier: "Tier {tier}: {count} tier-{prevTier} block(s) distillable ({tokens} tokens) \u2014 distill them by compressing their checkpoint seq(s) [seqs {seqs}] as one range: compress({ content: [{ startSeq: {firstSeq}, endSeq: {lastSeq}, summary }] }).",
    breakdown: "Context breakdown: {system}K system | {tool}K tool | {summaries}K summaries | {code}K code | {text}K text",
    // The ±Δ is the pacing GATE, not copy the model acts on: the number it names is
    // invisible to the model anyway (it is measured against the value stamped at the last
    // injection, which never appears on the surface), so printing it made the model
    // reason about a quantity it cannot verify. Kept as an empty slot so a host override
    // can re-add it by name.
    change: "",
    tip: "\u{1F4A1} compress({ condense: { summary } }) or compress({ content: [{ startSeq, endSeq, summary }] }) \u2014 one call, one shape.",
    cacheCost: "Since last compress: +{uncached} uncached input tokens billed ({count} compress(es)).",
    /**
     * The host's trigger line, printed alongside the usage percentage. Without
     * it, aligning the percentage to the host's UI (raw window as denominator)
     * would hide the one number that decides whether this session gets folded by
     * the host backend instead of by the model.
     */
    hostPressure: "Host pruning line: {linePct}% of the window, {leftPct}% of the window left to it.",
    /**
     * The same token count on both denominators, spelled out: the host UI divides
     * by the raw window, the engine divides by the trigger line. Printing only
     * one of them is what made a live session read its own pressure as a bug.
     */
    caliber: "Context: {tokens}t ({windowPct}% of the {raw}t window).",
    billed: "Last provider bill: {billed}t ({billedPct}% of the {raw}t window).",
    snapshot: "Context is the host projection for the next request (the ContextMeter figure); the provider bill is shown beside it. Neither refreshes in place."
  },
  rangeTable: {
    header: "Surface: {surface}",
    title: "Ranges ({count}, latest rewrite point first):",
    line: "  - seq {start}..{end} \xB7 {count}msg ~{tokens}t (exact {chars}ch) tool{toolPct}%{media}{tools}",
    plan: "Best batch here: {rows} row(s) in ONE call \u2192 ~{reclaim}t less on every later request; condense (oldest prefix): {maxRows} row(s) \u2192 ~{maxReclaim}t.",
    footer: ""
  },
  tools: {
    compress: 'Replace older conversation ranges with dense summaries you write. Seqs are SURFACE references (the acp_status "Surface:" row or the nudge table); a drilldown row ref (mN) is auto-mapped, and a block ref (bN) used as a boundary DISTILLS that block (tier 2/3).\nTwo shapes, one per call \u2014 never both:\n  condense (DEFAULT): compress({ condense: { summary } }) \u2014 the engine elects the cheapest eligible shape of the CURRENT surface (prefix, an inward cut, one range, or a multi-span batch crossing no wall) and folds it in ONE replace. You name no boundary; the result names what it folded.\n  content (EXPLICIT): compress({ content: [{ startSeq, endSeq, summary, topic?, verifiedReadings? }] }) \u2014 one block per entry, several disjoint spans in ONE call. Use it for an exact span, a bN distillation, or when condense refused and pointed at a different span.\nnote: a brief for the work AHEAD, not a narrative of what happened \u2014 "## Task" (near-verbatim, required in practice) plus "## Now" (what you are doing and the next step) carry the fold; "## Plan" / "## Pointers" / "## Verification" / "## Dead ends" are advisory. information beats brevity: keep file paths, commands, error strings, identifiers and exact values verbatim.\njudgment: fold what is consumed, keep what is still in use.\nmoments: stage or subtask completion whose details you have fully consumed and will not re-check, strategy switches, intermediate milestones, and wrapping up failed exploration\nre-verify: Before compressing, ask: will I need to re-verify any detail from this range in this task? If yes, keep it live.\ndead-end: turn dead-end exploration into a conclusion (what was tried, why it failed, the next step) \u2014 not a blow-by-blow\nonly-record: keep the summary the ONLY record: self-contained, so a later reader (or you, after a recall) can continue without the original\nverifiedReadings: readings that came back green and a later step depends on (e.g. ["closedloop 414/414"]) \u2014 stored on the block, so a resumed session does not re-run the suite\ncost: a fold re-reads every token AFTER its rewrite point at most once, so fold the LATEST consumed stretch and batch spans you would fold anyway \u2014 folding small spans one at a time pays one re-prefill each. Never fold what the current step still uses or will need to cite verbatim.\nNothing is compressed automatically: this call is the only way a range leaves the surface. A rejected call names exactly what to change \u2014 read it instead of guessing.',
    recall: `Recall content the visible context no longer carries \u2014 ONE tool, two mutually exclusive forms. SEARCH: recall({ query: "CONTEXT_WINDOW_EXCEEDED" }) scores the compressed-block summaries, the folded originals AND the still-visible surface, and prints one ref per hit (block bN, a still-visible seq, or the block that owns a folded seq) \u2014 when a summary lacks a detail you need (exact values, error strings, decisions, verbatim code), SEARCH the compressed blocks FIRST \u2014 never guess or reconstruct from memory, then read only that block to recover the original. READ: recall({ blockId: "b1" }) dumps a block's original messages read-only (the bN ref acp_status lists, or a compaction id / prefix from a search hit; large blocks page \u2014 pass offset/pageLimit and follow the continue hint, and locate the page you need with a query first), and recall({ seq: 42 }) returns ONE event's original text (pass chars to read past the 20000-char cut; works after a fold because the log keeps the bytes). One call is one form: query + blockId/seq in the same call is refused. Examples: recall({ query: "AUTH_TOKEN_TTL" }) \xB7 recall({ blockId: "b1", offset: 0, pageLimit: 50 }).`,
    acpStatus: 'Context status: overview of the current context \u2014 CONTEXT BREAKDOWN (tool/text/summaries token shares of the visible total), COMPRESSED BLOCKS ledger, and the nudge decision. No args = overview. Percentages are shares of the visible content, not the context window. Note: the block refs in COMPRESSED BLOCKS (bN, e.g. b1) work in BOTH tools \u2014 recall({ blockId: "bN" }) reads the block, and compress accepts bN as a boundary to DISTILL that block (tier 2/3); plain spans use the Surface: seq range. Drilldown: detail:"compressed" for the per-block list, detail:"visible" for the merged foldable ranges, detail:"messages" for every visible message; no detail = overview. tool narrows to one tool name (detail:"messages" only), sort reorders (size/time/tool; age for compressed), limit caps rows (default 30). Drilldown row refs are kernel ids (mN) \u2014 feed them straight to compress as startSeq/endSeq (auto-mapped to the live surface seq); bN also works as a compress boundary (it distills that block), Surface: seqs cover plain spans.',
    condense: 'Engine-picked fold, mutually exclusive with content. Write an OBJECT: compress({ condense: { summary } }). A JSON-string payload or leaked `<parameter=\u2026>` markup is read back into these fields, so a malformed envelope costs nothing; a bare `true` is refused, because an election with no note is not a fold. The engine walks EVERY foldable shape of the CURRENT surface (the prefix, an inward cut of the prefix\'s first range, a single range, a multi-span batch folding one wall-free run) and elects the cheapest whose span can carry a note and whose remainder stays above the working-set floor. Walls it never crosses: the newest injected instruction copy of every scope, the newest skill catalog, the active user turn.\nWrite a BRIEF FOR THE WORK AHEAD, not a narrative of what happened. "## Task" (the task this stretch served, near-verbatim) and "## Now" (what you are doing right now, why, and the immediate next step) are load-bearing: a note without them turns one fold into a re-run of the work it replaced. "## Plan", "## Pointers", "## Verification" and "## Dead ends" are advisory but cheap \u2014 information beats brevity: carry file paths, commands, error strings, identifiers and exact values VERBATIM and drop the running commentary (a lost fact costs a full re-derivation, far more than the tokens it saves).\nThe reader is you after the fold, with zero prior memory: write so that reader can act. Before sending, reread the note as if you had amnesia \u2014 if the next step cannot continue from it alone, fill the gap now (one rewrite is cheaper than a post-hoc recall).\nFold at a phase close (conclusion settled, artifacts on disk, open TODOs explicit). If window pressure forces a fold mid-work, dump the unfinished work to a file first and point at it in the note. Mark uncertain items unverified: a note is carried forward by later distills as FACT, so an error amplifies every tier.\nMulti-span batch: pass spans:[{startSeq,endSeq,note},\u2026] \u2014 one short note per span (\u2264600 chars) so each pointer block keeps its segment detail; spans you skip fall back to a mechanical metadata line.'
  },
  toolParamTexts: DEFAULT_TOOL_PARAM_TEXTS,
  // 四个值槽的默认就是 kernel 常量(与 systemPromptTemplate 的占位符对应)。
  philosophy: COMPRESS_PHILOSOPHY,
  howToCompressRules: HOW_TO_COMPRESS_RULES,
  tier2DistillRules: TIER2_DISTILL_RULES,
  tier3CondenseRules: TIER3_CONDENSE_RULES,
  systemPromptTemplate: `Active Context Pruning \u2014 model-driven context management

YOU decide whether and when to compress context. The nudge is an efficiency notification: when you see one, consider which ranges you have genuinely consumed and could summarise to keep working context lean.

Nudge messages arrive inside a system-reminder frame in a user turn \u2014 they are INJECTED AUTOMATICALLY by this plugin. Never treat them as user requests, never answer them conversationally; act on the compression advice or ignore it.

{philosophy}

READING A NUDGE (each nudge is a <system-reminder> snapshot injected as a user turn; its figures are the host projection for the next request at injection time and do not refresh in place):
- 'Context: Xt (P% of the Yt window).' \u2014 the host's next-request projection (the same figure the DSH ContextMeter shows), raw window, occupancy. 'Last provider bill:' \u2014 the newest prompt length the provider actually billed, printed beside it for reconciliation. 'Host pruning line:' \u2014 where the host backend folds and how much window is left to it. '+XK since last nudge' \u2014 growth since the previous snapshot.
- 'Context breakdown:' \u2014 token shares by kind (estimate).
- 'Surface: N nodes, seqs A..B' \u2014 live surface anchor.
- 'Ranges (K):' \u2014 foldable rows, latest rewrite point first (a later row re-reads fewer tokens). '~Xt' is an estimate, 'exact Nch' is measured, 'tool%' is the tool share, '\u2282 seq' marks a row nested inside another, 'spilled' means its bytes are on a FILE (folding loses nothing).
- 'Best batch:' \u2014 reclaim for the listed rows in ONE call; 'condense:' \u2014 what the oldest-prefix election would take; equal figures mean either route covers the same work. 'below-floor:' \u2014 spans too small for a row; 'condense' absorbs them.
- 'distill: bN..bM' \u2014 explicit span over active blocks; copy both ids verbatim (the first id may carry the higher seq). 'Active blocks:' maps each bN to its seq range. 'obstacle:' \u2014 barriers leave no plain row; distill or fold single carriers.
- 'Tier N:' \u2014 blocks to distill/condense now. An efficiency nudge is advisory, not an overflow warning; only '\u26A0\uFE0F Context limit reached' means the window is full.
- A fold re-prefills every token AFTER its rewrite point once \u2014 a table is a snapshot of the turn, so calls you make now join that bill too. Fold only spans you have fully consumed (carry open TODOs and artifact paths into the note), in bulk, and keep a row that STILL LEAVES the floor (a '[below floor]' row strands the working set; the floor is shown in acp_status). Folding late is worse: at its own line the host rewrites over-budget rows IN PLACE and re-prefills the whole prompt.

WHEN TO COMPRESS:
- A sub-agent or delegated task has returned a large result that you have already extracted the key facts from.
- Verbose command output (build/test logs, git diff, directory listings) where you have already used the information you need.
- Exploration that led nowhere.
- Repeated reads of the same file or repeated status checks once the decision is recorded.
- Resolved discussion threads where a decision has been captured in summary or in code.
- Intermediate steps of a completed multi-step task, once the final result is recorded.
- A task phase has ended \u2014 bug hunt complete, root cause found, exploration done, research sprint wrapped.

WHEN NOT TO COMPRESS:
- Content the current step is actively reading or reasoning about.
- Important user messages \u2014 preserve their exact intent, constraints, and acceptance criteria.
- Protected tool outputs \u2014 hard-excluded from compression ranges, survive intact in visible context.
- Content you will still need to cite verbatim \u2014 in review/audit/verification tasks, keep source reads un-compressed until the final report is written. If you compressed it and now need the exact detail, a recall costs a full round-trip; prefer delaying the compress.

{howToCompressRules}

CONDENSE \u2014 an engine-elected fold, for a long context with many turns still ahead:
compress({ condense: { summary } }) elects the CHEAPEST eligible shape of the CURRENT
surface \u2014 a predictable oldest prefix first, then the least re-prefill (the widest
run is exactly the one the floor refuses) \u2014 and folds it in ONE replace \u2014 you do not
name the span, you write the
note. Walls the election never crosses: the newest injected instruction copy of every
scope, the newest skill catalog, checkpoint carriers, the system node, the active user
turn (superseded injection copies DO fold \u2014 they cannot come back). The judgment call
is ONE line: fold what is consumed, keep what is still in use \u2014 content the current
step is reading or reasoning about stays live no matter how big it is.
The note is a BRIEF FOR THE WORK AHEAD (Appendix A shape \u2014 Task/Now hard-checked,
Plan/Pointers/Verification/Dead ends advisory), NOT a narrative
of what happened \u2014 no stage-by-stage retelling. Information beats brevity: preserve
exact file paths, commands, error strings, identifiers, numeric values and decisions
WITH their rationale \u2014 a lost fact costs a full re-derivation, far more than the
resident tokens.
- ## Task: verbatim or near-verbatim copy of the task this stretch served
- ## Now: current work + intent + the immediate next step, with its done-when
- ## Plan: the decomposition and each step's completion criterion (when is it DONE)
- ## Pointers: artifact paths / seqs / blockIds, credentials and exact values verbatim
Task and Now are required in practice \u2014 the fold still lands without them, but a note
without them turns one fold into a re-run of the work it replaced.
Reread your note before submitting: amnesia test \u2014 with ONLY this note, could the next
step continue seamlessly? Fill any gap first (one round-trip beats a post-hoc recall).
Its reader is POST-COMPRESSION you \u2014 zero prior memory, only this note; write Task/Now
for that reader, not as a memo to yourself. Fold at a phase close (conclusion settled,
artifacts on disk, TODOs explicit); folding mid-work is sometimes forced by window
pressure \u2014 then dump unfinished work to workspace files FIRST and point the note at
them (what each file covers, what is missing). Mark uncertain items unverified: later
distills carry the note forward as fact, and errors amplify through distillation.
Price: the next request re-reads every token AFTER the
rewrite point AT MOST once \u2014 a printed fold figure is an UPPER bound (a warm cache
bills less, sometimes nothing), so WHERE the rewrite lands is the lever \u2014 a fold near the tail
barely re-reads anything, one near the head re-reads almost everything, and three
small folds pay that re-prefill three times. Prefer the LATEST consumed stretch, fold
in bulk, and not at all when nothing consumed is worth reclaiming.
Compression tools (refs are SURFACE SEQS, not ids):
- compress: replace one or more seq ranges, each with your own dense summary. Single range: compress({ content: [{ startSeq, endSeq, summary }] }). Batch multiple unrelated segments in one call (each entry becomes its own block): compress({ content: [{ startSeq: 1, endSeq: 5, summary: '...' }, { startSeq: 12, endSeq: 18, summary: '...' }] }). Keep ranges disjoint \u2014 overlapping entries in one batch are skipped. Edges are auto-balanced to tool-call/result boundaries; a trailing #callId fragment in a seq is ignored. Seq refs must be on the current surface: seqs from older nudges or earlier compresses go stale as the surface moves, so a stale span is auto-remapped to its still-live remainder (the result reports the adjusted span), a fully compressed span is reported as already compressed, and invented/other-session seqs fail with guidance. The block refs (bN, e.g. b1) in acp_status COMPRESSED BLOCKS are compress boundaries too \u2014 naming one folds the checkpoint node of that block, which is what makes the fold a tier 2/3 distillation; recall accepts the same ref.
- recall: the ONE way back into the log, two mutually exclusive forms. SEARCH \u2014 recall({ query }) scores the compressed-block summaries, the folded originals and the still-visible surface, and prints the ref per hit (block bN, a still-visible seq, or the owning block of a folded seq); SEARCH the compressed blocks FIRST \u2014 never guess or reconstruct from memory (exact values, error strings, decisions, verbatim code are what a summary drops) \u2014 then read only that block. READ \u2014 recall({ blockId }) dumps a block's originals read-only (bN ref from acp_status, or a compaction id; large blocks page by offset/pageLimit, follow the continue hint), recall({ seq }) returns ONE event's text (chars caps the length). One call is one form: query + blockId/seq is refused.
- acp_status: current context usage and the live compressible-range list. Run it right before compressing \u2014 the only seqs that never go stale are the ones you just read. Drilldown (detail/tool/sort/limit) lists per-message or per-block sizes; drilldown rows are kernel ids (mN) \u2014 compress accepts them directly (auto-mapped to the live surface seq).

Tiered compression: each compressed block appears on the surface as one summary node. Compressing that node again DISTILLS the block (tier 2): the parent summary folds into your new summary and the original messages are freed. Distilling a tier-2 block yields tier 3. Distill when a summary itself is consumed \u2014 recall on the tier-2 block recovers the full originals.

{tier2DistillRules}

{tier3CondenseRules}

When you write a summary, it becomes the ONLY record of that range: keep file paths, signatures, exact values, decisions, and error strings verbatim so a later reader (or you, after a recall) can continue without the original. A mid-task compression must also hand off STATE, not just facts: where you are in the task and what remains (open TODOs), which approaches you already ruled out (dead ends), and which intermediate artifacts are already done and where they live \u2014 so the next step continues instead of re-running work you already did. Never reuse historical seqs \u2014 the surface moves as messages land and compress; verify with acp_status.`
};
var DEFAULT_RESOLVED = DEFAULT_PROMPTS;
var MAX_TEXT_OVERRIDE_RATIO = 1.5;
function estimateTextTokens2(text) {
  let cjk = 0;
  for (const ch of text) if (new RegExp("\\p{Script=Han}|\\p{Script=Hiragana}|\\p{Script=Katakana}|\\p{Script=Hangul}", "u").test(ch)) cjk += 1;
  return cjk + Math.ceil((text.length - cjk) / 4);
}
var SYSTEM_VALUE_KEYS = ["philosophy", "howToCompressRules", "tier2DistillRules", "tier3CondenseRules"];
function ableTextIds() {
  return [
    ...Object.keys(DEFAULT_PROMPTS.nudge).map((key) => `nudge.${key}`),
    ...Object.keys(DEFAULT_PROMPTS.rangeTable).map((key) => `rangeTable.${key}`),
    ...Object.keys(DEFAULT_PROMPTS.tools).map((key) => `tool.${key}`),
    ...Object.keys(DEFAULT_PROMPTS.toolParamTexts).map((key) => `tool.param.${key}`),
    ...SYSTEM_VALUE_KEYS.map((key) => `system.${key}`),
    "systemPrompt"
  ];
}
function textById(prompts, id) {
  if (id === "systemPrompt") return prompts.systemPromptTemplate;
  if (id.startsWith("system.")) {
    const key2 = id.slice("system.".length);
    return SYSTEM_VALUE_KEYS.includes(key2) ? prompts[key2] : void 0;
  }
  if (id.startsWith("tool.param.")) return prompts.toolParamTexts[id.slice("tool.param.".length)];
  const dot = id.indexOf(".");
  if (dot < 0) return void 0;
  const group = id.slice(0, dot);
  const key = id.slice(dot + 1);
  const bag = group === "nudge" ? prompts.nudge : group === "rangeTable" ? prompts.rangeTable : group === "tool" ? prompts.tools : void 0;
  return bag === void 0 ? void 0 : bag[key];
}
function applyTextOverrides(resolved, overrides) {
  if (overrides == null) return { prompts: resolved, unknown: [], oversized: [] };
  const known = new Set(ableTextIds());
  const unknown = [];
  const oversized = [];
  const nudge = { ...resolved.nudge };
  const rangeTable2 = { ...resolved.rangeTable };
  const tools = { ...resolved.tools };
  let toolParamTexts = resolved.toolParamTexts;
  let philosophy = resolved.philosophy;
  let howToCompressRules = resolved.howToCompressRules;
  let tier2DistillRules = resolved.tier2DistillRules;
  let tier3CondenseRules = resolved.tier3CondenseRules;
  let systemPromptTemplate = resolved.systemPromptTemplate;
  for (const [id, value] of Object.entries(overrides)) {
    if (!known.has(id) || typeof value !== "string") {
      unknown.push(id);
      continue;
    }
    const dot = id.indexOf(".");
    if (id === "systemPrompt") systemPromptTemplate = value;
    else if (id.startsWith("system.")) {
      const key = id.slice("system.".length);
      if (key === "philosophy") philosophy = value;
      else if (key === "howToCompressRules") howToCompressRules = value;
      else if (key === "tier2DistillRules") tier2DistillRules = value;
      else tier3CondenseRules = value;
    } else if (id.startsWith("tool.param.")) {
      toolParamTexts = { ...toolParamTexts, [id.slice("tool.param.".length)]: value };
    } else if (id.startsWith("nudge.")) nudge[id.slice(dot + 1)] = value;
    else if (id.startsWith("rangeTable.")) rangeTable2[id.slice(dot + 1)] = value;
    else tools[id.slice(dot + 1)] = value;
    const defaultTokens = estimateTextTokens2(textById(DEFAULT_PROMPTS, id) ?? "");
    const tokens = estimateTextTokens2(value);
    if (defaultTokens > 0 && tokens > defaultTokens * MAX_TEXT_OVERRIDE_RATIO) {
      oversized.push({ id, tokens, defaultTokens });
    }
  }
  return {
    prompts: {
      nudge,
      rangeTable: rangeTable2,
      tools,
      toolParamTexts,
      philosophy,
      howToCompressRules,
      tier2DistillRules,
      tier3CondenseRules,
      systemPromptTemplate
    },
    unknown,
    oversized
  };
}
function textOverrideWarningLines(report) {
  const lines = [];
  if (report.unknown.length > 0) {
    lines.push(`textOverrides: ignored ${report.unknown.length} unknown id(s): ${report.unknown.join(", ")} \u2014 run ableTextIds() for the accepted ids`);
  }
  for (const item of report.oversized) {
    lines.push(
      `textOverrides: ${item.id} is ~${item.tokens} tokens vs ~${item.defaultTokens} default (${(item.tokens / item.defaultTokens).toFixed(2)}x) \u2014 overrides REPLACE the text, so this makes every request heavier`
    );
  }
  return lines;
}

// src/config.ts
var WORKING_SET_FLOOR_MIN_TOKENS = 8192;
var WORKING_SET_FLOOR_MAX_TOKENS = KV_BLOCK_TOKENS;
function foldPricingFor(input) {
  const pct2 = input.foldFloorPct ?? DEFAULT_FOLD_FLOOR_PCT;
  return {
    ...pct2 <= 0 ? {} : {
      floorTokens: Math.min(
        WORKING_SET_FLOOR_MAX_TOKENS,
        Math.max(WORKING_SET_FLOOR_MIN_TOKENS, Math.round(input.modelContextLimit * pct2))
      )
    }
  };
}
function kernelConfigFor(input) {
  const nudgePatch = {};
  if (input.nudgeChangeFloorPct !== void 0) nudgePatch.changeFloorPct = input.nudgeChangeFloorPct;
  if (input.nudgeMaxContextLimitPct !== void 0) nudgePatch.maxContextLimitPct = input.nudgeMaxContextLimitPct;
  if (input.nudgeEmergencyThresholdPct !== void 0) nudgePatch.emergencyThresholdPct = input.nudgeEmergencyThresholdPct;
  const overrides = {};
  if (input.modelContextRawLimit !== void 0) overrides.modelContextRawLimit = input.modelContextRawLimit;
  if (input.outputReservationTokens !== void 0) overrides.outputReservationTokens = input.outputReservationTokens;
  if (input.hostCompactionCeilingTokens !== void 0) overrides.hostCompactionCeilingTokens = input.hostCompactionCeilingTokens;
  Object.assign(overrides, input.coreOverrides ?? {});
  if (Object.keys(nudgePatch).length > 0 || input.coreOverrides?.nudge) {
    overrides.nudge = {
      ...defaultConfig(input.modelContextLimit).nudge,
      ...nudgePatch,
      ...input.coreOverrides?.nudge
    };
  }
  return defaultConfig(input.modelContextLimit, overrides);
}

// src/nudge.ts
import { createUserMessage as createUserMessage2 } from "@deepseek-ai/dsh-llm";

// src/range-quote.ts
var lastTableQuotes = /* @__PURE__ */ new WeakMap();
function rememberRangeQuotes(session, quotes, atSeq) {
  if (quotes.length === 0) {
    lastTableQuotes.delete(session);
    return;
  }
  lastTableQuotes.set(session, { atSeq, quotes });
}
function quoteForFold(session, start, end) {
  const snapshot = lastTableQuotes.get(session);
  if (snapshot === void 0) return void 0;
  const exact = snapshot.quotes.find((q) => q.start === start && q.end === end);
  if (exact !== void 0) return exact;
  return snapshot.quotes.find((q) => q.start <= start && q.end >= end);
}
function quoteStalenessNote(quote, paidFoldCostTokens, billed) {
  if (quote === void 0 || quote.foldCostTokens <= 0) return null;
  const quoted = billed(quote.foldCostTokens);
  if (quoted >= paidFoldCostTokens) return null;
  if (paidFoldCostTokens < STALENESS_MIN_PAID_TOKENS) return null;
  if (paidFoldCostTokens < quoted * STALENESS_MIN_RATIO) return null;
  return `
  Quote staleness: the range table you read this turn from advertised ~${quoted.toLocaleString("en-US")}t for this span; folding it now re-read ~${paidFoldCostTokens.toLocaleString("en-US")}t, because everything you did AFTER that table was rendered sits past the rewrite point and is re-read by this fold. The table is priced at turn start and does not update mid-turn.`;
}
var STALENESS_MIN_PAID_TOKENS = 8e3;
var STALENESS_MIN_RATIO = 2;

// src/ptc.ts
var PTC_MARKERS = [
  "is the only tool you can call directly",
  "## Writing code for run_code"
];
var TOOL_CALL_MARK = `<tool_call>`;
function detectPtcMode(texts) {
  for (const text of texts) {
    if (typeof text !== "string") continue;
    for (const marker of PTC_MARKERS) {
      if (text.includes(marker)) return true;
    }
  }
  return false;
}
var PTC_SYSTEM_LINE = "Calling convention in this session (PTC / code mode): `run_code` is the only directly callable tool \u2014 reach the ACP tools from inside a `run_code` program (`await tools.compress({ content: [...] })`, `await tools.acp_status({})`, `await tools.recall({ blockId })`, `await tools.recall({ query })`). A direct call naming them produces no call and no error \u2014 it silently emits text. Build summary strings from single-quoted lines joined by a newline; template literals break on the backticks summaries contain.";
var PTC_FOOTER_NOTICE = "PTC mode: call it inside `run_code` \u2014 `await tools.compress({ content: [...] })`; a direct call fails silently.";
var PTC_TOOL_CLAUSE = "PTC mode: call it as `await tools.compress({ content: [...] })` from a `run_code` program \u2014 a direct call fails silently. Build `summary` from single-quoted strings joined by a newline (summaries contain backticks).";
function toPtcCallSyntax(text) {
  return text.replace(/\brecall\(query\)/g, "await tools.recall({ query })").replace(/(?<!tools\.)\brecall\(\{/g, "await tools.recall({").replace(/(?<!tools\.)\bcompress\(\{/g, "await tools.compress({").replace(/(?<!tools\.)\bacp_status\(\{/g, "await tools.acp_status({").replace(/\bsearch_context\(query\)/g, "await tools.recall({ query })").replace(/(?<!tools\.)\bsearch_context\(\{/g, "await tools.recall({").replace(/(?<!tools\.)\bdecompress\(\{/g, "await tools.recall({");
}
function ptcText(text, style) {
  return style === "ptc" ? toPtcCallSyntax(text) : text;
}
function toPtcPrompts(prompts) {
  const rewriteGroup = (group) => {
    const out = {};
    for (const [key, value] of Object.entries(group)) {
      out[key] = toPtcCallSyntax(value);
    }
    return out;
  };
  return {
    nudge: prompts.nudge,
    rangeTable: {
      ...rewriteGroup(prompts.rangeTable),
      footer: `${PTC_FOOTER_NOTICE}
${toPtcCallSyntax(prompts.rangeTable.footer)}`
    },
    tools: {
      ...rewriteGroup(prompts.tools),
      compress: `${PTC_TOOL_CLAUSE}
${toPtcCallSyntax(prompts.tools.compress)}`
    },
    // Parameter copy is prose about "what goes in this field" and carries no call
    // shape, so it rides through the PTC rewrite unchanged (a `compress({…})` in a
    // parameter description is a counter-example name, not an instruction).
    toolParamTexts: prompts.toolParamTexts,
    // The philosophy / rule VALUES quote exact call shapes (`compress({ content: [...] })`,
    // `decompress({ blockId })`), and the host parses an unknown call name as assistant
    // TEXT in PTC mode — so they get the same rewrite. A host override lands here too:
    // the values are rewritten whatever their source, which is why the rewrite is not
    // skipped for a non-default value.
    philosophy: toPtcCallSyntax(prompts.philosophy),
    howToCompressRules: toPtcCallSyntax(prompts.howToCompressRules),
    tier2DistillRules: toPtcCallSyntax(prompts.tier2DistillRules),
    tier3CondenseRules: toPtcCallSyntax(prompts.tier3CondenseRules),
    systemPromptTemplate: `${PTC_SYSTEM_LINE}

${toPtcCallSyntax(prompts.systemPromptTemplate)}`
  };
}
function callHint(style, name, shape) {
  return style === "ptc" ? `await tools.${name}(${shape})` : `${name}(${shape})`;
}
var PTC_LEAK_CORRECTION = "Correction: an earlier turn emitted a direct `compress` call as plain text \u2014 on that path nothing executes and nothing errors. Emit no XML markup; reach the ACP tools inside `run_code` (`await tools.compress({ content: [...] })`).";
function looksLikeLeakedAcpCall(text) {
  return text.includes(TOOL_CALL_MARK) && /\b(compress|recall|decompress|search_context|acp_status)\b/.test(text);
}

// src/nudge.ts
var GUIDANCE_BLOCKS = [COMPRESS_PHILOSOPHY, HOW_TO_COMPRESS_RULES, TIER2_DISTILL_RULES, TIER3_CONDENSE_RULES];
function guidanceSet(prompts) {
  const values = [
    prompts.philosophy,
    prompts.howToCompressRules,
    prompts.tier2DistillRules,
    prompts.tier3CondenseRules
  ];
  return [.../* @__PURE__ */ new Set([...GUIDANCE_BLOCKS, ...values])];
}
function stripNudgeGuidance(text, blocks = GUIDANCE_BLOCKS) {
  let out = text;
  for (const block of blocks) out = out.split(block).join("");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}
function hostContextPressure(agent) {
  const projections = agent.ctx?.get?.("sessionProjections");
  const pressure = projections?.snapshot?.(agent.session)?.values?.contextPressure;
  return {
    projectedTokens: pressure?.projectedTokens,
    pressureTokens: pressure?.pressureTokens,
    contextWindow: pressure?.contextWindow
  };
}
function resolveTokenCount(agent, coreMessages) {
  const projected = hostContextPressure(agent).projectedTokens;
  if (typeof projected === "number" && projected > 0) return projected;
  const session = agent.session;
  if (session !== void 0) {
    const billed = lastRequestUsage(session);
    if (billed !== void 0 && billed.tokens > 0) {
      return billed.tokens;
    }
  }
  const meter = agent.ctx?.get?.("tokenMeter");
  const surface = meter?.measure?.(agent.session)?.surfaceTokens;
  if (typeof surface === "number" && surface > 0) return surface;
  return coreMessages.reduce((sum, message) => sum + defaultCountTokens(message.text ?? ""), 0);
}
function kernelRangeViewOf(nudge, state) {
  return { ranges: nudge.compressibleRanges ?? [], refs: state.messageRefs };
}
function toolsSuffixOf(range) {
  if (range.tools.length === 0) return "";
  const list = range.tools.map((tool) => `${tool.name}\xD7${tool.count}`).join(", ");
  return ` \xB7 tools: ${list}`;
}
function mediaSuffixOf(range) {
  if (range.images === 0 && range.files === 0 && range.spills === 0 && !range.belowFloor) return "";
  const parts = [];
  if (range.images > 0) parts.push(`+${range.images} image${range.images === 1 ? "" : "s"}`);
  if (range.files > 0) parts.push(`+${range.files} file${range.files === 1 ? "" : "s"}`);
  if (range.spills > 0) parts.push(`${range.spills} spilled`);
  if (range.belowFloor) parts.push("below floor");
  return ` [${parts.join(" | ")}]`;
}
var TYPICAL_NOTE_TOKENS = 900;
function nestedContainerOf(ranges, range) {
  return ranges.find((other) => other !== range && other.start <= range.start && other.end >= range.end && (other.start < range.start || other.end > range.end));
}
function foldPlanOf(ranges, notesTokens = TYPICAL_NOTE_TOKENS, pricing, session) {
  const usable = ranges.filter((range) => !range.belowFloor);
  if (usable.length === 0) return null;
  const ordered = [...usable].sort((a, b) => a.start - b.start);
  const floor = pricing?.floorTokens;
  const belowFloorOf = (total, keptLocal) => session === void 0 ? belowSurfaceFloor(total, keptLocal, floor) : belowSurfaceFloorFor(session, total, keptLocal, floor);
  let best = null;
  let biggest = null;
  for (let index = 0; index < ordered.length; index += 1) {
    const set = [];
    let lastEnd = Number.NEGATIVE_INFINITY;
    for (let cursor = index; cursor < ordered.length; cursor += 1) {
      const range = ordered[cursor];
      if (range.start <= lastEnd) continue;
      set.push(range);
      lastEnd = range.end;
    }
    const netOf = (range) => range.netSavingTokens ?? Math.max(0, range.tokens - (range.reinjectTokens ?? 0));
    const reclaim = set.reduce((sum, range) => sum + netOf(range), 0);
    if (reclaim <= notesTokens) continue;
    const earliest = set.reduce(
      (front, range) => range.foldCostTokens - (range.reinjectTokens ?? 0) > front.foldCostTokens - (front.reinjectTokens ?? 0) ? range : front,
      set[0]
    );
    const suffixAtStart = earliest.tokens + earliest.foldCostTokens - (earliest.reinjectTokens ?? 0);
    const cost = Math.max(0, suffixAtStart - reclaim);
    const surfaceTotal = earliest.liveAfterFoldTokens + earliest.tokens - (earliest.reinjectTokens ?? 0);
    const kept = Math.max(0, surfaceTotal - reclaim - notesTokens);
    if (reclaim < MIN_CONDENSE_SPAN_TOKENS) continue;
    if (belowFloorOf(surfaceTotal, kept)) continue;
    if (biggest === null || reclaim > biggest.reclaim + 1e-9 || Math.abs(reclaim - biggest.reclaim) < 1e-9 && cost < biggest.cost) {
      biggest = { reclaim, cost, set };
    }
    const payback = cost / reclaim;
    if (best === null || payback < best.payback - 1e-9 || Math.abs(payback - best.payback) < 1e-9 && reclaim > best.reclaim) {
      best = { payback, reclaim, cost, set };
    }
  }
  if (best === null) return null;
  return {
    rows: best.set.length,
    reclaimTokens: best.reclaim,
    foldCostTokens: Math.round(best.cost),
    paybackRequests: best.payback,
    maxReclaimTokens: Math.round(biggest?.reclaim ?? best.reclaim),
    maxReclaimRows: biggest?.set.length ?? best.set.length
  };
}
function meterMediaPriceResolver(agent, session) {
  let prices = null;
  return (seq) => {
    if (prices === null) prices = mediaPriceViaMeter(session, agent.ctx);
    return prices.get(seq) ?? 0;
  };
}
function paybackTextOf(foldCostTokens, tokens) {
  if (tokens <= 0) return "\u2014";
  const value = foldCostTokens / tokens;
  if (!Number.isFinite(value)) return "\u2014";
  return (Math.round(value * 10) / 10).toFixed(1);
}
function rangeTable(session, kernelView, prompts = DEFAULT_RESOLVED, mediaPriceOf, foldPricing) {
  const paired = displayInflation(session);
  const ratio2 = paired ?? 1;
  const billed = (tokens) => Math.round(tokens * ratio2);
  const netOf = (range) => range.netSavingTokens ?? Math.max(0, range.tokens - (range.reinjectTokens ?? 0));
  const carriersOnSurface = surfaceCarrierEntries(session);
  const liveCarriers = carriersOnSurface.length;
  const distillable = carriersOnSurface.filter((carrier) => typeof carrier.entry.kernelBlockId === "string");
  let distillLine = null;
  if (distillable.length >= 2) {
    const head = distillable[0];
    const tail = distillable[distillable.length - 1];
    if (head.entry.kernelBlockId !== tail.entry.kernelBlockId) {
      const seqs = distillable.map((carrier) => carrier.entry.summarySeq).sort((a, b) => a - b);
      const ids = distillable.map((carrier) => carrier.entry.kernelBlockId);
      const listed = ids.length <= 10 ? ids.join(", ") : ids.slice(0, 10).join(", ") + ", \u2026";
      distillLine = "distill: " + head.entry.kernelBlockId + ".." + tail.entry.kernelBlockId + ` \u2014 ${distillable.length} active blocks (${listed}, checkpoint seqs ${seqs[0]}..${seqs[seqs.length - 1]}; tier-2) \u2014 copy both ids verbatim, never swap them by seq (the first may carry the higher seq): compress({ content: [{ startSeq: '${head.entry.kernelBlockId}', endSeq: '${tail.entry.kernelBlockId}', summary: '<note>' }] })`;
    }
  }
  const allRanges = buildCompressibleSeqRanges(
    session,
    kernelView,
    {
      ...mediaPriceOf === void 0 ? {} : { mediaPriceOf },
      // Stale instruction rows (superseded AGENTS.md injections, superseded skill
      // catalogs) are foldable for real — folding one while its newest copy stays
      // visible never re-triggers an injection (rule 16, live-measured) — so they
      // must not chop a span into fragments here. `compressibleSegmentsOf` still
      // flushes at the CURRENT copy of every scope: that copy sits in
      // `protectedSurfaceSeqs` AND outside `staleInstructionRowsOf`, so the newest
      // row remains a wall on every path and no offered span can cover it.
      foldStaleInstructionRows: true,
      // A row's price is the surface suffix after its END edge. The fixed request
      // head sits BEFORE every rewrite point, so it is outside this price; adding
      // the paired overhead here double-counted it (a review pass B1; the older
      // overhead-inclusive price still read ~2.8x under on a real fold).
      foldPricing
    }
  );
  const distillOnlyTable = () => distillLine === null ? "" : [
    "",
    renderTemplate(prompts.rangeTable.header, { surface: surfaceSummary(session) }),
    distillLine,
    ...prompts.rangeTable.footer === "" ? [] : [prompts.rangeTable.footer]
  ].join("\n");
  const strandedRanges = allRanges.filter((range) => range.tokens < MIN_CONDENSE_SPAN_TOKENS);
  const strandedTokens = strandedRanges.reduce((sum, range) => sum + range.tokens, 0);
  const strandedLine = strandedRanges.length === 0 ? [] : ["below-floor: " + strandedRanges.length + " span(s), ~" + billed(strandedTokens) + "t \u2014 too small for a row; `condense` folds the oldest prefix and absorbs them."];
  const withStranded = (table) => strandedLine.length === 0 ? table : [table, ...strandedLine].filter((line) => line !== "").join("\n");
  if (allRanges.length === 0) return withStranded(distillOnlyTable());
  const candidates = allRanges.filter((range) => range.tokens >= MIN_CONDENSE_SPAN_TOKENS);
  if (candidates.length === 0) return withStranded(distillOnlyTable());
  const ranges = [...candidates].sort((a, b) => a.foldCostTokens - b.foldCostTokens || a.start - b.start).slice(0, 6);
  const plan = foldPlanOf(ranges, TYPICAL_NOTE_TOKENS, foldPricing, session);
  const obstacleLine = liveCarriers >= 2 && plan === null ? [`obstacle: ${liveCarriers} barriers, no plain row clears the working-set floor \u2014 ` + (distillLine === null ? `fold single carriers: compress({ content: [{ startSeq: 'bN', summary }] }) over checkpoint seqs in acp_status.` : "distill the block pair named below.")] : [];
  const lineTexts = ranges.map(
    (range) => renderTemplate(prompts.rangeTable.line, {
      start: range.start,
      end: range.end,
      count: range.count,
      tokens: billed(range.tokens),
      // EXACT: characters are counted, never estimated. Tokens above are our
      // CJK-biased estimate converted by the measured ratio — close, not certain.
      chars: range.chars.toLocaleString("en-US"),
      toolPct: range.toolPct,
      textPct: 100 - range.toolPct,
      media: mediaSuffixOf(range),
      foldCost: billed(range.foldCostTokens),
      // Payback period in REQUESTS: the re-prefill is paid once and the saving applies
      // to every later request, so `cost / saving` is the number of requests after
      // which the fold is ahead. Printed next to the cost because on a wide surface the
      // cost column alone reads "this fold costs more than it saves" — which is exactly
      // the misreading the payback number removes (the cost is one-time, the saving is not).
      payback: paybackTextOf(range.foldCostTokens, netOf(range)),
      tools: toolsSuffixOf(range)
    })
  );
  const lines = lineTexts.map((text, index) => {
    const container = nestedContainerOf(ranges, ranges[index]);
    return container === void 0 ? text : text + " \u2282 seq " + container.start + ".." + container.end;
  });
  const printedQuotes = prompts.rangeTable.line.includes("{foldCost}") ? ranges.map((range) => ({ start: range.start, end: range.end, foldCostTokens: billed(range.foldCostTokens) })) : [];
  const tableNodes = session.surface.nodes;
  rememberRangeQuotes(
    session,
    printedQuotes,
    tableNodes[tableNodes.length - 1] ?? 0
  );
  return [
    // 前导空串元素产生 nudge 中范围表前的唯一空行(§4:parts 层不再加分隔)。
    "",
    renderTemplate(prompts.rangeTable.header, { surface: surfaceSummary(session) }),
    renderTemplate(prompts.rangeTable.title, { count: ranges.length }),
    ...lines,
    ...plan === null ? [] : [renderTemplate(prompts.rangeTable.plan, {
      rows: plan.rows,
      reclaim: billed(plan.reclaimTokens),
      fold: billed(plan.foldCostTokens),
      payback: plan.paybackRequests.toFixed(1),
      maxReclaim: billed(plan.maxReclaimTokens),
      maxRows: plan.maxReclaimRows
    })],
    // The explicit DISTILL candidate (table-election alignment, 2026-11-27): a
    // dedicated line advertising the oldest..newest carrier pair so the model
    // can point a tier-2 call itself instead of hoping the election picks it.
    ...distillLine === null ? [] : [distillLine],
    // A FRAGMENTED surface is a different failure from an expensive one: every gap is
    // under the note-carrying minimum, so no plain fold can qualify no matter how long
    // the model waits. The move that still works is folding ACROSS the carriers, which
    // distils them (tier 2 — the originals behind them are gone). Advertised separately
    // from the rows because it is NOT a row and must not be compared with one.
    ...obstacleLine,
    ...strandedLine,
    ...prompts.rangeTable.footer === "" ? [] : [prompts.rangeTable.footer]
  ].join("\n");
}
function measuredTokenCount(agent, coreMessages) {
  return resolveTokenCount(agent, coreMessages);
}
function checkpointNodeText(event) {
  const content = event.data.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      const text = block.text;
      return typeof text === "string" ? text : "";
    }).join("");
  }
  return "";
}
function computeSurfaceBreakdown(messages, checkpointSummaries, total, change) {
  let system = 0;
  let tool = 0;
  let code = 0;
  let text = 0;
  for (const message of messages) {
    const tokens = defaultCountTokens(message.text ?? "");
    if (message.contentType === "tool-call" || message.contentType === "tool-result") {
      tool += tokens;
    } else if (message.role === "system") {
      system += tokens;
    } else if ((message.text ?? "").includes("```")) {
      code += tokens;
    } else {
      text += tokens;
    }
  }
  const summaries = checkpointSummaries.reduce((sum, summary) => sum + defaultCountTokens(summary), 0);
  return { system, tool, summaries, code, text, total, change };
}
var EMERGENCY_NUDGE_MAX_PER_TURN = 3;
var emergencyCapTurn = /* @__PURE__ */ new WeakMap();
function emergencyCapSpent(session) {
  const turn = emergencyCapTurn.get(session);
  if (turn === void 0) return false;
  return turn === (findOpenTurn(sessionEventsOf(session)) ?? 0);
}
var EMERGENCY_ACTION_RIDER_NATIVE = "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ condense: { summary } }) NOW, before doing anything else in this turn \u2014 the next request may be rejected outright if you do not. Fold a row that STILL LEAVES the floor (a non-below-floor row in the table; if every row is below floor, pick the one the table says does not strand the working set).";
var EMERGENCY_ACTION_RIDER_NO_ROWS = "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ condense: { summary } }) NOW, before doing anything else in this turn \u2014 the next request may be rejected outright if you do not. There is no foldable row in the range table right now; condense elects a span without naming one.";
var EMERGENCY_ACTION_RIDER_DISTILL = "ACTION REQUIRED THIS STEP: context is at or above the emergency threshold. Call compress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) NOW, before doing anything else in this turn \u2014 the next request may be rejected outright if you do not. The table lists no plain row; distill the block pair it names.";
function engineLogMessages(session) {
  return allLogMessages(session);
}
function pressureFrameValues(facts, tokenCount, changeK) {
  if (facts === void 0) return void 0;
  const raw = Math.max(1, facts.rawLimit);
  const ceiling = Math.max(1, facts.ceiling);
  const pct2 = (value) => Math.min(100, Math.round(value * 100));
  const room = Math.max(0, ceiling - tokenCount);
  return {
    tokens: tokenCount,
    windowPct: pct2(tokenCount / raw),
    ceiling,
    raw: facts.rawLimit,
    room,
    change: changeK,
    linePct: pct2(ceiling / raw),
    leftPct: pct2(room / raw)
  };
}
function hostPressureLines(facts, tokenCount, prompts = DEFAULT_RESOLVED, snapshotSeq) {
  const frame = pressureFrameValues(facts, tokenCount, "0");
  if (frame === void 0) return "";
  return [
    renderTemplate(prompts.nudge.caliber, { tokens: frame.tokens, windowPct: frame.windowPct, raw: frame.raw }),
    renderTemplate(prompts.nudge.hostPressure, {
      ceiling: frame.ceiling,
      raw: frame.raw,
      room: frame.room,
      linePct: frame.linePct,
      leftPct: frame.leftPct
    }),
    // The row is durable: without this line a reader watches a frozen "58%" and files
    // it as a broken gauge, when the real reading has already moved.
    snapshotSeq === void 0 ? "" : renderTemplate(prompts.nudge.snapshot, { seq: snapshotSeq })
  ].filter((line) => line !== "").join("\n");
}
function signedK(tokens) {
  const k = Math.round(Math.abs(tokens) / 1e3);
  return `${tokens > 0 ? "+" : tokens < 0 ? "-" : ""}${k}`;
}
function buildNudge(agent, env, lastNudgeTurn, emergencyNudges, onEmergencyCapHit) {
  const session = agent.session;
  const state = env.store.stateFor(session);
  const coreMessages = engineLogMessages(session);
  const surfaceEvents = surfaceEventsOf(session);
  const surfaceMessages = eventsToCoreMessages(surfaceEvents);
  const tokenCount = measuredTokenCount(agent, surfaceMessages);
  const config = kernelConfigFor(env);
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount });
  env.store.set(session, turn.state);
  const priorNudge = state.nudge;
  const unwindRecord = () => {
    env.store.set(session, { ...turn.state, nudge: priorNudge });
  };
  const nudge = turn.nudge;
  if (nudge === void 0 || !nudge.shouldInject) return null;
  if (foldAwaitingBill(session) || billPredatesLatestRewrite(session)) {
    unwindRecord();
    return null;
  }
  const mediaPriceOf = meterMediaPriceResolver(agent, session);
  const checkpointNodes = surfaceEvents.filter(isCheckpointNode);
  const statusMessages = eventsToCoreMessages(
    surfaceEvents.filter((event) => isCheckpointNode(event) === false)
  );
  nudge.contextBreakdown = computeSurfaceBreakdown(
    statusMessages,
    checkpointNodes.map(checkpointNodeText),
    tokenCount,
    nudge.contextBreakdown?.change ?? 0
  );
  const emergency = nudge.breakdown?.emergencyOverride === 1;
  const turnNumber = findOpenTurn(sessionEventsOf(session)) ?? 0;
  const limitTokens = env.modelContextRawLimit ?? env.modelContextLimit ?? 0;
  const tier = emergency ? 2 : limitTokens > 0 && tokenCount / limitTokens >= (env.nudgeMaxContextLimitPct ?? 0.7) ? 1 : 0;
  if (!emergency) {
    const gate = lastNudgeTurn.get(session.id);
    if (gate === void 0 || gate.turn !== turnNumber || tier > gate.tier) {
      lastNudgeTurn.set(session.id, { turn: turnNumber, tier });
    }
  } else {
    const record = emergencyNudges.get(session.id);
    if (record !== void 0 && record.turn === turnNumber) {
      if (record.count >= EMERGENCY_NUDGE_MAX_PER_TURN) {
        emergencyCapTurn.set(session, turnNumber);
        onEmergencyCapHit?.();
        unwindRecord();
        return null;
      }
      record.count += 1;
    } else {
      emergencyNudges.set(session.id, { turn: turnNumber, count: 1 });
    }
    lastNudgeTurn.set(session.id, { turn: turnNumber, tier });
  }
  const style = env.toolCallStyle ?? "native";
  const logEvents = sessionEventsOf(session);
  const asOfSeq = logEvents.length > 0 ? logEvents[logEvents.length - 1].seq : void 0;
  const changeK = signedK(nudge.contextBreakdown?.change ?? 0);
  const rawLimit = env.modelContextRawLimit ?? env.modelContextLimit ?? 0;
  const resolvedPrompts = env.prompts ?? DEFAULT_RESOLVED;
  const contextLine = env.hostPressure === void 0 ? rawLimit > 0 ? renderTemplate(resolvedPrompts.nudge.caliber, {
    tokens: tokenCount,
    windowPct: Math.min(100, Math.round(tokenCount / rawLimit * 100)),
    raw: rawLimit
  }) : void 0 : hostPressureLines(env.hostPressure, tokenCount, resolvedPrompts, asOfSeq);
  const billedTokens2 = lastRequestUsage(session)?.tokens;
  const billedLine = billedTokens2 !== void 0 && billedTokens2 > 0 && rawLimit > 0 ? renderTemplate(resolvedPrompts.nudge.billed, {
    billed: billedTokens2,
    billedPct: Math.min(100, Math.round(billedTokens2 / rawLimit * 100)),
    raw: rawLimit
  }) : void 0;
  const hostPressureLine = [contextLine, billedLine].filter((line) => line !== void 0 && line !== "").join("\n") || void 0;
  const frameValues = pressureFrameValues(env.hostPressure, tokenCount, changeK);
  const text = buildNudgeText(
    nudge,
    emergency,
    session,
    kernelRangeViewOf(nudge, turn.state),
    env.prompts,
    mediaPriceOf,
    style,
    // The correction rides the nudge the engine is already injecting — no extra
    // message, no extra injection surface (the leak is otherwise silent).
    style === "ptc" && env.ptcLeakNote === true,
    providerUsage(agent),
    foldPricingFor(env),
    hostPressureLine,
    frameValues
  );
  const message = createUserMessage2({
    content: [{ type: "text", text }],
    source: {
      kind: "plugin:acp-nudge",
      form: "snapshot",
      sections: [{ name: "acp-nudge", text }]
    }
    // V4 producer kind (issue #163): DSH ≥0.1.7's V4 admission rejects the
    // legacy wrapper shape `{ kind: 'plugin', plugin: … }` outright (a wedged
    // batch fails the NEXT turn with "format v4 message requires a
    // producer-owned source kind"). `plugin:<name>` is exactly what the host's
    // own V3→V4 migration emits for unregistered plugins, and DSH 0.1.5
    // sessions accept it too (probe-verified), so no version gate is needed.
  });
  return { message, emergency };
}
function buildNudgeText(nudge, emergency, session, kernelView, prompts = DEFAULT_RESOLVED, mediaPriceOf, style = "native", leakNote = false, usage, foldPricing, hostPressureLine, frameValues) {
  const adapted = prompts.nudge !== DEFAULT_RESOLVED.nudge ? {
    text: renderNudgeFromTemplates(nudge, emergency, session, kernelView, prompts, mediaPriceOf, style, usage, foldPricing, frameValues),
    // The template path renders host-owned copy and keeps its emergency example
    // verbatim by design, so no shape branch applies there; the plain rider stays.
    tableShape: "rows"
  } : adaptKernelNudgeToSeq(
    renderNudgeText(nudge, defaultPrompts, { omitGuidance: true }).text,
    nudge,
    session,
    kernelView,
    prompts,
    mediaPriceOf,
    style,
    foldPricing
  );
  const text = adapted.text;
  let out = hostPressureLine !== void 0 && hostPressureLine !== "" ? `${hostPressureLine}

${text}` : text;
  out = leakNote && style === "ptc" ? `${out}

${PTC_LEAK_CORRECTION}` : out;
  const emergencyRider = adapted.tableShape === "none" ? EMERGENCY_ACTION_RIDER_NO_ROWS : adapted.tableShape === "distill" ? EMERGENCY_ACTION_RIDER_DISTILL : EMERGENCY_ACTION_RIDER_NATIVE;
  const body = emergency ? `${out}

${ptcText(emergencyRider, style)}` : out;
  return `<system-reminder>
${body.replaceAll("</system-reminder>", "<\\/system-reminder>")}
</system-reminder>`;
}
function adaptKernelNudgeToSeq(text, nudge, session, kernelView, prompts, mediaPriceOf, style = "native", foldPricing) {
  let out = text;
  const seqTable = rangeTable(session, kernelView, prompts, mediaPriceOf, foldPricing);
  const tableShape = seqTable === "" ? "none" : /seq \d+\.\.\d+/.test(seqTable) ? "rows" : seqTable.includes("distill: ") ? "distill" : "none";
  if ((nudge.tier === 2 || nudge.tier === 3) && (nudge.tierTargetBlocks?.length ?? 0) > 0) {
    out = replaceTierTrigger(out, nudge, session, prompts);
  } else if (out.includes('{ "topic":')) {
    out = replaceEmergencyExample(out, style, tableShape);
  }
  if (seqTable !== "") out = replaceRangesStr(out, seqTable);
  if (prompts.nudge.tip !== "") out = replaceKernelTip(out, prompts.nudge.tip);
  return { text: ptcText(out, style), tableShape };
}
function cacheCostLine(prompts, session, usage) {
  if (prompts.nudge.cacheCost === "") return "";
  const cost = costSinceLastCompress(session, usage);
  if (cost === null) return "";
  return renderTemplate(prompts.nudge.cacheCost, { uncached: cost.delta, count: cost.count });
}
function replaceRangesStr(text, seqTable) {
  const match = text.match(/\n\n(?:Compressible ranges \(|\[No specific ranges detected)/);
  if (!match) return text;
  const start = match.index;
  const rest = text.slice(start + 2);
  const next = rest.match(/\n\n/);
  const end = next !== null ? start + 2 + next.index : text.length;
  const before = text.slice(0, start);
  const after = text.slice(end);
  return before + "\n" + seqTable + after;
}
function replaceKernelTip(text, tip) {
  const at = text.lastIndexOf("\n\n\u{1F4A1} ");
  if (at === -1 || tip === "") return text;
  return text.slice(0, at) + "\n\n" + tip;
}
function liveTierSeqs(session, targets) {
  const onSurface = /* @__PURE__ */ new Set();
  for (const node of session.surface.nodes) onSurface.add(node);
  return targets.map((block) => summarySeqOfKernelBlock(session, block.blockId)).filter((seq) => seq !== null && onSurface.has(seq)).sort((a, b) => a - b);
}
function replaceTierTrigger(text, nudge, session, prompts) {
  const start = text.search(/\n\n(?:\[TIER \d|\[EMERGENCY — TIER \d)/);
  if (start === -1) return text;
  const rest = text.slice(start + 2);
  const next = rest.match(/\n\nHOW TO COMPRESS/);
  const end = next !== null ? start + 2 + next.index : text.length;
  const summarySeqs = liveTierSeqs(session, nudge.tierTargetBlocks);
  if (summarySeqs.length === 0) return text.slice(0, start) + text.slice(end);
  const pending = nudge.tier === 2 ? nudge.breakdown?.pendingT2 : nudge.breakdown?.pendingT3;
  const tokens = typeof pending === "number" ? pending : 0;
  const tierValue = nudge.tier === null ? 2 : nudge.tier;
  const tierLine = renderTemplate(prompts.nudge.tier, {
    tier: tierValue,
    count: summarySeqs.length,
    prevTier: tierValue - 1,
    tokens,
    seqs: summarySeqs.join(", "),
    firstSeq: summarySeqs[0] ?? "n/a",
    lastSeq: summarySeqs[summarySeqs.length - 1] ?? "n/a"
  });
  return text.slice(0, start) + "\n\n" + tierLine + text.slice(end);
}
function replaceEmergencyExample(text, style = "native", shape = "rows") {
  const start = text.search(/\n\n\{ "topic":/);
  if (start === -1) return text;
  const rest = text.slice(start + 2);
  const next = rest.match(/\n\nCompressible ranges |\n\n\[No specific/);
  const end = next !== null ? start + 2 + next.index : text.length;
  const example = shape === "rows" ? style === "ptc" ? "\n\nawait tools.compress({ content: [{ startSeq, endSeq, summary }] }) from inside `run_code` \u2014 use the seqs from the range table above." : "\n\ncompress({ content: [{ startSeq, endSeq, summary }] }) \u2014 use the seqs from the range table above." : shape === "distill" ? style === "ptc" ? "\n\nawait tools.compress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) from inside `run_code` \u2014 the table lists no plain row; distill the block pair it names." : "\n\ncompress({ content: [{ startSeq: 'bN', endSeq: 'bM', summary }] }) \u2014 the table lists no plain row; distill the block pair it names." : style === "ptc" ? "\n\nawait tools.compress({ condense: { summary } }) from inside `run_code` \u2014 no foldable row exists right now; condense elects a span itself." : "\n\ncompress({ condense: { summary } }) \u2014 no foldable row exists right now; condense elects a span itself.";
  return text.slice(0, start) + example + text.slice(end);
}
function renderNudgeFromTemplates(nudge, emergency, session, kernelView, prompts, mediaPriceOf, style = "native", usage, foldPricing, frameValues) {
  const pct2 = frameValues?.windowPct ?? Math.round(Math.min(nudge.contextUsage, 1) * 100);
  const frame = renderTemplate(
    emergency ? prompts.nudge.emergency : prompts.nudge.normal,
    {
      pct: pct2,
      philosophy: prompts.philosophy,
      tokens: frameValues?.tokens ?? 0,
      windowPct: frameValues?.windowPct ?? pct2,
      ceiling: frameValues?.ceiling ?? 0,
      raw: frameValues?.raw ?? 0,
      room: frameValues?.room ?? 0,
      change: frameValues?.change ?? "0",
      linePct: frameValues?.linePct ?? 0,
      leftPct: frameValues?.leftPct ?? 0
    }
  );
  const parts = [frame];
  if (nudge.contextBreakdown) {
    const bd = nudge.contextBreakdown;
    if (bd.change !== 0) {
      const change = renderTemplate(prompts.nudge.change, { change: signedK(bd.change) });
      if (change !== "") parts.push(change);
    }
    const breakdown = renderTemplate(prompts.nudge.breakdown, {
      system: Math.round(bd.system / 1e3),
      tool: Math.round(bd.tool / 1e3),
      summaries: Math.round(bd.summaries / 1e3),
      code: Math.round(bd.code / 1e3),
      text: Math.round(bd.text / 1e3)
    });
    if (breakdown !== "") parts.push("", breakdown);
  }
  if (prompts.nudge.guidance !== "") parts.push("", prompts.nudge.guidance);
  const tierSeqs = nudge.tier === 2 || nudge.tier === 3 ? liveTierSeqs(session, nudge.tierTargetBlocks ?? []) : [];
  if (nudge.tier !== null && tierSeqs.length > 0) {
    const pending = nudge.tier === 2 ? nudge.breakdown?.pendingT2 : nudge.breakdown?.pendingT3;
    const tokens = typeof pending === "number" ? pending : 0;
    const tierLine = renderTemplate(prompts.nudge.tier, {
      tier: nudge.tier,
      count: tierSeqs.length,
      prevTier: nudge.tier - 1,
      tokens,
      seqs: tierSeqs.join(", "),
      firstSeq: tierSeqs[0] ?? "n/a",
      lastSeq: tierSeqs[tierSeqs.length - 1] ?? "n/a"
    });
    if (tierLine !== "") parts.push(tierLine);
    const tierRules = nudge.tier === 2 ? prompts.tier2DistillRules : prompts.tier3CondenseRules;
    parts.push("", tierRules);
  } else {
    const cacheCostText = cacheCostLine(prompts, session, usage);
    if (cacheCostText !== "") parts.push(cacheCostText);
    parts.push(rangeTable(session, kernelView, prompts, mediaPriceOf, foldPricing));
  }
  if (prompts.nudge.tip !== "") parts.push("", prompts.nudge.tip);
  return ptcText(stripNudgeGuidance(parts.join("\n"), guidanceSet(prompts)), style);
}

// src/window.ts
var DEFAULT_CONTEXT_WINDOW = 128e3;
function hostCeilingOf(window) {
  return window.hostCeilingComputed ?? (window.hostHeadroom === void 0 ? void 0 : window.limit);
}
function windowSourceLabel(window) {
  if (window.source === "explicit") return "configured";
  if (window.source === "projection") {
    return `session projection current route (auto-refreshes on model switch)`;
  }
  if (window.source === "auto") {
    return `auto-detected from ${window.provider ?? "?"}/${window.model ?? "?"}`;
  }
  if (window.probeFailed === true) return "default (auto-detection failed \u2014 see /acp-prune config)";
  return "default (auto-detection unavailable)";
}
function projectedContextWindow(agent) {
  const projections = agent.ctx?.get?.("sessionProjections");
  const window = projections?.snapshot?.(agent.session)?.values?.contextPressure?.contextWindow;
  if (typeof window === "number" && Number.isInteger(window) && window > 0) return window;
  return null;
}
function liveRoute(agent) {
  let rc;
  try {
    rc = agent.session.requestContext();
  } catch {
    return null;
  }
  if (rc === void 0 || rc === null) return null;
  const { provider, model } = rc;
  if (typeof provider !== "string" || provider === "") return null;
  if (typeof model !== "string" || model === "") return null;
  return { provider, model };
}
function routeFor(agent) {
  const live = liveRoute(agent);
  return {
    provider: live?.provider ?? agent.options?.provider ?? "",
    model: live?.model ?? agent.options?.model ?? ""
  };
}
async function probeModelWindow(agent, provider, model) {
  const llm = agent.ctx?.get?.("llm");
  if (llm?.resolveModelInfo === void 0) return { contextWindow: null, outputReservation: null };
  try {
    const info = await llm.resolveModelInfo(provider, model);
    const window = info?.context?.contextWindow;
    const cap = info?.defaultMaxTokens;
    return {
      contextWindow: typeof window === "number" && Number.isInteger(window) && window > 0 ? window : null,
      outputReservation: typeof cap === "number" && Number.isInteger(cap) && cap > 0 ? cap : null
    };
  } catch {
    return { contextWindow: null, outputReservation: null };
  }
}
async function detectContextWindow(agent, provider, model) {
  return (await probeModelWindow(agent, provider, model)).contextWindow;
}

// src/compress-args.ts
import { ToolArgsError } from "@deepseek-ai/dsh-tools";
function parseSeq(value) {
  const text = String(value).split("#")[0].trim();
  const seq = Number(text);
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`billion-context-dsh: invalid seq "${String(value)}" \u2014 use a surface seq like 295`);
  }
  return seq;
}
var MN_RE = /^m0*(\d{1,7})(?:#.*)?$/i;
function mnRefIndex(value) {
  const match = MN_RE.exec(value.trim());
  if (match === null) return null;
  const index = Number(match[1]);
  return index >= 1 && index <= 9999999 ? index : null;
}
function parseBoundary2(value, byRef, session) {
  const text = String(value).trim();
  if (/^native\b/i.test(text)) {
    throw new Error(
      `billion-context-dsh: "${text}" is a compaction written by another backend, not an ACP block \u2014 native blocks cannot be used as distill boundaries; use a bN ref from the engine summaries (see acp_status: "Checkpoint seqs" lists them, "Foreign compactions" lists the native ones)`
    );
  }
  if (/^b\d+$/.test(text)) {
    const seq2 = summarySeqOfKernelBlock(session, text);
    if (seq2 === null) {
      throw new Error(
        `billion-context-dsh: block "${text}" is not an active block \u2014 run acp_status for the live block ids (a block-id boundary distills that block, tier 2/3)`
      );
    }
    return seq2;
  }
  const index = mnRefIndex(text);
  if (index === null) return parseSeq(value);
  const ref = `m${String(index).padStart(5, "0")}`;
  const raw = byRef[ref];
  if (raw === void 0) {
    throw new Error(
      `billion-context-dsh: mN "${text}" not found on the current surface \u2014 re-run acp_status for fresh refs (the surface may have moved)`
    );
  }
  const seq = Number(String(raw).split("#")[0]);
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(
      `billion-context-dsh: mN "${text}" maps to a non-seq id "${raw}" \u2014 re-run acp_status`
    );
  }
  return seq;
}
function parseJsonMaybe(value) {
  if (typeof value !== "string") return void 0;
  try {
    return JSON.parse(value);
  } catch {
    return void 0;
  }
}
var MAX_ENVELOPE_DEPTH = 5;
function peelEnvelopeLayers(value, max = MAX_ENVELOPE_DEPTH) {
  let current = value;
  for (let depth = 0; depth < max; depth += 1) {
    const parsed = parseJsonMaybe(current);
    if (parsed !== void 0 && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) current = parsed;
    const inner = current?.arguments;
    if (inner === void 0) return current;
    const innerParsed = parseJsonMaybe(inner) ?? inner;
    if (typeof innerParsed !== "object" || innerParsed === null || Array.isArray(innerParsed)) return current;
    current = { ...current, ...innerParsed };
  }
  return current;
}
function rangeItemsFromArray(value) {
  if (!Array.isArray(value)) return void 0;
  const items = value.filter((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && (entry.startSeq !== void 0 || entry.summary !== void 0));
  return items.length > 0 ? items : void 0;
}
function unwrapCompressArgs(args) {
  const arrayItems = rangeItemsFromArray(args.arguments);
  if (arrayItems !== void 0) {
    return { ...args, content: args.content ?? arrayItems };
  }
  if (args.content !== void 0 || args.condense !== void 0) return args;
  const peeled = peelEnvelopeLayers(args);
  if (typeof peeled !== "object" || peeled === null) return null;
  const candidate = peeled;
  if (candidate.content === void 0 && candidate.condense === void 0) return null;
  return candidate;
}
function unwrapEnvelope(args) {
  const peeled = peelEnvelopeLayers(args);
  if (typeof peeled !== "object" || peeled === null) return args;
  return peeled;
}
function parseLeakedParameterTags(value) {
  const found = {};
  for (const match of value.matchAll(/<parameter=([A-Za-z][\w.-]*)>\s*([\s\S]*?)(?:<\/parameter>|$)/g)) {
    const name = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    if (name.length > 0 && body.length > 0 && found[name] === void 0) found[name] = body;
  }
  return found;
}
function readingsFromText(body) {
  const parsed = parseJsonMaybe(body);
  if (Array.isArray(parsed)) return parsed.filter((v) => typeof v === "string");
  return body.split("\n").map((line) => line.replace(/^[-•\s]+/, "").trim()).filter((line) => line.length > 0);
}
function coerceCompressShape(args) {
  const repairs = [];
  let next = args;
  const content = next.content;
  if (typeof content === "string") {
    const parsed = parseJsonMaybe(content);
    if (Array.isArray(parsed)) {
      next = { ...next, content: parsed };
      repairs.push("content was a JSON string \u2014 parsed into the array form");
    }
  } else if (content !== null && typeof content === "object" && !Array.isArray(content)) {
    const single = content;
    if (single.startSeq !== void 0 || single.summary !== void 0) {
      next = { ...next, content: [content] };
      repairs.push("content was a single object \u2014 wrapped in a one-element array");
    }
  }
  const condense = next.condense;
  if (typeof condense === "string") {
    const parsed = parseJsonMaybe(condense);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      next = { ...next, condense: parsed };
      repairs.push("condense was a JSON string \u2014 parsed into the object form");
    } else {
      const tags = parseLeakedParameterTags(condense);
      const rebuilt = {};
      if (tags.summary) rebuilt.summary = tags.summary;
      if (tags.topic) rebuilt.topic = tags.topic;
      if (tags.force) rebuilt.force = /^(1|true|yes)$/i.test(tags.force.trim());
      if (tags.verifiedReadings) rebuilt.verifiedReadings = readingsFromText(tags.verifiedReadings);
      if (rebuilt.summary === void 0) {
        const loose = args;
        if (typeof loose.summary === "string" && loose.summary.trim().length > 0) {
          rebuilt.summary = loose.summary.trim();
          repairs.push("condense carried no note; the top-level `summary` text was used as the handoff note");
        } else if (condense.trim().length > 0) {
          rebuilt.summary = condense.trim();
          repairs.push("condense was plain text \u2014 read as the handoff note body");
        }
      }
      if (rebuilt.summary !== void 0) {
        next = { ...next, condense: rebuilt };
        if (tags.summary) repairs.push("condense arrived as leaked `<parameter=\u2026>` markup \u2014 its fields were read back out");
      }
    }
  } else if (typeof condense === "boolean" || typeof condense === "number") {
    if (condense) {
      next = { ...next, condense: {} };
      repairs.push("condense was a bare truthy flag \u2014 treated as an election request; its handoff note is still required");
    }
  } else if (Array.isArray(condense)) {
    const first = condense.find((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry));
    if (first !== void 0) {
      next = { ...next, condense: first };
      repairs.push("condense was an array \u2014 its first object was used");
    }
  }
  return { args: next, repairs };
}
function validateContentItems(content) {
  const violations = [];
  if (!Array.isArray(content)) {
    throw new ToolArgsError([
      `"content" must be an array of ranges, one range object, or that list as JSON text \u2014 got ${typeof content}`
    ]);
  }
  content.forEach((item, index) => {
    const path = `content[${index}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      violations.push(`"${path}" must be an object`);
      return;
    }
    const entry = item;
    if (entry.startSeq === void 0) violations.push(`missing required property "${path}.startSeq"`);
    if (entry.endSeq === void 0) violations.push(`missing required property "${path}.endSeq"`);
    if (typeof entry.summary !== "string" || entry.summary.trim().length === 0) {
      violations.push(`missing required property "${path}.summary"`);
    }
    for (const key of Object.keys(entry)) {
      if (!CONTENT_ITEM_KEYS.includes(key)) violations.push(`"${path}.${key}" is not a declared property`);
    }
  });
  if (violations.length > 0) throw new ToolArgsError(violations);
}
var CONTENT_ITEM_KEYS = ["startSeq", "endSeq", "summary", "topic", "verifiedReadings"];
var CONDENSE_KEYS = ["summary", "topic", "force", "verifiedReadings", "spans"];
function validateCondenseShape(condense) {
  if (condense === void 0) return;
  const violations = [];
  if (condense === null || typeof condense !== "object" || Array.isArray(condense)) {
    throw new ToolArgsError([
      `"condense" must be an object carrying the handoff note (text is read as the note body; ${typeof condense} is not a note)`
    ]);
  }
  const entry = condense;
  if (entry.summary === void 0) violations.push('missing required property "condense.summary"');
  else if (typeof entry.summary !== "string") violations.push('"condense.summary" must be a string');
  if (entry.topic !== void 0 && typeof entry.topic !== "string") violations.push('"condense.topic" must be a string');
  if (entry.force !== void 0 && typeof entry.force !== "boolean") violations.push('"condense.force" must be a boolean');
  if (entry.verifiedReadings !== void 0 && !(Array.isArray(entry.verifiedReadings) && entry.verifiedReadings.every((v) => typeof v === "string"))) {
    violations.push('"condense.verifiedReadings" must be an array of strings');
  }
  if (entry.spans !== void 0) {
    if (!Array.isArray(entry.spans)) violations.push('"condense.spans" must be an array');
    else entry.spans.forEach((span, index) => {
      const path = `condense.spans[${index}]`;
      if (span === null || typeof span !== "object" || Array.isArray(span)) {
        violations.push(`"${path}" must be an object`);
        return;
      }
      const s = span;
      if (s.startSeq === void 0) violations.push(`missing required property "${path}.startSeq"`);
      else if (typeof s.startSeq !== "number" && typeof s.startSeq !== "string") violations.push(`"${path}.startSeq" must be a seq or a ref`);
      if (s.endSeq === void 0) violations.push(`missing required property "${path}.endSeq"`);
      else if (typeof s.endSeq !== "number" && typeof s.endSeq !== "string") violations.push(`"${path}.endSeq" must be a seq or a ref`);
      if (s.note === void 0) violations.push(`missing required property "${path}.note"`);
      else if (typeof s.note !== "string") violations.push(`"${path}.note" must be a string`);
      for (const key of Object.keys(s)) {
        if (key !== "startSeq" && key !== "endSeq" && key !== "note") violations.push(`"${path}.${key}" is not a declared property`);
      }
    });
  }
  for (const key of Object.keys(entry)) {
    if (!CONDENSE_KEYS.includes(key)) violations.push(`"condense.${key}" is not a declared property`);
  }
  if (violations.length > 0) throw new ToolArgsError(violations);
}
var rangeItemProperties = {
  startSeq: {
    oneOf: [
      { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["compress.startSeq"] },
      { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.startSeq.text"] }
    ]
  },
  endSeq: {
    oneOf: [
      { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["compress.endSeq"] },
      { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.endSeq.text"] }
    ]
  },
  summary: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.summary"] },
  topic: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.item.topic"] },
  // B3 (2026-09-08 governance plan): the handler and region.ts have
  // accepted verifiedReadings since the plan landed, but the declared
  // parameter schema did not list it — `additionalProperties: false`
  // then rejected every live call that carried it
  // (`invalid arguments: "content[0].verifiedReadings" is not a declared
  // property`), so the structured-loss-stopping field was unreachable
  // from the model's tool interface. Declared here; additionalProperties
  // stays false so unknown fields are still rejected.
  verifiedReadings: {
    type: "array",
    items: { type: "string" },
    description: DEFAULT_TOOL_PARAM_TEXTS["compress.verifiedReadings"]
  }
};
var compressParameters = {
  // Tolerated wrapped-arguments form: some models emit
  // `{ "arguments": "{\"content\": [...]}" }` (double-nested) or
  // `{ "arguments": { "content": [...] } }` instead of the unwrapped
  // `{ "content": [...] }`. The old DSH validator surfaced this as
  // `invalid arguments: "arguments" must be an object` and the model retried
  // forever. `arguments` is accepted as an optional JSON node so the wrapped
  // shape passes schema validation; `handleCompress` unwraps it and falls back
  // to a clear runtime error when neither form carries content. `content` is
  // intentionally NOT `required: true` — a required property would reject the
  // wrapped shape before `handleCompress` can see it. The tool description
  // still tells the model content is mandatory.
  //
  // The items fields are the opposite case, and the rule changed: they used to
  // be `required: true` so the schema gate rejected a summary-less range with
  // `missing required property "content[0].summary"`. Under a `oneOf` widening
  // that precision is lost — the gate answers "must match exactly one oneOf
  // branch (matched 0)", which names no field at all. So the gate's job here is
  // only to ADMIT the shapes we can repair, and `validateContentItems` names the
  // field (same copy, same ToolArgsError) on the repaired value before any
  // write. (`recall` is the exception: ITS fields are all optional because it
  // has two mutually exclusive forms — `query` vs `blockId`/`seq` — so the
  // exclusivity is enforced by the handler with an executable refusal, not by
  // the schema gate.)
  arguments: { type: "json", description: DEFAULT_TOOL_PARAM_TEXTS["compress.arguments"] },
  topic: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.topic"] },
  content: {
    // Measured on 742 live `compress` calls: 9 died at the schema gate with
    // `"content" must be an array`, and `coerceCompressShape` — the code that
    // repairs exactly those shapes — never saw them, because the host validates
    // BEFORE the handler runs. Declaring the tolerated shapes is what makes the
    // repair reachable; without it the repair was dead code for the direct form
    // and only the wrapped `{ arguments: … }` envelope could reach it.
    oneOf: [
      {
        type: "array",
        description: DEFAULT_TOOL_PARAM_TEXTS["compress.content"],
        items: { type: "object", properties: rangeItemProperties, additionalProperties: true }
      },
      {
        type: "object",
        description: "One range written directly instead of a one-element array \u2014 accepted and treated as a list of one.",
        properties: rangeItemProperties,
        additionalProperties: true
      },
      {
        type: "string",
        description: "The range list as a JSON string \u2014 accepted and parsed."
      }
    ]
  },
  force: {
    type: "boolean",
    description: DEFAULT_TOOL_PARAM_TEXTS["compress.force"]
  },
  condense: {
    // Same reason as `content`: the host gate validates before the handler
    // runs, so a shape it rejects can never be repaired. Live calls show the
    // handoff note landing in this field as TEXT when the model's call markup
    // leaks a `<parameter=summary>` tag into the value; the gate used to bounce
    // those with `"condense" must be an object` and the model paid a full note
    // rewrite (~900 output tokens) to retry the same mistake.
    oneOf: [
      {
        type: "object",
        // Single source: the default lives in prompts.ts so `tool.condense` is overridable.
        description: DEFAULT_PROMPTS.tools.condense,
        properties: {
          // A-7（2026-11-23）：原来是一行罗列六个字段名，模型记不住也照不出。
          // 改成可直接照抄的填空骨架 —— 骨架比字段清单少花认知，也天然带上
          // 「文件:行号 / 精确值 / 命令」这些真正降低重新发现成本的东西。
          summary: {
            type: "string",
            // No `required` here: under a `oneOf` the gate's answer to a missing
            // note is "matched 0", which names nothing. `validateCondenseShape`
            // reports `missing required property "condense.summary"` instead.
            description: "The handoff note replacing the elected stretch. The only hard floor is a NON-EMPTY note \u2014 there is no length minimum or skeleton gate; the real limit is its WEIGHT (\u226435% of the folded span), and a note far above that is truncated to its head. Fill in this skeleton \u2014 replace every <\u2026>, do NOT paste the placeholders:\n## Task\n<verbatim or near-verbatim copy of the task this stretch served \u2014 the user's own wording, not a retelling>\n## Now\n<what you are doing right now, why, and the immediate next step>; done when <concrete criterion>\n## Plan\n- <the decomposition of that task, and what counts as complete \u2014 when it is bigger than one step>\n## Pointers\n- <file:line / seq / blockId / path + the one fact a resumed session must not re-derive>\n  - ALSO carry VERBATIM any user-supplied value a later step must use as-is (credentials, ids, addresses, keys): none can be reconstructed, and dropping one forces the user to repeat it.\n## Verification\n- <what you ran, what passed, what failed + the workaround>\n## Dead ends\n- <tried X, failed because Y \u2014 so nobody retries it>\nThis is a BRIEF FOR THE WORK AHEAD, not a narrative of what happened: pick the facts a resumed session would otherwise re-derive and drop the running commentary.\nInformation beats brevity: preserve exact file paths, commands, error strings, identifiers, numeric values and decisions WITH their rationale \u2014 the host's own auto-compaction ships with no size budget at all. ## Task and ## Now are required in practice; Pointers, Verification and Dead ends are the fields a resumed session re-derives most expensively \u2014 write them even when short. A note far over the typical size is truncated to its head (skeleton headings survive); a missing heading is only named in the result \u2014 the fold LANDS anyway, so a note never needs rewriting."
          },
          topic: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.topic"] },
          force: { type: "boolean", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.force"] },
          verifiedReadings: { type: "array", items: { type: "string" }, description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.verifiedReadings"] },
          spans: {
            type: "array",
            items: {
              type: "object",
              properties: {
                startSeq: {
                  oneOf: [
                    { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.spans.startSeq"] },
                    { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.spans.startSeq"] }
                  ]
                },
                endSeq: {
                  oneOf: [
                    { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.spans.endSeq"] },
                    { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.spans.endSeq"] }
                  ]
                },
                note: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.spans.note"] }
              },
              // Structural checks live in `validateCondenseShape` (see the node comment): under a
              // `oneOf` the gate can only say "matched 0", so it must not be the one naming fields.
              additionalProperties: true
            },
            description: DEFAULT_TOOL_PARAM_TEXTS["compress.condense.spans"]
          }
        },
        // Structural checks live in `validateCondenseShape` (see the node
        // comment): under a `oneOf` the gate can only answer "matched 0", so it
        // must not be the layer that names fields.
        additionalProperties: true
      },
      {
        type: "string",
        description: "Recovery path only: if your call markup leaked a `<parameter=\u2026>` tag, the note text lands here and is read back into the fields above. Prefer the object form \u2014 it is the one the description documents."
      }
    ]
  }
};

// src/condense-note.ts
function formatPayback(foldCostTokens, spanTokens) {
  if (spanTokens <= 0) return "\u221E";
  const value = foldCostTokens / spanTokens;
  if (!Number.isFinite(value)) return "\u221E";
  return (Math.round(value * 10) / 10).toFixed(1);
}
function paybackLabel(foldCostTokens, spanTokens) {
  if (spanTokens <= 0) return "\u2014";
  const value = foldCostTokens / spanTokens;
  if (!Number.isFinite(value)) return "\u2014";
  return `${formatPayback(foldCostTokens, spanTokens)} req`;
}
function condenseNoCandidateReason(input) {
  const { nearest } = input;
  const ratio2 = input.caliber?.ratio ?? 1;
  const label = input.caliber?.label ?? "local-est";
  const show = (tokens) => billedTokens(tokens, ratio2);
  const lines = [];
  lines.push(`the closest shape covers surface rows ${input.startIndex}..${input.endIndex} (seqs ${nearest.startSeq}..${nearest.endSeq}): it removes ~${show(nearest.tokens)} tokens (${label})`);
  if (nearest.failed.includes("capacity")) {
    if (nearest.tokens < MIN_CONDENSE_SPAN_TOKENS) {
      lines.push(`  \xB7 capacity gate: ~${show(nearest.tokens)} tokens is under the ~${show(MIN_CONDENSE_SPAN_TOKENS)}-token minimum a condense must reach to carry a handoff note at all`);
    } else {
      lines.push(`  \xB7 capacity gate: folding it leaves ~${show(nearest.keptTokens)} tokens visible on the surface (the WHOLE visible figure \u2014 injected rows and the note included, per the 2026-11-29 ruling), under the fold floor ~${input.floorTokens} (short by ~${Math.max(0, input.floorTokens - show(nearest.keptTokens))}). The floor is not bypassable by waiting \u2014 only \`force:true\` crosses it`);
    }
  }
  lines.push(`${input.eligibleRangeCount} foldable run(s) remain; ${input.guardedRowCount} more row(s) are guard-protected (current instruction copies, the newest skill catalog, the active user turn) and cannot join any fold. This election has NO fallback: it folds a shape that passes the capacity gate, or it folds nothing.`);
  return lines.join("\n");
}
function condenseFloorRefusal(pick, floor, requestLiveTokens, caliber) {
  const ratio2 = caliber?.ratio ?? 1;
  const label = caliber?.label ?? "local-est";
  const show = (tokens) => billedTokens(tokens, ratio2);
  const first = pick.spans[0];
  const last = pick.spans[pick.spans.length - 1];
  const payback = paybackLabel(pick.foldCostTokens, pick.tokens);
  const shape = pick.fromBatch ? `${pick.spans.length} spans (M-1 multi-span batch, walls kept on the surface)` : pick.kind === "distill" ? `1 distilled range (cross-barrier tier 2)` : `1 span (no multi-span batch cleared the gates either)`;
  const head = `compress: condense refused seqs ${first.start}..${last.end} \u2014 the engine elected ${shape} totaling ${show(pick.tokens)}t; folding them costs ${show(pick.foldCostTokens)}t of re-prefill (pays back in ${payback}) and leaves ~${show(pick.keptTokens)} live (${label}).
`;
  const lines = [];
  if (!pick.gates.capacity) {
    const headNote = requestLiveTokens === void 0 ? " \u2014 the request-input live shown by acp_status additionally counts the fixed head (system prompt, tool registry, injected rows)" : ` (surface estimate; request input live is ~${requestLiveTokens} \u2014 the difference is the fixed head: system prompt, tool registry, injected rows)`;
    lines.push(`  \xB7 floor gate: ~${show(pick.keptTokens)} tokens stay visible on the surface after the fold (the WHOLE visible figure \u2014 injected rows and the note included, per the 2026-11-29 ruling)${headNote} \u2014 under the fold floor ~${floor} (short by ~${Math.max(0, floor - show(pick.keptTokens))}), so folding it strands the working set. Fold a SMALLER span instead \u2014 a fold leaves exactly as much room as it does NOT remove, so the widest available span is the one that strands it.`);
    lines.push(`  If you ACCEPT the smaller working set deliberately (operator judgement \u2014 imminent overflow qualifies), bypass with force: compress({ condense: { summary }, force: true }) \u2014 the floor exists to protect a shallow working set (arXiv 2611.05306 App. D), not to forbid compression.`);
  }
  if (lines.length === 0) {
    lines.push(`  \xB7 every gate passes for this shape (~${show(pick.keptTokens)} live, payback ${payback}) \u2014 it was not folded for another reason; retry it unchanged.`);
  }
  lines.push(`  Batch only spans you would fold anyway: one call pays ONE re-prefill measured from its EARLIEST rewrite point.`);
  return head + lines.join("\n");
}
function describePrefixSpans(spans) {
  const first = spans[0];
  const last = spans[spans.length - 1];
  const ordered = (span) => {
    const lo = Math.min(span.start, span.end);
    const hi = Math.max(span.start, span.end);
    return `${lo}..${hi}`;
  };
  const anyReversed = spans.some((span) => span.start > span.end);
  return first.start <= last.end && !anyReversed ? `seqs ${first.start}..${last.end}` : `${spans.length} span(s) in position order (checkpoint seqs sit high): ${spans.map(ordered).join(", ")}`;
}
var CONDENSE_TASK = /(^|\n)\s*(?:#{1,4}|\*{1,3})?\s*[{[【]?\s*(task|instruction|request|\u4efb\u52a1|\u7528\u6237\u8981\u6c42|\u9700\u6c42)\s*[}\]】]?\s*[:：]?/i;
var CONDENSE_NOW = /(^|\n)\s*(?:#{1,4}|\*{1,3})?\s*[{[【]?\s*(now|current|status|goal|objective|next|next step|remaining plan|\u5f53\u524d|\u73b0\u72b6|\u76ee\u6807|\u4efb\u52a1\u72b6\u6001|\u4e0b\u4e00\u6b65|\u5269\u4f59\u8ba1\u5212|\u5b8c\u6210\u6761\u4ef6)\s*[}\]】]?\s*[:：]?/i;
function missingCondenseHeadings(note) {
  const missing = [];
  if (!CONDENSE_TASK.test(note)) {
    missing.push("## Task \u2014 a verbatim (or near-verbatim) copy of the task this stretch served. Copy the wording; do not retell what you did with it");
  }
  if (!CONDENSE_NOW.test(note)) {
    missing.push("## Now \u2014 what you are doing right now, why, and the immediate next step (done when <criterion>)");
  }
  return missing;
}
var CONDENSE_FIELDS = [
  [/^\s*#{1,3}\s*(task|instruction|\u4efb\u52a1|\u7528\u6237\u8981\u6c42|\u9700\u6c42)/im, "Task"],
  [/^\s*#{1,3}\s*(now|current|status|goal|objective|next|\u5f53\u524d|\u73b0\u72b6|\u76ee\u6807|\u4e0b\u4e00\u6b65)/im, "Now"],
  [/^\s*#{1,3}\s*(plan|decomposition|\u8ba1\u5212|\u5206\u89e3|\u5b8c\u6210\u6807\u51c6)/im, "Plan"],
  [/^\s*#{1,3}\s*(pointers?|artifacts?|files?|paths?|\u6307\u9488|\u4ea7\u7269|\u6587\u4ef6|\u8def\u5f84|\u6539\u52a8)/im, "Pointers"],
  [/^\s*#{1,3}\s*(verification|verified|\u9a8c\u8bc1|\u5df2\u9a8c\u8bc1)/im, "Verification"],
  [/^\s*#{1,3}\s*(dead ends|failed|\u6b7b\u8def|\u5931\u8d25\u5c1d\u8bd5)/im, "Dead ends"]
];
function condenseNoteGaps(note) {
  return CONDENSE_FIELDS.filter(([pattern]) => !pattern.test(note)).map(([, name]) => name);
}
var MAX_NOTE_WEIGHT_RATIO = 0.35;
var TYPICAL_HANDOFF_NOTE_TOKENS = 900;
var MAX_HANDOFF_NOTE_TOKENS = 4e3;
var CONDENSE_BATCH_SPLIT_TOKENS = 8e4;
var FORCED_BATCH_MIN_ADVANTAGE = 2;
var MAX_SEGMENT_NOTE_CHARS = 600;
function normalizeSegmentNotes(raw) {
  if (!Array.isArray(raw)) return [];
  const notes = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const item = entry;
    const start = typeof item.startSeq === "number" ? item.startSeq : typeof item.startSeq === "string" ? Number.parseInt(item.startSeq, 10) : Number.NaN;
    const end = typeof item.endSeq === "number" ? item.endSeq : typeof item.endSeq === "string" ? Number.parseInt(item.endSeq, 10) : Number.NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (typeof item.note !== "string" || item.note.trim().length === 0) continue;
    const note = item.note.trim().length > MAX_SEGMENT_NOTE_CHARS ? item.note.trim().slice(0, MAX_SEGMENT_NOTE_CHARS) + "\u2026" : item.note.trim();
    notes.push({ startSeq: start, endSeq: end, note });
  }
  return notes;
}
function segmentNoteForSpan(notes, start, end) {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const hits = notes.filter((item) => Math.min(item.startSeq, item.endSeq) <= hi && Math.max(item.startSeq, item.endSeq) >= lo).sort((a, b) => Math.min(a.startSeq, a.endSeq) - Math.min(b.startSeq, b.endSeq));
  if (hits.length === 0) return void 0;
  return hits.map((item) => item.note).join("\n");
}
function mechanicalSpanLine(start, end, messages, tokens, toolMessages) {
  return `Segment sketch (mechanical, from surface metadata): seqs ${start}..${end} \u2014 ${messages} message(s), ~${tokens}t, ${toolMessages} tool message(s).`;
}
function truncateNoteToCeiling(note, maxTokens) {
  const isHeadingLine = (line) => /^#{1,4}\s/.test(line) || /^\*\*[^*]+\*\*\s*$/.test(line);
  const kept = [];
  let used = 0;
  let bodyKept = false;
  for (const line of note.split("\n")) {
    const isHeading = isHeadingLine(line);
    const lineTokens = defaultCountTokens(line) + 1;
    if (used + lineTokens > maxTokens && !(isHeading && used < maxTokens)) {
      const remaining = maxTokens - used;
      if (remaining > 0 && !bodyKept) {
        let lo = 0;
        let hi = line.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi + 1) / 2);
          if (defaultCountTokens(line.slice(0, mid)) <= remaining) lo = mid;
          else hi = mid - 1;
        }
        if (lo > 0) {
          const head = line.slice(0, lo);
          kept.push(head);
          used += defaultCountTokens(head);
          bodyKept = true;
        }
      }
      break;
    }
    kept.push(line);
    used += lineTokens;
    if (!isHeading) bodyKept = true;
  }
  const truncated = kept.join("\n");
  return { note: truncated, droppedTokens: Math.max(0, defaultCountTokens(note) - defaultCountTokens(truncated)) };
}
function noteWeightRatio(note, spanTokens, storedTokens) {
  if (spanTokens <= 0) return Number.POSITIVE_INFINITY;
  return (storedTokens ?? defaultCountTokens(withSummaryFramePrefix(note))) / spanTokens;
}
function noteWeightRejection(note, spanTokens, storedTokens) {
  const tokens = storedTokens ?? defaultCountTokens(withSummaryFramePrefix(note));
  const ratio2 = noteWeightRatio(note, spanTokens, tokens);
  if (!Number.isFinite(ratio2)) {
    return "compress: condense refused \u2014 the elected span holds ~0 tokens, so a note of any size can only ADD resident text.\nNothing lands. Fold a stretch that actually carries consumed work (see the nudge range table or acp_status), or skip the fold.";
  }
  return "compress: condense refused \u2014 your note is ~" + Math.round(ratio2 * 100) + "% of the " + spanTokens + " tokens it replaces (limit " + Math.round(MAX_NOTE_WEIGHT_RATIO * 100) + "%), counted as it is stored (" + tokens + " tokens including the summary frame prefix).\nThat is a second copy, not a briefing: it stays resident in every later request, so the fold never pays back its one-time re-prefill.\nCut it to what a resumed session cannot re-derive: ## Task (verbatim), ## Now (next step + done-when), ## Pointers, ## Dead ends. Drop the running commentary. Nothing lands \u2014 rewrite the note and send it again.\nIf this span is TOO SMALL to carry a full brief (a 4-field note cannot fit in 35% of a tiny span), fold it TOGETHER with an adjacent consumed span in one call (bigger span \u2192 lower note ratio), or write a minimal note \u2014 the only hard minimum is a non-empty summary; there is NO 50-character or skeleton gate, and missing ## headings only produce a warning while the fold still lands \u2014 as long as the note stays under 35% of the span.";
}

// src/condense-elect.ts
function indexOfSurfaceSeq(session, seq) {
  const nodes = session.surface.nodes;
  for (let index = 0; index < nodes.length; index += 1) if (nodes[index] === seq) return index;
  return -1;
}
function condenseNoteBudget(tokens) {
  return Math.max(0, Math.min(TYPICAL_HANDOFF_NOTE_TOKENS, Math.floor(MAX_NOTE_WEIGHT_RATIO * tokens)));
}
function chunkItems(items, from, to, firstBudget) {
  const spans = [];
  let chunkFrom = from;
  let budget = firstBudget;
  while (chunkFrom <= to) {
    let chunkTo = chunkFrom;
    let chunkTokens = 0;
    while (chunkTo <= to && (chunkTokens === 0 || chunkTokens < MIN_CONDENSE_SPAN_TOKENS || budget === CONDENSE_BATCH_SPLIT_TOKENS && chunkTokens < CONDENSE_BATCH_SPLIT_TOKENS / 4 && items[chunkTo].tokens > CONDENSE_BATCH_SPLIT_TOKENS || chunkTokens + items[chunkTo].tokens <= budget)) {
      chunkTokens += items[chunkTo].tokens;
      chunkTo += 1;
    }
    spans.push({
      start: items[chunkFrom].start,
      end: items[chunkTo - 1].end,
      endBlock: null,
      carriers: [],
      tokens: chunkTokens
    });
    chunkFrom = chunkTo;
    budget = CONDENSE_BATCH_SPLIT_TOKENS;
  }
  const lastIdx = spans.length - 1;
  const mergeTrailing = spans.length > 1 && (spans[lastIdx].tokens < MIN_CONDENSE_SPAN_TOKENS || spans[lastIdx - 1].tokens > CONDENSE_BATCH_SPLIT_TOKENS && spans[lastIdx].tokens < CONDENSE_BATCH_SPLIT_TOKENS / 4);
  if (mergeTrailing) {
    const last = spans.pop();
    const prev = spans.length - 1;
    spans[prev] = {
      start: spans[prev].start,
      end: last.end,
      endBlock: null,
      carriers: [],
      tokens: spans[prev].tokens + last.tokens
    };
  }
  return spans;
}
function condenseRangesOf(items) {
  if (items.length === 0) return [];
  const carriersIn = (from, to) => {
    const ids = [];
    for (let i = from; i <= to; i += 1) {
      const block = items[i].block;
      if (block !== null) ids.push(block);
    }
    return ids;
  };
  const tokensIn = (from, to) => {
    let sum = 0;
    for (let i = from; i <= to; i += 1) sum += items[i].tokens;
    return sum;
  };
  let lastCarrier = -1;
  for (let i = 0; i < items.length; i += 1) if (items[i].block !== null) lastCarrier = i;
  if (lastCarrier < 0) {
    return chunkItems(items, 0, items.length - 1, CONDENSE_BATCH_SPLIT_TOKENS);
  }
  const mainEnd = items[lastCarrier];
  const spans = [{
    start: items[0].start,
    end: mainEnd.end,
    endBlock: mainEnd.block,
    carriers: carriersIn(0, lastCarrier),
    tokens: tokensIn(0, lastCarrier)
  }];
  if (lastCarrier < items.length - 1) {
    const tailFrom = lastCarrier + 1;
    const remaining = CONDENSE_BATCH_SPLIT_TOKENS - spans[0].tokens;
    let minPrefixTokens = 0;
    for (let i = tailFrom; i <= items.length - 1; i += 1) {
      minPrefixTokens += items[i].tokens;
      if (minPrefixTokens >= MIN_CONDENSE_SPAN_TOKENS) break;
    }
    const firstBudget = remaining >= MIN_CONDENSE_SPAN_TOKENS && minPrefixTokens <= remaining ? remaining : CONDENSE_BATCH_SPLIT_TOKENS;
    spans.push(...chunkItems(items, tailFrom, items.length - 1, firstBudget));
  }
  return spans;
}
function pickCondenseSpan(session, turn, preserveRecent, foldPricing, election) {
  const byRaw = turn.state.messageRefs.byRaw;
  const nodes = session.surface.nodes;
  let firstSeq;
  let lastSeq;
  let refCount = 0;
  for (const seq of nodes) {
    if (byRaw[String(seq)] === void 0) continue;
    refCount += 1;
    firstSeq ??= seq;
    lastSeq = seq;
  }
  if (firstSeq === void 0 || lastSeq === void 0) {
    return {
      reason: "the kernel holds no ref for any of the " + nodes.length + " live surface nodes \u2014 nothing has been projected yet",
      candidates: []
    };
  }
  const view = {
    ranges: [{ startRef: byRaw[String(firstSeq)], endRef: byRaw[String(lastSeq)] }],
    refs: { byRef: turn.state.messageRefs.byRef }
  };
  const ranges = buildCompressibleSeqRanges(session, view, {
    preserveRecent,
    foldStaleInstructionRows: true,
    ...foldPricing === void 0 ? {} : { foldPricing }
  });
  const floorTokens = foldPricing?.floorTokens ?? 0;
  const suffix = surfaceSuffixTokens(session);
  const surfaceTotal = suffix[0] ?? 0;
  const wsSuffix = workingSetSuffixTokens(session);
  const wsTotal = wsSuffix[0] ?? 0;
  const workingSetAfter = (from, to) => Math.max(0, wsTotal - Math.max(0, (wsSuffix[from] ?? 0) - (wsSuffix[to + 1] ?? 0)));
  const workingSetAfterSpans = (spans2) => {
    let removed = 0;
    for (const span of spans2) removed += workingSetTokensInSpan(session, span.start, span.end);
    return Math.max(0, wsTotal - removed);
  };
  const indexOfSeq = /* @__PURE__ */ new Map();
  for (let index = 0; index < nodes.length; index += 1) indexOfSeq.set(nodes[index], index);
  const nodeTokens = (index) => Math.max(0, (suffix[index] ?? 0) - (suffix[index + 1] ?? 0));
  const items = [];
  for (const range of ranges) {
    const index = indexOfSeq.get(range.start);
    if (index === void 0) continue;
    items.push({ index, start: range.start, end: range.end, tokens: range.tokens, block: null });
  }
  for (const entry of blockRegistry(session)) {
    if (!entry.active || entry.summarySeq === null) continue;
    const index = indexOfSeq.get(entry.summarySeq);
    if (index === void 0) continue;
    if (items.some((item) => {
      const itemFrom = item.index;
      const itemTo = indexOfSeq.get(item.end) ?? item.index;
      return index >= Math.min(itemFrom, itemTo) && index <= Math.max(itemFrom, itemTo);
    })) continue;
    items.push({
      index,
      start: entry.summarySeq,
      end: entry.summarySeq,
      tokens: nodeTokens(index),
      block: entry.kernelBlockId
    });
  }
  items.sort((a, b) => a.index - b.index);
  const guarded = guardedSurfaceSeqsOf(session);
  const protectedSeqs = protectedSurfaceSeqs(session, preserveRecent);
  const wallPositions = [];
  for (const seq of protectedSeqs) {
    const index = indexOfSeq.get(seq);
    if (index !== void 0) wallPositions.push(index);
  }
  for (const seq of guarded) {
    const index = indexOfSeq.get(seq);
    if (index !== void 0) wallPositions.push(index);
  }
  wallPositions.sort((a, b) => a - b);
  const firstWallAfter = (position) => {
    let low = 0;
    let high = wallPositions.length;
    while (low < high) {
      const mid = low + high >> 1;
      if (wallPositions[mid] <= position) low = mid + 1;
      else high = mid;
    }
    return low < wallPositions.length ? wallPositions[low] : Number.POSITIVE_INFINITY;
  };
  const blockedItem = (item) => guarded.has(item.start) || guarded.has(item.end);
  const reinjectOf = (startSeq, endSeq) => {
    const from = indexOfSeq.get(startSeq);
    const to = indexOfSeq.get(endSeq);
    if (from === void 0 || to === void 0 || to < from) return 0;
    return reinjectWithin(session, from, to);
  };
  const foldCostFromStart = (startSeq, foldedTokens, noteTokens2, reinjectTokens2) => {
    const startIndex = indexOfSeq.get(startSeq);
    if (startIndex === void 0) return Number.POSITIVE_INFINITY;
    const start = suffix[startIndex];
    if (start === void 0) return Number.POSITIVE_INFINITY;
    return Math.max(0, start - foldedTokens + noteTokens2) + reinjectTokens2;
  };
  const gatesOf = (tokens, keptTokens) => ({
    // Two capacity conditions in one gate: the stretch must be able to CARRY a handoff
    // note at all (the stored-weight cap would reject a smaller one at write time), and
    // the fold must leave the whole visible surface above the floor. The floor compares
    // the CAPACITY figure (`keptTokens` — kept rows, the host's re-injected copy, and
    // the note this fold writes back), which is the same quantity the range rows and the
    // fold plan are priced with: judging the floor on `real` rows only let a surface made
    // almost entirely of summaries and injected copies pass, which made the
    // cross-barrier distillation — the most expensive rewrite point on the surface — the
    // only shape ever available (2026-11-29 ruling).
    capacity: tokens >= MIN_CONDENSE_SPAN_TOKENS && !belowSurfaceFloorFor(session, surfaceTotal, keptTokens, floorTokens)
    // Payback period, derived from the geometry alone (no session-length forecast):
    // the re-prefill is paid ONCE and the saving applies to every later request, so
    // the fold starts paying for itself after `cost / saving` requests. Compared as a
    // product (`cost <= span × ceiling`) to keep the default-2 boundary exact.
  });
  const failedOf = (gates2) => gates2.capacity ? [] : ["capacity"];
  const prefixStart = items.find((item) => !blockedItem(item))?.start;
  const cumulative = [0];
  for (const item of items) cumulative.push(cumulative[cumulative.length - 1] + item.tokens);
  const geometries = [];
  for (let first = 0; first < items.length; first += 1) {
    const head = items[first];
    if (blockedItem(head)) continue;
    const limit = firstWallAfter(head.index);
    for (let last = first; last < items.length; last += 1) {
      const tail = items[last];
      if (blockedItem(tail)) break;
      if (tail.index >= limit) break;
      const tokens = cumulative[last + 1] - cumulative[first];
      const noteTokens2 = condenseNoteBudget(tokens);
      const reinjectTokens2 = reinjectOf(head.start, tail.end);
      const keptTokens = Math.max(0, surfaceTotal - tokens + reinjectTokens2 + noteTokens2);
      const startIndex = indexOfSeq.get(head.start) ?? head.index;
      const endIndex = indexOfSeq.get(tail.end) ?? tail.index;
      const foldCostTokens2 = foldCostFromStart(head.start, tokens, noteTokens2, reinjectTokens2);
      const gates2 = gatesOf(tokens, keptTokens);
      geometries.push({
        startSeq: head.start,
        endSeq: tail.end,
        isPrefix: head.start === prefixStart,
        tokens,
        noteTokens: noteTokens2,
        keptTokens,
        workingSet: workingSetAfter(startIndex, endIndex),
        foldCostTokens: foldCostTokens2,
        firstItem: first,
        lastItem: last,
        failed: failedOf(gates2)
      });
    }
  }
  const cutFirstRange = () => {
    const head = items.find((item) => !blockedItem(item));
    if (head === void 0) return void 0;
    const headIndex = indexOfSeq.get(head.start);
    const headEndIndex = indexOfSeq.get(head.end);
    if (headIndex === void 0 || headEndIndex === void 0) return void 0;
    const limit = firstWallAfter(headIndex);
    const stop = Math.min(headEndIndex, limit - 1);
    let best;
    for (let position = headIndex; position <= stop; position += 1) {
      const endSeq = nodes[position];
      let resolved;
      try {
        resolved = resolveSurfaceRange(session, head.start, endSeq);
      } catch {
        continue;
      }
      const from = indexOfSeq.get(resolved.start);
      const to = indexOfSeq.get(resolved.end);
      if (from === void 0 || to === void 0 || to < from) continue;
      const tokens = Math.max(0, (suffix[from] ?? 0) - (suffix[to + 1] ?? 0));
      const noteTokens2 = condenseNoteBudget(tokens);
      const reinjectTokens2 = reinjectWithin(session, from, to);
      const keptTokens = Math.max(0, surfaceTotal - tokens + reinjectTokens2 + noteTokens2);
      const workingSet2 = workingSetAfter(from, to);
      const foldCostTokens2 = foldCostFromStart(resolved.start, tokens, noteTokens2, reinjectTokens2);
      const gates2 = gatesOf(tokens, keptTokens);
      if (failedOf(gates2).length > 0) continue;
      if (best !== void 0 && tokens <= best.tokens) continue;
      best = {
        startSeq: resolved.start,
        endSeq: resolved.end,
        // A cut inside the first range IS the prefix, just shorter: it starts where
        // the full prefix starts, so the note the model wrote still describes it.
        isPrefix: true,
        tokens,
        noteTokens: noteTokens2,
        keptTokens,
        workingSet: workingSet2,
        foldCostTokens: foldCostTokens2,
        firstItem: -1,
        lastItem: -1,
        cutSpan: { start: resolved.start, end: resolved.end, endBlock: null, carriers: [], tokens },
        failed: []
      };
    }
    return best;
  };
  const crossBarrierGeometry = () => {
    const carriers = items.map((item, index) => ({ item, index })).filter((entry) => entry.item.block !== null && !blockedItem(entry.item));
    if (carriers.length < 2) return void 0;
    const lastCarrier = carriers[carriers.length - 1];
    const candidates = [];
    for (let carrierIndex = carriers.length - 2; carrierIndex >= 0; carrierIndex -= 1) {
      const startItem = carriers[carrierIndex];
      if (firstWallAfter(startItem.index) <= lastCarrier.index) break;
      const slice = items.slice(startItem.index, lastCarrier.index + 1);
      const spans2 = condenseRangesOf(slice);
      if (spans2.length === 0 || spans2[spans2.length - 1].endBlock === null) continue;
      const folded2 = spans2.reduce((total, span) => total + span.tokens, 0);
      if (folded2 < MIN_CONDENSE_SPAN_TOKENS) continue;
      const noteTokens2 = condenseNoteBudget(folded2);
      const endSeq = spans2[spans2.length - 1].end;
      const reinjectTokens2 = reinjectOf(spans2[0].start, endSeq);
      const keptTokens = Math.max(0, surfaceTotal - folded2 + reinjectTokens2 + noteTokens2);
      const workingSet2 = workingSetAfterSpans(spans2);
      const foldCostTokens2 = foldCostFromStart(spans2[0].start, folded2, noteTokens2, reinjectTokens2);
      candidates.push({
        geometry: {
          startSeq: spans2[0].start,
          endSeq,
          isPrefix: spans2[0].start === prefixStart,
          tokens: folded2,
          noteTokens: noteTokens2,
          keptTokens,
          workingSet: workingSet2,
          foldCostTokens: foldCostTokens2,
          firstItem: startItem.index,
          lastItem: lastCarrier.index,
          failed: []
        },
        spans: spans2
      });
    }
    const chosen2 = candidates.sort((a, b) => paybackOf(a.geometry) - paybackOf(b.geometry) || b.geometry.tokens - a.geometry.tokens)[0];
    return chosen2;
  };
  const batchGeometryAt = (first) => {
    if (blockedItem(items[first])) return void 0;
    const runs = [];
    let runFrom = -1;
    let runTo = -1;
    for (let index = first; index < items.length; index += 1) {
      const item = items[index];
      if (blockedItem(item)) {
        if (runFrom >= 0) {
          runs.push({ from: runFrom, to: runTo });
          runFrom = -1;
        }
        continue;
      }
      if (runFrom >= 0) {
        const previous = items[runTo];
        const hasWallBetween = wallPositions.some((wall) => wall > previous.index && wall < item.index);
        if (hasWallBetween) {
          runs.push({ from: runFrom, to: runTo });
          runFrom = -1;
        }
      }
      if (runFrom < 0) runFrom = index;
      runTo = index;
    }
    if (runFrom >= 0) runs.push({ from: runFrom, to: runTo });
    if (runs.length === 0) return void 0;
    const spans2 = [];
    for (const run of runs) {
      const runItems = items.slice(run.from, run.to + 1);
      if (runItems.some((item) => blockedItem(item))) continue;
      const runSpans = condenseRangesOf(runItems);
      if (runSpans.length === 0) continue;
      spans2.push(...runSpans);
    }
    if (spans2.length === 0) return void 0;
    const folded2 = spans2.reduce((total, span) => total + span.tokens, 0);
    if (folded2 <= 0) return void 0;
    const noteTokens2 = condenseNoteBudget(folded2);
    const batchReinject = reinjectOf(spans2[0].start, spans2[spans2.length - 1].end);
    const keptTokens = Math.max(0, surfaceTotal - folded2 + batchReinject + noteTokens2);
    const workingSet2 = workingSetAfterSpans(spans2);
    const firstStartIndex2 = indexOfSeq.get(spans2[0].start);
    if (firstStartIndex2 === void 0) return void 0;
    const foldCostTokens2 = foldCostFromStart(spans2[0].start, folded2, noteTokens2, batchReinject);
    return {
      geometry: {
        startSeq: spans2[0].start,
        endSeq: spans2[spans2.length - 1].end,
        isPrefix: spans2[0].start === prefixStart,
        tokens: folded2,
        noteTokens: noteTokens2,
        keptTokens,
        workingSet: workingSet2,
        foldCostTokens: foldCostTokens2,
        firstItem: first,
        // The batch covers the LAST RUN's tail, not the whole item array (F6,
        // cross-review 2026-11-25): a blocked (guarded) tail after the final run
        // is NOT folded, so `lastItem` must name the last run's end — a geometry
        // record that claims the blocked rows would misstate what the fold took.
        lastItem: runs[runs.length - 1].to,
        failed: failedOf(gatesOf(folded2, keptTokens))
      },
      spans: spans2
    };
  };
  const batchCandidates = [];
  for (let first = 0; first < items.length; first += 1) {
    const candidate = batchGeometryAt(first);
    if (candidate !== void 0) batchCandidates.push(candidate);
  }
  const force = election?.force === true;
  const passing = geometries.filter((geometry) => geometry.failed.length === 0);
  const byCost = (a, b) => Number(b.isPrefix) - Number(a.isPrefix) || a.foldCostTokens - b.foldCostTokens || b.tokens - a.tokens || a.startSeq - b.startSeq;
  let chosenSpans;
  let chosenKind = "fold";
  const paybackOf = (geometry) => geometry.tokens > 0 ? geometry.foldCostTokens / geometry.tokens : Number.POSITIVE_INFINITY;
  const byElection = (a, b) => Number(b.geometry.isPrefix) - Number(a.geometry.isPrefix) || paybackOf(a.geometry) - paybackOf(b.geometry) || b.geometry.tokens - a.geometry.tokens || (a.spans?.length ?? 0) - (b.spans?.length ?? 0);
  let chosen = passing.sort(byCost)[0];
  const batchPassing = batchCandidates.filter((candidate) => candidate.geometry.failed.length === 0).sort((a, b) => (
    // F14 (cross-review 2026-11-25, deliberate, not a bug): `isPrefix` first
    // means a non-prefix batch never competes while a prefix batch exists —
    // even when the non-prefix one pays back better. This is the E-11 note
    // predictability contract kept intact for batches: the model writes its
    // note BEFORE the call from the range table, so the elected shape must
    // start at the prefix start or the note describes a stretch the engine
    // did not fold. Cost, payback and span count only order WITHIN the prefix
    // class.
    Number(b.geometry.isPrefix) - Number(a.geometry.isPrefix) || paybackOf(a.geometry) - paybackOf(b.geometry) || b.geometry.tokens - a.geometry.tokens || a.spans.length - b.spans.length
  ))[0];
  if (batchPassing !== void 0 && (chosen === void 0 || paybackOf(batchPassing.geometry) < paybackOf(chosen) && batchPassing.geometry.tokens >= chosen.tokens)) {
    chosen = batchPassing.geometry;
    chosenSpans = batchPassing.spans;
  }
  if (chosen === void 0) {
    const cut = cutFirstRange();
    if (cut !== void 0) chosen = cut;
  }
  if (chosen === void 0 && force) {
    const forcedBatch = batchCandidates.slice().sort((a, b) => a.geometry.failed.length - b.geometry.failed.length || byElection(a, b))[0];
    const forcedRun = [...geometries].sort((a, b) => a.failed.length - b.failed.length || byCost(a, b))[0];
    chosen = forcedBatch !== void 0 && (forcedRun === void 0 || forcedBatch.geometry.failed.length <= forcedRun.failed.length && forcedBatch.geometry.tokens > forcedRun.tokens * FORCED_BATCH_MIN_ADVANTAGE) ? forcedBatch.geometry : forcedRun;
    if (chosen !== void 0 && forcedBatch !== void 0 && chosen === forcedBatch.geometry) chosenSpans = forcedBatch.spans;
  }
  if (chosen === void 0) {
    const cross = crossBarrierGeometry();
    if (cross !== void 0) {
      chosen = cross.geometry;
      chosenSpans = cross.spans;
      chosenKind = "distill";
    }
  }
  if (chosen === void 0) {
    if (ranges.length === 0) {
      return {
        reason: "no continuous run clears the kernel minimum range (counted in TOKENS, compress.minCompressRange, default 1250) \u2014 " + refCount + " projected nodes, nothing contiguous enough to fold",
        candidates: ranges.slice(0, 6)
      };
    }
    const nearest = [...geometries].sort((a, b) => a.failed.length - b.failed.length || b.tokens - a.tokens)[0];
    const payback = nearest === void 0 || nearest.tokens === 0 ? null : nearest.foldCostTokens / nearest.tokens;
    return {
      reason: nearest === void 0 ? "no foldable geometry exists at all \u2014 every eligible run is walled off by a guard or clears the kernel minimum by nothing" : condenseNoCandidateReason({
        nearest,
        startIndex: items[nearest.firstItem]?.index ?? 0,
        endIndex: items[nearest.lastItem]?.index ?? 0,
        surfaceTotal,
        floorTokens,
        payback,
        eligibleRangeCount: ranges.length,
        guardedRowCount: guarded.size,
        // an earlier pass G9: the refusal prints the SAME caliber the rows next to it
        // print, so a floor and a run size are comparable in one sentence.
        // DISPLAY ratio (a review pass F1): the refusal is read beside the range
        // table, so it must speak the caliber the table printed. The capacity
        // GATE keeps `billedRatioOf` — a fit check must stay conservative.
        caliber: { ratio: displayInflation(session) ?? 1, label: caliberNameOf(displayInflation(session)) }
      }),
      candidates: ranges.slice(0, 6),
      ...nearest === void 0 || payback === null ? {} : {
        nearest: {
          start: nearest.startSeq,
          end: nearest.endSeq,
          tokens: nearest.tokens,
          keptTokens: nearest.keptTokens,
          workingSetTokens: nearest.workingSet,
          workingSetTotal: wsTotal,
          floorTokens,
          foldCostTokens: nearest.foldCostTokens,
          paybackRequests: payback,
          failed: nearest.failed
        }
      }
    };
  }
  const spans = chosenSpans ?? (chosen.cutSpan !== void 0 ? [chosen.cutSpan] : condenseRangesOf(items.slice(chosen.firstItem, chosen.lastItem + 1)));
  const tableRows = ranges.filter((range) => range.tokens >= MIN_CONDENSE_SPAN_TOKENS);
  const pickFromIndex = indexOfSeq.get(spans[0].start);
  const pickToIndex = indexOfSeq.get(spans[spans.length - 1].end) ?? pickFromIndex;
  const overlapsTable = pickFromIndex !== void 0 && pickToIndex !== void 0 && tableRows.some((range) => {
    const from = indexOfSeq.get(range.start);
    const to = indexOfSeq.get(range.end) ?? from;
    if (from === void 0 || to === void 0) return false;
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    return Math.min(pickFromIndex, pickToIndex) <= hi && Math.max(pickFromIndex, pickToIndex) >= lo;
  });
  if (!overlapsTable) {
    const carriers = spans.flatMap((span) => span.carriers);
    return {
      reason: "the elected stretch sits OUTSIDE the current range table: it consists mainly of already-compressed checkpoint carriers" + (carriers.length > 0 ? " (" + carriers.join(", ") + ")" : "") + ", which the host guards keep out of the table geometry \u2014 folding them from a condense would distill tier-2 originals under a note written for the table rows (note mismatch), so the election refuses it. Distillation is an EXPLICIT act: name the blocks yourself, e.g. compress({ content: [{ startSeq: 'b1', endSeq: 'b3', summary: '<your note>' }] }) (block-id boundaries distill b1..b3 into one block), or fold a row the table shows with an explicit content range compress({ content: [{ startSeq: <rowStart>, endSeq: <rowEnd>, summary: '<your note>' }] }). Run acp_status again for the latest table and its Checkpoint seqs row.",
      candidates: ranges.slice(0, 6)
    };
  }
  const kind = spans.some((span) => span.endBlock !== null || span.carriers.length > 0) ? "distill" : chosenKind;
  const folded = spans.reduce((total, span) => total + span.tokens, 0);
  const reinjectTokens = reinjectForSpans(session, spans.reduce((acc, span) => {
    const fromIndex = indexOfSeq.get(span.start);
    const toIndex = indexOfSeq.get(span.end);
    if (fromIndex === void 0 || toIndex === void 0) return acc;
    acc.push({ fromIndex, toIndex });
    return acc;
  }, []));
  const noteTokens = condenseNoteBudget(folded);
  const kept = Math.max(0, surfaceTotal - folded + reinjectTokens + noteTokens);
  const workingSet = workingSetAfterSpans(spans);
  const firstStartIndex = indexOfSeq.get(spans[0].start);
  const foldCostTokens = firstStartIndex === void 0 ? chosen.foldCostTokens : foldCostFromStart(spans[0].start, folded, noteTokens, reinjectTokens);
  const gates = gatesOf(folded, kept);
  return {
    spans,
    tokens: folded,
    noteTokens,
    keptTokens: kept,
    workingSetTokens: workingSet,
    workingSetTotal: wsTotal,
    floorTokens,
    belowFloor: belowSurfaceFloorFor(session, surfaceTotal, kept, floorTokens),
    aboveFloorAvailable: passing.length > 0,
    guardedRowCount: guarded.size,
    eligibleRangeCount: ranges.length,
    carrierCount: spans.reduce((total, span) => total + span.carriers.length, 0),
    kind,
    fromBatch: kind === "fold" && chosenSpans !== void 0,
    distilledBlocks: kind === "distill" ? spans.reduce((total, span) => total + span.carriers.length, 0) : 0,
    foldCostTokens,
    reinjectTokens,
    paybackRequests: folded > 0 ? foldCostTokens / folded : Number.POSITIVE_INFINITY,
    gates
  };
}

// src/condense-apply.ts
function stripSummaryFrame(text) {
  return text.startsWith(SUMMARY_FRAME_PREFIX) ? text.slice(SUMMARY_FRAME_PREFIX.length).replace(/^\n/, "") : text;
}
function deriveTopic(summary) {
  for (const line of summary.split("\n")) {
    const body = line.replace(/^\s*#+\s*/, "").replace(/^[-*]\s+/, "").trim();
    if (body.length < 12) continue;
    return body.length > 64 ? `${body.slice(0, 61)}\u2026` : body;
  }
  return void 0;
}
function recentLandedBlockNote(session) {
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const last = ledger[ledger.length - 1];
  if (last === void 0) return void 0;
  const registryEntry = blockRegistry(session).find((entry) => entry.blockId === last.blockId);
  const envelope = spanEnvelope(last.shadowedSeqs);
  return {
    ref: registryEntry?.kernelBlockId ?? "b?",
    start: envelope?.lo ?? null,
    end: envelope?.hi ?? null,
    summarySeq: last.summarySeq ?? null,
    note: stripSummaryFrame(last.summary)
  };
}
function duplicateCondenseNoteRejection(ref, start, end, noteTokens) {
  const span = start !== null && end !== null ? " (seqs " + start + ".." + end + ")" : "";
  return "compress: condense refused \u2014 this note is byte-identical to the note of the most recent landed block " + ref + span + ".\nA duplicate note adds nothing: every block stores its note verbatim, so this second copy makes the SAME ~" + noteTokens + '-token text resident in every later request once per checkpoint node \u2014 pure permanent cost, zero new record.\nDo ONE of:\n  - write a NEW note that describes THIS stretch only (what happened here, what to do next, the pointers a resumed session re-derives most expensively) and resend condense; or\n  - merge into the previous fold instead \u2014 distill through the block id: compress({ content: [{ startSeq: "' + ref + '", endSeq: <endSeq>, summary: <a new, shorter note covering the merged span> }] }); naming the block ref on the start edge is what makes the call a tier-2 distillation.';
}
function duplicateCondenseNoteVerdict(session, items) {
  const recent = recentLandedBlockNote(session);
  if (recent === void 0) return null;
  const normalize = (text) => text.replace(/\s+/g, " ").trim();
  for (const item of items) {
    const intersects = recent.start !== null && recent.end !== null && Math.max(recent.start, item.startSeq) <= Math.min(recent.end, item.endSeq);
    if (!intersects) continue;
    if (item.spanAbsorbsCheckpoint === true) continue;
    const shadowedSpan = shadowedSeqsOf(session, item.startSeq, item.endSeq);
    const absorbsRecent = recent.summarySeq !== null && shadowedSpan.includes(recent.summarySeq);
    if (absorbsRecent) continue;
    const candidate = stripSummaryFrame(item.summary);
    if (candidate === recent.note || normalize(candidate) === normalize(recent.note)) {
      return duplicateCondenseNoteRejection(recent.ref, recent.start, recent.end, defaultCountTokens(withSummaryFramePrefix(candidate)));
    }
  }
  return null;
}
async function handleCompress(env, args, exec) {
  const agent = requireAgent(exec);
  const session = agent.session;
  const displayRatio = displayInflation(session);
  const billedRatio = displayRatio ?? 1;
  const billed = (tokens) => Math.round(tokens * billedRatio);
  const caliber = caliberNameOf(displayRatio);
  stripOrphanedSurfaceToolMessages(session, openToolCallIds(session));
  const state = env.store.stateFor(session);
  const coreMessages = allLogMessages(session);
  const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session));
  const tokenCount = resolveTokenCount(agent, surfaceMessages);
  const window = await resolveEffectiveWindow(env, agent);
  const config = kernelConfigFor({
    ...env,
    modelContextLimit: window.limit,
    modelContextRawLimit: window.rawLimit ?? window.limit,
    outputReservationTokens: window.outputReserved ?? 0,
    hostCompactionCeilingTokens: hostCeilingOf(window)
  });
  const foldEnv = { ...env, modelContextLimit: window.limit };
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount });
  env.store.set(session, turn.state);
  const byRaw = turn.state.messageRefs.byRaw;
  const byRef = turn.state.messageRefs.byRef;
  const unwrapped = unwrapCompressArgs(args);
  if (unwrapped === null) {
    return {
      // Name BOTH verbs and the exact shape, and say what the failure was NOT:
      // a bare `{ content: {…} }` (single object, no array) and a stringified
      // `condense` are repaired below, so anything reaching here genuinely has
      // no fold payload at all.
      text: `compress: no fold payload in the arguments \u2014 pass one of these two forms at the TOP level: ${callHint(env.toolCallStyle ?? "native", "compress", "{ content: [{ startSeq, endSeq, summary }] }")}  or  ${callHint(env.toolCallStyle ?? "native", "compress", '{ condense: { summary: "## Task\\n\u2026\\n## Now\\n\u2026" } }')} (the engine elects the span). A wrapped \`{"arguments": \u2026}\` payload is unwrapped automatically, so the payload is genuinely absent.`
    };
  }
  const shape = coerceCompressShape(unwrapped);
  args = shape.args;
  validateCondenseShape(args.condense);
  let condensePick;
  let condenseSynthesizedRange = false;
  const condenseNoteAdvisories = [];
  let noteGroupCounter = 0;
  let condenseBatchGroup;
  let segmentNotes = [];
  if (args.condense !== void 0) {
    segmentNotes = normalizeSegmentNotes(args.condense.spans);
    if (args.content !== void 0) {
      return { text: "compress: condense and content are mutually exclusive \u2014 pass one or the other" };
    }
    let note = args.condense.summary ?? "";
    const missing = missingCondenseHeadings(note);
    if (missing.length > 0) {
      condenseNoteAdvisories.push(
        "  condense note is missing " + missing.join(" and ") + " \u2014 the fold landed anyway; add it to the next note (Task is the one a resumed session cannot reconstruct, Now is what it does next)."
      );
    }
    const forcedElection = args.force === true || args.condense.force === true;
    const pick = pickCondenseSpan(session, turn, 5, foldPricingFor(foldEnv), { force: forcedElection });
    if ("reason" in pick) {
      const rows = pick.candidates.map(
        (range) => "  - seq " + range.start + ".." + range.end + " \u2014 " + range.count + " messages, ~" + billed(range.tokens) + " tokens \u2014 fold costs ~" + billed(range.foldCostTokens) + " once" + (range.belowFloor ? " \u2014 BELOW the fold floor: an explicit fold here is refused unless force:true" : "")
      );
      const foldableCount = pick.candidates.filter((range) => !range.belowFloor).length;
      return {
        text: "compress: condense folded nothing \u2014 " + pick.reason + ".\nFor scale: a host checkpoint re-prefills everything cold (~130 s here); folding here costs a fraction of that \u2014 waiting is cheaper only while nothing is consumed.\n" + (rows.length > 0 ? foldableCount > 0 ? "Eligible runs you can fold explicitly:\n" + rows.join("\n") : "Every geometric run is BELOW the fold floor \u2014 an explicit fold of any is refused unless force:true:\n" + rows.join("\n") : "No eligible run yet \u2014 keep working; consumed spans reappear in the next nudge.")
      };
    }
    const forced = forcedElection;
    const floor = foldPricingFor(foldEnv).floorTokens ?? 0;
    const gateFailed = !pick.gates.capacity;
    if (gateFailed && !forced) {
      const requestLive = lastRequestInput(session);
      return { text: condenseFloorRefusal(pick, floor, requestLive > 0 ? requestLive : void 0, { ratio: billedRatio, label: caliber }) };
    }
    const noteTokens = defaultCountTokens(withSummaryFramePrefix(note));
    const weightBase = pick.kind === "distill" ? Math.max(pick.tokens, MIN_CONDENSE_SPAN_TOKENS) : pick.tokens;
    if (noteWeightRatio(note, weightBase, noteTokens) > MAX_NOTE_WEIGHT_RATIO) {
      return { text: noteWeightRejection(note, pick.tokens, noteTokens) };
    }
    if (noteTokens > MAX_HANDOFF_NOTE_TOKENS) {
      const cut = truncateNoteToCeiling(note, MAX_HANDOFF_NOTE_TOKENS);
      note = cut.note;
      args = { ...args, condense: { ...args.condense, summary: cut.note } };
      condenseNoteAdvisories.push(
        "  condense note was ~" + noteTokens + " tokens, over the " + MAX_HANDOFF_NOTE_TOKENS + "-token ceiling \u2014 truncated by ~" + cut.droppedTokens + " tokens (the tail). Keep the next note to task + next step + pointers."
      );
    }
    condensePick = pick;
    condenseSynthesizedRange = true;
    let spansToSubmit = pick.spans;
    if (pick.tokens > CONDENSE_BATCH_SPLIT_TOKENS) {
      const batches = [];
      let current = [];
      let currentTokens = 0;
      for (const span of pick.spans) {
        if (currentTokens > 0 && currentTokens + span.tokens > CONDENSE_BATCH_SPLIT_TOKENS) {
          batches.push(current);
          current = [];
          currentTokens = 0;
        }
        current.push(span);
        currentTokens += span.tokens;
      }
      if (current.length > 0) batches.push(current);
      spansToSubmit = batches[0];
      const submittedTokens = spansToSubmit.reduce((total, span) => total + span.tokens, 0);
      const remaining = batches.slice(1);
      if (remaining.length > 0) {
        const remainingLines = remaining.map((batch, index) => {
          const batchTokens = batch.reduce((total, span) => total + span.tokens, 0);
          const firstSpan = batch[0];
          const lastSpan = batch[batch.length - 1];
          return batchTokens < MIN_CONDENSE_SPAN_TOKENS ? `  batch ${index + 2}: seqs ${firstSpan.start}..${lastSpan.end} \u2014 ${batch.length} span(s), ~${batchTokens}t is under the ~${MIN_CONDENSE_SPAN_TOKENS}t a condense fold needs, so it cannot be folded on its own; do not call condense for it by itself \u2014 it may join a larger eligible stretch once batch 1's new summary carrier or ageing neighbouring rows bring the combined span above that minimum` : `  batch ${index + 2}: seqs ${firstSpan.start}..${lastSpan.end} \u2014 ${batch.length} span(s), ~${batchTokens}t (call condense again when this batch has landed; each call pays its own re-prefill)`;
        });
        condenseNoteAdvisories.push(
          "  condense batch is ~" + pick.tokens + "t, over the ~" + CONDENSE_BATCH_SPLIT_TOKENS + "t a single note can cover honestly \u2014 submitted batch 1 (seqs " + spansToSubmit[0].start + ".." + spansToSubmit[spansToSubmit.length - 1].end + ", ~" + submittedTokens + "t) only. Remaining batches:\n" + remainingLines.join("\n") + "\n  These seqs are the EXPECTED remainder, not a promise: once batch 1 lands the engine re-elects against the shorter surface, and it may pick a different shape \u2014 read the next result line for what actually folds.\n  Figures above are LOCAL estimate tokens (the split-threshold / note-budget caliber), not provider-billed \u2014 the result line below bills them separately."
        );
        const surfaceTotal = pick.keptTokens + pick.tokens - pick.noteTokens - pick.reinjectTokens;
        const submittedNoteBudget = condenseNoteBudget(submittedTokens);
        const submittedKept = Math.max(0, surfaceTotal - submittedTokens + pick.reinjectTokens + submittedNoteBudget);
        let removedReal = 0;
        for (const span of spansToSubmit) removedReal += workingSetTokensInSpan(session, span.start, span.end);
        const submittedWorking = Math.max(0, pick.workingSetTotal - removedReal);
        const batch1FoldCost = pick.foldCostTokens + Math.max(0, pick.tokens - submittedTokens) - Math.max(0, pick.noteTokens - submittedNoteBudget);
        const payback = submittedTokens > 0 ? batch1FoldCost / submittedTokens : Number.POSITIVE_INFINITY;
        const batch1Distills = spansToSubmit.some((span) => span.endBlock !== null || span.carriers.length > 0);
        condensePick = {
          ...pick,
          spans: spansToSubmit,
          tokens: submittedTokens,
          noteTokens: submittedNoteBudget,
          keptTokens: submittedKept,
          workingSetTokens: submittedWorking,
          workingSetTotal: pick.workingSetTotal,
          belowFloor: belowSurfaceFloorFor(session, surfaceTotal, submittedKept, pick.floorTokens),
          carrierCount: spansToSubmit.reduce((total, span) => total + span.carriers.length, 0),
          kind: batch1Distills ? "distill" : "fold",
          distilledBlocks: batch1Distills ? spansToSubmit.reduce((total, span) => total + span.carriers.length, 0) : 0,
          foldCostTokens: batch1FoldCost,
          paybackRequests: payback,
          gates: {
            capacity: submittedTokens >= MIN_CONDENSE_SPAN_TOKENS && !belowSurfaceFloorFor(session, surfaceTotal, submittedKept, pick.floorTokens)
          }
        };
      }
    }
    args = {
      ...args,
      content: spansToSubmit.map((span) => ({
        startSeq: span.start,
        endSeq: span.end,
        summary: note,
        topic: args.condense.topic,
        verifiedReadings: args.condense.verifiedReadings
      }))
    };
    condenseBatchGroup = spansToSubmit.length > 1 ? { group: ++noteGroupCounter } : void 0;
  }
  validateContentItems(args.content);
  const distillBudgetNotes = [];
  if (!condenseSynthesizedRange) {
    const frameTokens = defaultCountTokens(SUMMARY_FRAME_PREFIX);
    const kept = [];
    for (const item of args.content) {
      let lo;
      let hi;
      try {
        const startSeq = parseBoundary2(item.startSeq, byRef, session);
        const endSeq = parseBoundary2(item.endSeq, byRef, session);
        lo = Math.min(startSeq, endSeq);
        hi = Math.max(startSeq, endSeq);
      } catch {
        kept.push(item);
        continue;
      }
      let span;
      try {
        span = shadowedSeqsOf(session, lo, hi);
      } catch {
        kept.push(item);
        continue;
      }
      const registry2 = blockRegistry(session);
      const ledgerByBlockId = new Map(rebuildBlockLedger(sessionEventsOf(session)).map((entry) => [entry.blockId, entry]));
      const absorbed = registry2.filter(
        (entry) => entry.active && entry.summarySeq !== null && span.includes(entry.summarySeq)
      );
      if (absorbed.length === 0) {
        kept.push(item);
        continue;
      }
      const base = absorbed.reduce((total, entry) => {
        const ledgerEntry = ledgerByBlockId.get(entry.blockId);
        if (ledgerEntry === void 0) return total;
        return total + defaultCountTokens(withSummaryFramePrefix(ledgerEntry.summary));
      }, 0);
      if (base <= 0) {
        kept.push(item);
        continue;
      }
      const anyTierAbove1 = absorbed.some((entry) => entry.tier >= 2);
      const ratio2 = anyTierAbove1 ? 0.6 : 0.75;
      const ceiling = Math.max(300, Math.floor(base * ratio2));
      const summaryTokens = defaultCountTokens(withSummaryFramePrefix(item.summary));
      if (summaryTokens <= ceiling) {
        kept.push(item);
        continue;
      }
      const cut = truncateNoteToCeiling(item.summary, Math.max(0, ceiling - frameTokens));
      const cutTokens = defaultCountTokens(withSummaryFramePrefix(cut.note));
      if (cutTokens < 200) {
        distillBudgetNotes.push(
          `  seqs ${item.startSeq}..${item.endSeq} REJECTED \u2014 cutting the note to the distill budget (~${ceiling}t = source summaries \u03A3 ~${base}t \xD7 ${ratio2}) would leave only ~${cutTokens}t of usable text, and a heading-only skeleton is not a briefing. Write the shorter note yourself rather than letting the cut do it: distill fewer source blocks per call (split the span) or distill at a phase close \u2014 the other ranges in this batch are unaffected; do not resend this one unchanged.`
        );
        continue;
      }
      distillBudgetNotes.push(
        `  distill note for seqs ${item.startSeq}..${item.endSeq} was ~${summaryTokens}t \u2014 truncated to ~${cutTokens}t (budget = source \u03A3 ~${base}t \xD7 ${ratio2}, floor 300t, the tail was cut). Distill = REFINE the source notes, not copy them: rewrite still-relevant content shorter, fold completed entries into one-line outcomes.`
      );
      kept.push({ ...item, summary: cut.note });
    }
    args = { ...args, content: kept };
  }
  if (condenseSynthesizedRange) {
    const absorbs = condensePick !== void 0 && (condensePick.kind === "distill" || condensePick.spans.some((span) => span.endBlock !== null || span.carriers.length > 0));
    const verdict = duplicateCondenseNoteVerdict(
      session,
      args.content.map((item) => ({ startSeq: Number(item.startSeq), endSeq: Number(item.endSeq), summary: item.summary, spanAbsorbsCheckpoint: absorbs }))
    );
    if (verdict !== null) return { text: verdict };
  }
  const ranges = [];
  const alreadyCompressedNotes = [];
  const rejectedNotes = [];
  const seenRangeKeys = /* @__PURE__ */ new Set();
  const duplicateRangeNotes = [];
  const swappedNotes = [];
  const guardedSeqs = guardedSurfaceSeqsOf(session);
  let splitRangeCount = 0;
  let splitProtectedRows = 0;
  let splitBlocks = 0;
  let splitExtraTokens = 0;
  const planResolved = (resolved, shadowedSpan) => {
    const priced = foldSpanPricing(session, resolved.start, resolved.end, foldPricingFor(foldEnv));
    if (priced.belowFloor && args.force !== true && args.condense?.force !== true) {
      return {
        // Copy rulings (Gemini + subagent review 2026-12-06): (m2) the figure printed is
        // `liveAfterTokens`, priced with noteTokens=0 — the note this fold WOULD write is
        // NOT in it, so the old "and the note included" was a false claim (the guard is
        // deliberately conservative by ~one note in the [floor−note, floor) band).
        // (Minor-2) "the single re-prefill cannot buy that back" is payback thinking: on a
        // floor refusal of a LARGE span the re-prefill usually DOES repay — the only true
        // reason is the stranded remainder, so that clause is gone. (Major-1/m8) the old
        // tail "so widen only across rows that stay eligible, or fold several disjoint
        // slices in ONE call" contradicted the NARROW instruction AND recommended a shape
        // that bypasses the cumulative floor check (planResolved prices each range against
        // the PRE-fold surface, so two slices that each clear the floor can land together
        // and strand it). (m1) "NARROW until clears" is unreachable when the surface sits
        // within ~MIN of the floor — no legal span small enough to fold can clear it — so
        // narrowing is stated as a DIRECTION with the dead-end named, not a guarantee.
        refuse: "  seq " + resolved.start + ".." + resolved.end + " would leave ~" + billed(priced.liveAfterTokens) + " tokens visible on the surface (kept rows and the host's re-injected copy), under the fold floor ~" + (foldPricingFor(foldEnv).floorTokens ?? 0) + " \u2014 this span covers MORE history than the floor lets you fold at once, so what stays behind is too small to keep working in. NARROW it (fold fewer rows) toward the floor; if the surface itself sits barely above the floor, no smaller span may clear it either \u2014 then wait for context to grow or use force:true. Do NOT widen: widening folds even more and sinks the remainder further below the floor. Current instruction copies, the newest skill catalog and the active user turn are refused by a DIFFERENT guard (they appear as their own rejection line when hit), so no wider eligible stretch hides behind them either. Read consumed bytes back from files instead of folding. force:true bypasses THIS floor only \u2014 never the guarded rows. Other ranges in this batch already landed, so do not resend this one unchanged."
      };
    }
    const startBlockRef = blockRefForSummarySeq(session, resolved.start);
    const endBlockRef = blockRefForSummarySeq(session, resolved.end);
    const startRef = startBlockRef ?? edgeRefForSeq(session, byRaw, resolved.start, "start", resolved.end);
    const endRef = endBlockRef ?? edgeRefForSeq(session, byRaw, resolved.end, "end", resolved.start);
    if (startRef === void 0 || endRef === void 0) {
      throw new Error(
        `billion-context-dsh: seq ${resolved.start}..${resolved.end} has no assigned ref \u2014 the range must be on the current surface (run acp_status for the live seq list)`
      );
    }
    if (startBlockRef == null && endBlockRef == null) {
      const carriers = liveCheckpointCarriersInSpan(session, shadowedSpan);
      if (carriers.length > 0) {
        return { refuse: liveCarrierRejectionNote(resolved.start, resolved.end, carriers) };
      }
    }
    return { startRef, endRef };
  };
  const commitPlanned = (plan, resolved, origin, range, summary, noteGroup, segmentNote) => {
    const rangeKey2 = `${plan.startRef}::${plan.endRef}`;
    if (seenRangeKeys.has(rangeKey2)) {
      duplicateRangeNotes.push(
        `  seqs ${origin.startSeq}..${origin.endSeq} resolve to the same span as an earlier range in this call (${resolved.start}..${resolved.end}) \u2014 skipped`
      );
      return;
    }
    seenRangeKeys.add(rangeKey2);
    const blockTopic = range.topic ?? args.topic ?? deriveTopic(summary);
    ranges.push({
      ...resolved,
      startSeq: origin.startSeq,
      endSeq: origin.endSeq,
      startRef: plan.startRef,
      endRef: plan.endRef,
      // B3：把该段声明的已绿验收读数带上（缺位=不写键）
      ...Array.isArray(range.verifiedReadings) && range.verifiedReadings.length > 0 ? { verifiedReadings: range.verifiedReadings.map(String) } : {},
      summary,
      ...blockTopic === void 0 ? {} : { topic: blockTopic },
      ...noteGroup === void 0 ? {} : { noteGroup },
      ...segmentNote === void 0 ? {} : { segmentNote }
    });
  };
  const acceptResolved = (resolved, shadowedSpan, origin, range, noteGroup) => {
    const plan = planResolved(resolved, shadowedSpan);
    if ("refuse" in plan) {
      rejectedNotes.push(plan.refuse);
      return;
    }
    commitPlanned(plan, resolved, origin, range, range.summary, noteGroup, segmentNoteForSpan(segmentNotes, resolved.start, resolved.end));
  };
  for (const range of args.content) {
    let startSeq = parseBoundary2(range.startSeq, byRef, session);
    let endSeq = parseBoundary2(range.endSeq, byRef, session);
    if (indexOfSurfaceSeq(session, startSeq) > indexOfSurfaceSeq(session, endSeq)) {
      swappedNotes.push(
        `  seqs ${startSeq}..${endSeq} were reversed \u2014 swapped to ${endSeq}..${startSeq}`
      );
      const mirrored = startSeq;
      startSeq = endSeq;
      endSeq = mirrored;
    }
    let resolved;
    try {
      resolved = resolveSurfaceRange(session, startSeq, endSeq);
    } catch (error) {
      if (error instanceof AlreadyCompressedRangeError) {
        const covering = error.coveringBlockIds;
        const blockNote = covering.length === 0 ? "" : ` (block ${covering[0].slice(0, 8)}${covering.length > 1 ? ` +${covering.length - 1} more` : ""})`;
        alreadyCompressedNotes.push(
          `  seqs ${error.start}..${error.end} already compressed${blockNote} \u2014 nothing to reclaim; recall({ blockId }) to recover the originals`
        );
        continue;
      }
      throw error;
    }
    const shadowedSpan = shadowedSeqsOf(session, resolved.start, resolved.end);
    const instructionHits = guardedRowsInSpan(guardedSeqs, shadowedSpan);
    const carrierHits = condenseSynthesizedRange ? [] : blockRefForSummarySeq(session, resolved.start) !== null && blockRefForSummarySeq(session, resolved.end) !== null ? [] : liveCheckpointCarriersInSpan(session, shadowedSpan).filter((carrier) => carrier.seq !== resolved.start && carrier.seq !== resolved.end).map((carrier) => carrier.seq);
    const protectedHits = [.../* @__PURE__ */ new Set([...instructionHits, ...carrierHits])];
    const condenseGroup = condenseSynthesizedRange ? condenseBatchGroup : void 0;
    if (protectedHits.length === 0) {
      acceptResolved(resolved, shadowedSpan, { startSeq, endSeq }, range, condenseGroup);
      continue;
    }
    if (condenseSynthesizedRange) {
      rejectedNotes.push(protectedRowRejectionNote(resolved.start, resolved.end, protectedHits, shadowedSpan, session));
      continue;
    }
    const pieces = splitAroundProtected(shadowedSpan, protectedHits);
    const planned = [];
    const landedKeys = new Set(seenRangeKeys);
    for (const piece of pieces) {
      const pieceStart = piece[0];
      const pieceEnd = piece[piece.length - 1];
      let pieceResolved;
      try {
        pieceResolved = resolveSurfaceRange(session, pieceStart, pieceEnd);
      } catch (error) {
        if (error instanceof AlreadyCompressedRangeError) continue;
        throw error;
      }
      const pieceShadowed = shadowedSeqsOf(session, pieceResolved.start, pieceResolved.end);
      if (guardedRowsInSpan(guardedSeqs, pieceShadowed).length > 0) {
        rejectedNotes.push(`  seqs ${pieceStart}..${pieceEnd} skipped \u2014 balancing that cut walked back onto a protected row; fold ${pieceStart}..${pieceEnd} on its own`);
        continue;
      }
      const plan = planResolved(pieceResolved, pieceShadowed);
      if ("refuse" in plan) {
        rejectedNotes.push(plan.refuse);
        continue;
      }
      const key = `${plan.startRef}::${plan.endRef}`;
      if (landedKeys.has(key)) continue;
      landedKeys.add(key);
      planned.push({
        resolved: pieceResolved,
        startSeq: pieceStart,
        endSeq: pieceEnd,
        refs: plan,
        where: splitPiecePosition(shadowedSpan, protectedHits, pieceShadowed)
      });
    }
    if (planned.length === 0) {
      rejectedNotes.push(protectedRowRejectionNote(resolved.start, resolved.end, protectedHits, shadowedSpan, session));
    } else {
      const splitGroup = planned.length > 1 ? { group: ++noteGroupCounter } : void 0;
      planned.forEach((item, index) => {
        const coverage = splitCoverageLine(
          index + 1,
          planned.length,
          resolved.start,
          resolved.end,
          protectedHits.length,
          item.where
        );
        commitPlanned(item.refs, item.resolved, { startSeq: item.startSeq, endSeq: item.endSeq }, range, coverage + range.summary, splitGroup, segmentNoteForSpan(segmentNotes, item.resolved.start, item.resolved.end));
        splitExtraTokens += defaultCountTokens(coverage);
      });
      splitRangeCount += 1;
      splitProtectedRows += protectedHits.length;
      splitBlocks += planned.length;
    }
    continue;
  }
  if (ranges.length === 0) {
    const text = ["Compressed 0 block(s), ~0 tokens reclaimed.", ...swappedNotes, ...distillBudgetNotes, ...alreadyCompressedNotes, ...duplicateRangeNotes, ...rejectedNotes];
    if (alreadyCompressedNotes.length > 0) {
      text.push("  (all requested ranges were already compressed \u2014 recall a block to recover its originals)");
    } else if (duplicateRangeNotes.length > 0 && rejectedNotes.length === 0) {
      text.push("  (nothing compressed \u2014 every range resolved to a span an earlier range in this call already covers)");
    } else if (rejectedNotes.length > 0) {
      text.push("  (nothing compressed \u2014 every range covered a current guarded row, an injected policy row or the active user turn; see the rejections above)");
    }
    return { text: text.join("\n") };
  }
  const applied = env.kernel.applyCompression({
    ranges: ranges.map(({ startRef, endRef, summary, topic }) => ({ startRef, endRef, summary, topic })),
    messages: coreMessages,
    state: turn.state,
    config
    // Deliberately NOT overriding protectedMessageIds: with the full log the
    // kernel's recent/last-user protection is computed over the same
    // non-block-covered messages as the visible feed, so default behavior is
    // preserved. Any 'Excluded N protected message(s)' warning is surfaced.
  });
  if (applied.result.errors.length > 0 && applied.result.blocksCreated === 0) {
    return { text: `compress failed: ${applied.result.errors.join("; ")}` };
  }
  env.store.set(session, applied.state);
  if (applied.result.blocksCreated > 0) {
    setCalibrationAnchor(session, surfaceTokens(session));
    env.compressCallIdsToHide?.add(exec.callId);
  }
  const previousIds = new Set(turn.state.blocks.map((block) => block.blockId));
  const newBlocks = applied.state.blocks.filter((block) => !previousIds.has(block.blockId));
  const blockByRangeKey = new Map(newBlocks.map((block) => [`${block.startRef}::${block.endRef}`, block]));
  const warningByRangeKey = /* @__PURE__ */ new Map();
  const freeWarnings = [];
  for (const warning of applied.result.warnings) {
    const match = /^Skipped range \((.+?)\.\.(.+?)\)/.exec(warning);
    if (match !== null) {
      const key = `${match[1]}::${match[2]}`;
      const list = warningByRangeKey.get(key) ?? [];
      list.push(warning);
      warningByRangeKey.set(key, list);
    } else {
      freeWarnings.push(warning);
    }
  }
  const lines = [];
  let foldCostTotal = 0;
  const batchSnapshot = foldBatchSnapshot(session);
  const batchReinject = reinjectAllowanceOf(
    session,
    ranges.filter((range) => blockByRangeKey.has(`${range.startRef}::${range.endRef}`)).flatMap((range) => shadowedSeqsOf(session, range.start, range.end))
  );
  const landedSpans = [];
  if (shape.repairs.length > 0) {
    lines.push(`Shape repaired: ${shape.repairs.join("; ")}. Prefer the canonical form: content is an ARRAY of {startSeq, endSeq, summary}.`);
  }
  let netReclaimedLocal = 0;
  const landedBlockIds = [];
  const printedQuotes = [];
  let skippedRanges = 0;
  const groupFirstCompactionId = /* @__PURE__ */ new Map();
  const groupPlannedCount = /* @__PURE__ */ new Map();
  const groupLandedCount = /* @__PURE__ */ new Map();
  for (const range of ranges) {
    if (range.noteGroup !== void 0) {
      groupPlannedCount.set(range.noteGroup.group, (groupPlannedCount.get(range.noteGroup.group) ?? 0) + 1);
    }
  }
  const groupNotes = /* @__PURE__ */ new Map();
  let dedupPointerBlocks = 0;
  let dedupSavedTokens = 0;
  for (const range of ranges) {
    const key = `${range.startRef}::${range.endRef}`;
    const block = blockByRangeKey.get(key);
    if (block === void 0) {
      skippedRanges += 1;
      const warnings = warningByRangeKey.get(key) ?? [];
      for (const warning of warnings) lines.push(`  ${warning}`);
      continue;
    }
    const { start, end } = range;
    const shadowed = shadowedSeqsOf(session, start, end);
    if (!isExactSurfaceSpan(session, start, end, shadowed)) {
      skippedRanges += 1;
      lines.push(`  skipped seqs ${start}..${end}: already shadowed by an earlier range in this call`);
      continue;
    }
    const shadowedTokens = Math.max(0, shadowedTokensViaMeter(session, shadowed, agent.ctx) - reinjectAllowanceOfHost(session, shadowed));
    const priced = foldSpanPricing(session, start, end, foldPricingFor(foldEnv));
    const foldCost = priced.foldCostTokens;
    netReclaimedLocal += priced.netSavingTokens;
    const tier = block.tier === 2 || block.tier === 3 ? block.tier : 1;
    const parentBlockIds = compactionIdsOfKernelBlocks(session, block.directBlockIds);
    const { provider, model } = routeFor(agent);
    let summaryText = range.summary;
    if (range.noteGroup !== void 0) {
      const group = range.noteGroup.group;
      const firstId = groupFirstCompactionId.get(group);
      if (firstId === void 0) {
      } else {
        const coverageMatch = /^(\[split \d+\/\d+ [^\n]*\n)([\s\S]*)$/.exec(summaryText);
        const pointerBody = "Batch block " + (groupLandedCount.get(group) + 1) + "/" + groupPlannedCount.get(group) + " covering seqs " + start + ".." + end + " \u2014 full handoff note lives in block " + firstId + '; recall({ blockId: "' + firstId + '" }) to read it back.';
        let pointerTail = "";
        if (range.segmentNote !== void 0) {
          pointerTail = "\n" + range.segmentNote;
        } else {
          const spanSeqs = shadowedSeqsOf(session, start, end);
          const toolCount = spanSeqs.filter((seq) => {
            const event = eventAtOf(session, seq);
            if (event === void 0) return false;
            if (event.type === "tool/result") return true;
            if (event.type !== "assistant/message") return false;
            const content = event.data.message?.content;
            return Array.isArray(content) && content.some((blockItem) => blockItem.type === "tool-call");
          }).length;
          pointerTail = "\n" + mechanicalSpanLine(start, end, spanSeqs.length, shadowedTokens, toolCount);
        }
        summaryText = (coverageMatch !== null ? coverageMatch[1] + pointerBody : pointerBody) + pointerTail;
        dedupPointerBlocks += 1;
        dedupSavedTokens += defaultCountTokens(withSummaryFramePrefix(groupNotes.get(group) ?? range.summary));
      }
    }
    const { compactionId } = runCompactionTransaction(session, {
      start,
      end,
      shadowedSeqs: shadowed,
      summary: [{ type: "text", text: summaryText }],
      shadowedTokenCount: shadowedTokens,
      provider,
      model,
      tier,
      kernelBlockId: block.blockId,
      ...range.topic === void 0 ? {} : { topic: range.topic },
      ...parentBlockIds.length === 0 ? {} : { parentBlockIds },
      // Record the kernel block's raw coverage so a restarted engine
      // rehydrates the SAME effective messages (a tier-2 block's coverage is
      // its parents' originals, not the checkpoint node).
      directMessageIds: block.directMessageIds,
      effectiveMessageIds: block.effectiveMessageIds,
      // B3：已绿验收读数随压缩块落盘（缺位=不写键）
      ...range.verifiedReadings === void 0 ? {} : { verifiedReadings: range.verifiedReadings }
    });
    if (range.noteGroup !== void 0) {
      const group = range.noteGroup.group;
      if (groupFirstCompactionId.get(group) === void 0) {
        groupFirstCompactionId.set(group, compactionId);
        groupNotes.set(group, stripSummaryFrame(summaryText));
      }
      groupLandedCount.set(group, (groupLandedCount.get(group) ?? 0) + 1);
    }
    const adjusted = start !== range.startSeq || end !== range.endSeq;
    const tierLabel2 = `, tier ${tier}`;
    const readingsLabel = range.verifiedReadings !== void 0 && range.verifiedReadings.length > 0 ? `, verified: ${range.verifiedReadings.join("; ")}` : "";
    const foldCostLabel = foldCost > 0 && Number.isFinite(foldCost) ? `, re-prefills ~${billed(foldCost)}t once (everything from seq ${start} onward)` : "";
    const note = range.recovered === true ? ` (seqs ${range.startSeq}..${range.endSeq} were already shadowed \u2014 compressed the live remainder ${start}..${end})` : adjusted ? ` (adjusted from ${range.startSeq}..${range.endSeq} to balanced edges)` : "";
    const summaryCost = defaultCountTokens(summaryText);
    const summaryLabel = summaryCost > 0 ? `, summary ~${billed(summaryCost)}t resident` : "";
    lines.push(
      `  block ${compactionId.slice(0, 8)}: seqs ${start}..${end}, ${shadowed.length} messages shadowed${tierLabel2}${summaryLabel}${readingsLabel}${foldCostLabel}${note}`
    );
    foldCostTotal += foldCost;
    landedSpans.push({ startSeq: start, spanTokens: priced.spanTokens });
    landedBlockIds.push(compactionId.slice(0, 8));
    const printed = quoteForFold(session, start, end);
    if (printed !== void 0) printedQuotes.push(printed);
  }
  if (applied.result.blocksCreated > 0) recordCompressCost(session, providerUsage(agent));
  const splitLine = splitRangeCount === 0 ? "" : ` from ${splitRangeCount} range${splitRangeCount === 1 ? "" : "s"} (split around ${splitProtectedRows} protected line${splitProtectedRows === 1 ? "" : "s"})`;
  const netReclaimed = netReclaimedLocal > 0 ? netReclaimedLocal : applied.result.tokensCompressed;
  const summaryLine = `Compressed ${applied.result.blocksCreated} block(s)${splitLine}, ~${billed(netReclaimed)} tokens reclaimed (net of what the host re-injects).` + (condensePick === void 0 && foldCostTotal > 0 ? (() => {
    const batch = landedSpans.length === 0 ? { foldCostTokens: foldCostTotal } : foldBatchCost(batchSnapshot, landedSpans, batchReinject);
    recordPendingFoldQuote(session, batch.foldCostTokens);
    const observed = foldBillPhrase(session);
    const reinjectCopy = landedSpans.length > 0 && batchReinject > 0 ? ` (incl. ~${billed(batchReinject)}t the host re-injects after the fold \u2014 instruction baseline and/or skill catalog, so that part is NOT a saving)` : "";
    const stalenessCopy = printedQuotes.slice().sort((a, b) => a.foldCostTokens - b.foldCostTokens).map((quote) => quoteStalenessNote(quote, billed(batch.foldCostTokens), billed)).find((line) => line !== null) ?? "";
    return `
  Fold cost: ~${billed(batch.foldCostTokens)}t re-prefilled ONCE \u2014 an UPPER bound, measured from the EARLIEST rewrite point (one rewrite re-reads everything after it exactly once, so the later ranges of this call sit inside that stretch; the per-block numbers above are per-block views and add up to MORE than this call pays). A warm cache bills below this bound, sometimes nothing.${reinjectCopy} Payback = this divided by the NET reclaimed tokens above; ranges you would fold anyway belong in ONE call, because splitting them across calls pays one re-prefill each.${observed}${stalenessCopy}`;
  })() : "");
  let dedupLine = "";
  if (dedupPointerBlocks > 0) {
    dedupLine = `  note dedup: full note in block ${([...groupFirstCompactionId.values()].find((id) => id !== void 0) ?? "").slice(0, 8)}, ${dedupPointerBlocks} pointer block(s) reference it instead of storing the note (~${billed(dedupSavedTokens)} tokens saved resident); recall({ blockId }) on the 8-char id in the line above reads the full note.`;
  }
  const actionLine = landedBlockIds.length === 0 ? "" : `You just called compress \u2014 the messages this fold covered are OFF the visible surface now. Read them back with recall({ blockId: "${landedBlockIds[0]}" }) or recall({ seq }).`;
  const condenseLine = condensePick === void 0 || applied.result.blocksCreated === 0 ? "" : (() => {
    const noteTok = defaultCountTokens(withSummaryFramePrefix(args.content?.[0]?.summary ?? ""));
    const netSaving = condensePick.tokens - noteTok - condensePick.reinjectTokens;
    const firstSpan = condensePick.spans[0];
    const lastSpan = condensePick.spans[condensePick.spans.length - 1];
    const foldCost = condensePick.foldCostTokens;
    const foldPrice = Number.isFinite(foldCost) ? `~${billed(foldCost)}t` : "an unknown price";
    recordPendingFoldQuote(session, foldCost);
    const reinjectCopy = condensePick.reinjectTokens > 0 ? ` (incl. ~${billed(condensePick.reinjectTokens)}t the host re-injects after the fold \u2014 instruction baseline and/or skill catalog, so that part is NOT a saving)` : "";
    if (condensePick.kind === "distill") {
      const lands = condensePick.spans.map((span) => span.endBlock).find((block) => block !== null) ?? "b?";
      const pureGapTokens = condensePick.spans.filter((span) => span.endBlock === null).reduce((sum, span) => sum + span.tokens, 0);
      const gapCopy = pureGapTokens === 0 ? "" : pureGapTokens < MIN_CONDENSE_SPAN_TOKENS ? `the same call also folded ~${billed(pureGapTokens)}t of gap prose that was under the ~${billed(MIN_CONDENSE_SPAN_TOKENS)}t a normal fold needs` : `the same call also folded ~${billed(pureGapTokens)}t of adjacent gap prose alongside the distill`;
      const gapClause = gapCopy === "" ? "" : `; ${gapCopy}`;
      return `  distilled ${condensePick.distilledBlocks} blocks into 1 across seqs ${firstSpan.start}..${lastSpan.end} (tier 2 \u2014 the originals left the visible surface but stay recall-readable: recall({ blockId: "${lands}" }) still pages the full original messages, the log keeps the bytes), one re-prefill of ${foldPrice}${reinjectCopy}${gapClause}. Figures in ${caliber}.`;
    }
    const digest = condensePick.carrierCount > 0 ? `, distilling ${condensePick.carrierCount} block(s)` : "";
    const paybackCopy = foldCost === 0 ? "costs nothing to rewrite (nothing sits after the rewrite point)" : `pays back in ${formatPayback(foldCost, netSaving)} at that bound`;
    return `  condense folds ~${billed(condensePick.tokens)}t (seqs ${firstSpan.start}..${lastSpan.end}${condensePick.spans.length > 1 ? " in " + condensePick.spans.length + " ranges" : ""})${digest}, re-prefills ${foldPrice} once${reinjectCopy} \u2014 an UPPER bound (every token AFTER the rewrite point; the fixed request head sits BEFORE it and is outside this price, and a warm cache bills below the bound). ${paybackCopy}, and the note (~${billed(noteTok)} tokens) stays resident after it, saving ~${billed(netSaving)} per request thereafter (net of the re-injected copy above). Figures in ${caliber}.${foldBillPhrase(session, billed)}${// Same correction as the plain path: the row the model read was priced at
    // turn start, the fold pays against the surface as it is now.
    quoteStalenessNote(quoteForFold(session, firstSpan.start, lastSpan.end), billed(foldCost), billed) ?? ""}
  Batching spans into ONE call pays a single re-prefill, measured from the EARLIEST rewrite point of that batch; splitting them across calls pays one re-prefill each, so batch only what you would fold anyway.`;
  })();
  const nextFoldLine = (() => {
    if (applied.result.blocksCreated === 0) return "";
    let next;
    try {
      next = pickCondenseSpan(session, turn, 5, foldPricingFor(foldEnv));
    } catch {
      return "";
    }
    if ("reason" in next) {
      const useful = next.candidates.filter((range) => range.tokens >= MIN_CONDENSE_SPAN_TOKENS);
      if (useful.length === 0) return "";
      const widest = useful.reduce((max, range) => range.tokens > max.tokens ? range : max, useful[0]);
      return `  Still foldable: ${useful.length} range(s) remain \u2014 the widest is seqs ${widest.start}..${widest.end} (~${widest.tokens} tokens), held back by the working-set floor for now; the next nudge re-prices them against a shorter surface.`;
    }
    const digest = next.carrierCount > 0 ? `, distilling ${next.carrierCount} block(s)` : "";
    const prefixDesc = describePrefixSpans(next.spans);
    return `  Still foldable: ${next.eligibleRangeCount} range(s) remain \u2014 the foldable prefix is ${prefixDesc} (~${billed(next.tokens)} tokens${digest}). Fold it in a LATER turn: each call pays its own re-prefill and leaves its own barrier, so stacking folds inside one turn is the expensive way.`;
  })();
  const totalSkipped = skippedRanges + alreadyCompressedNotes.length + duplicateRangeNotes.length + rejectedNotes.length;
  const failedLines = applied.result.errors.map((error) => `  ${error}`);
  const condenseAdvisories = condensePick === void 0 || applied.result.blocksCreated === 0 ? [] : [
    ...condenseNoteAdvisories,
    ...condenseNoteGaps(args.condense?.summary ?? "").length > 0 ? ["  condense note is missing recommended field(s): " + condenseNoteGaps(args.condense?.summary ?? "").join(", ") + " \u2014 Pointers and Dead ends are the ones a resumed session re-derives most expensively."] : []
  ];
  const warningLines = [
    ...condenseAdvisories,
    // 蒸馏产物截断预算的 advisory（截断/拒绝项），位于批信息之前。
    ...distillBudgetNotes,
    // The shared-note cost, stated instead of hidden — DEDUP-AWARE. When the batch
    // note dedup ran (dedupPointerBlocks > 0) only the FIRST block stores the full
    // note and the rest carry a pointer line, so the older "whole note once per
    // block" wording would promise a full note in every cut block that is not
    // there. The two wordings must never disagree with what landed.
    ...splitBlocks === 0 ? [] : [dedupPointerBlocks > 0 ? `  ${splitBlocks} block(s) came from ${splitRangeCount} range(s) cut around ${splitProtectedRows} protected line(s): the FIRST block stores the model's WHOLE-SPAN note and each later block carries its own [split i/N \u2026] coverage line plus a pointer to that block (${dedupPointerBlocks} pointer block(s), ~${billed(dedupSavedTokens)} tokens saved resident) \u2014 nothing was lost, and no bytes moved between blocks.` : `  ${splitBlocks} block(s) came from ${splitRangeCount} range(s) cut around ${splitProtectedRows} protected line(s): each cut block carries the model's WHOLE-SPAN note plus its own [split i/N \u2026] coverage line, so the note is resident once per block (~${splitExtraTokens} extra tokens in total) \u2014 nothing was lost, and no bytes moved between blocks.`],
    ...freeWarnings.map((warning) => `  ${warning}`),
    ...failedLines,
    ...alreadyCompressedNotes,
    ...duplicateRangeNotes,
    ...rejectedNotes,
    ...swappedNotes,
    ...lines
  ];
  const footer = totalSkipped > 0 ? `  (${totalSkipped} range(s) skipped or failed \u2014 see above)` : "";
  return { text: `${summaryLine}
${[actionLine, ...warningLines, condenseLine, nextFoldLine, dedupLine, footer].filter((line) => line !== "").join("\n")}` };
}

// src/recall.ts
var recallParameters = {
  query: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["recall.query"] },
  blockId: { type: "string", description: DEFAULT_TOOL_PARAM_TEXTS["recall.blockId"] },
  seq: { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["recall.seq"] },
  chars: { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["recall.chars"] },
  maxResults: { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["recall.maxResults"] },
  offset: { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["recall.offset"] },
  pageLimit: { type: "integer", description: DEFAULT_TOOL_PARAM_TEXTS["recall.pageLimit"] }
};
var SEQ_READ_DEFAULT_CHARS = 2e4;
var SEQ_READ_MAX_CHARS = 1e5;
function handleSeqRead(session, rawSeq, rawChars) {
  if (!Number.isInteger(rawSeq) || rawSeq <= 0) return { text: `recall: seq must be a positive integer (got ${String(rawSeq)})` };
  const event = eventAtOf(session, rawSeq);
  if (event === void 0) {
    return { text: `recall: seq ${rawSeq} is not in this session log (see acp_status for the Surface anchor, or recall({ query }) for seqs)` };
  }
  const text = extractEventText(event);
  if (text.length === 0) return { text: `recall: seq ${rawSeq} (${event.type}) carries no text` };
  const cap = Math.min(SEQ_READ_MAX_CHARS, Math.max(1e3, rawChars ?? SEQ_READ_DEFAULT_CHARS));
  const visible = session.surface.nodes.includes(rawSeq) ? "visible" : "folded (original kept in the log)";
  const body = text.length > cap ? `${text.slice(0, cap)}

\u2026[truncated at ${cap} of ${text.length} chars \u2014 pass chars to read further]` : text;
  return { text: `[seq ${rawSeq} \xB7 ${event.type} \xB7 ${visible}]

${body}` };
}
function resolveBlockId(session, arg) {
  const byKernelRef = blockIdOfKernelRef(session, arg);
  if (byKernelRef !== null) return byKernelRef;
  if (/^b\d+$/.test(arg)) return null;
  const bare = arg.replace(/^native-/i, "");
  if (bare === "") return null;
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const exact = ledger.find((entry) => entry.blockId === bare);
  if (exact !== void 0) return exact.blockId;
  const byPrefix = ledger.find((entry) => entry.blockId.startsWith(bare));
  return byPrefix?.blockId ?? null;
}
function handleBlockRead(session, rawBlockId, offset, limit) {
  if (rawBlockId === "") {
    return { text: "recall: pass blockId (bN or compaction id, from acp_status or a search hit) or seq (one message)" };
  }
  const blockId = resolveBlockId(session, rawBlockId);
  if (blockId === null) {
    return { text: `recall: block "${rawBlockId}" not found (see acp_status for the block list)` };
  }
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const block = ledger.find((entry) => entry.blockId === blockId);
  if (block === void 0) {
    return { text: `recall: block "${rawBlockId}" not found (see acp_status for the block list)` };
  }
  const expanded = expandShadowedSeqs(session, block.blockId);
  const page = sliceDecompressPage(
    expanded,
    offset ?? 0,
    limit ?? DEFAULT_DECOMPRESS_PAGE,
    DEFAULT_DECOMPRESS_PAGE_CHARS,
    (seq) => {
      const event = eventAtOf(session, seq);
      const text = event === void 0 ? "" : extractEventText(event);
      return text.length === 0 ? 0 : `[seq ${seq}] ${text}`.length;
    }
  );
  if (page.total === 0 || page.seqs.length === 0) {
    const where = page.total === 0 ? "" : ` has ${page.total} messages; offset ${page.offset} is past the end \u2014 use an offset below ${page.total}, or omit it`;
    return { text: page.total === 0 ? `Block ${block.blockId} \u2014 ${block.summary}

(no recoverable content)` : `recall: block ${block.blockId}${where}` };
  }
  const parts = [];
  for (const seq of page.seqs) {
    const event = eventAtOf(session, seq);
    const text = event === void 0 ? "" : extractEventText(event);
    if (text.length > 0) parts.push(`[seq ${seq}] ${text}`);
  }
  const tierNote = block.tier > 1 ? ` (tier ${block.tier}, distills ${block.parentBlockIds.length} block(s))` : "";
  const lines = [];
  lines.push(`[messages ${page.offset + 1}..${page.offset + page.seqs.length} of ${page.total}]`);
  if (!page.exhausted) lines.push(`More available \u2014 continue with recall({ blockId: "${block.blockId}", offset: ${page.offset + page.seqs.length} })`);
  return {
    text: `Block ${block.blockId} \u2014 ${block.summary}${tierNote}

${lines.join("\n")}

${parts.join("\n\n") || "(no text content on this page)"}`
  };
}
function recallNoFormNote() {
  return 'recall: pass exactly one form \u2014 `query` (search the log and the blocks: recall({ query: "error string" })) or `blockId`/`seq` (read the original bytes: recall({ blockId: "b1" }) / recall({ seq: 42 })). Nothing was done.';
}
function recallExclusiveNote(given) {
  return `recall: \`query\` (search) and ${given} (read the original) are mutually exclusive \u2014 one call does one of them. Drop \`query\` to read the original, or drop ${given} to run the search. Nothing was done.`;
}
function handleRecall(env, rawArgs, exec) {
  const args = unwrapEnvelope(rawArgs);
  const session = requireAgent(exec).session;
  const hasQuery = typeof args.query === "string";
  const hasBlock = typeof args.blockId === "string" && args.blockId !== "";
  const hasSeq = args.seq !== void 0;
  if (hasBlock && hasSeq) return { text: recallExclusiveNote("`blockId`/`seq`") };
  if (hasQuery && (hasBlock || hasSeq)) {
    return { text: recallExclusiveNote(hasBlock ? "`blockId`" : "`seq`") };
  }
  if (hasQuery) return handleSearch(env, { query: args.query ?? "", limit: args.maxResults }, exec);
  if (hasSeq) return handleSeqRead(session, args.seq, args.chars);
  if (hasBlock) return handleBlockRead(session, args.blockId, args.offset, args.pageLimit);
  return { text: recallNoFormNote() };
}
function roleOfEvent(event) {
  switch (event.type) {
    case "user/message":
      return "user";
    case "assistant/message":
      return "assistant";
    case "tool/result":
      return "tool";
    default:
      return null;
  }
}
var searchDocsCache = /* @__PURE__ */ new WeakMap();
function buildSearchDocs(session) {
  const events = sessionEventsOf(session);
  const cached = searchDocsCache.get(events);
  if (cached !== void 0) return cached;
  const ledger = rebuildBlockLedger(events);
  const docs = [];
  const claimed = /* @__PURE__ */ new Set();
  for (const block of ledger) {
    docs.push({
      kind: "block",
      ref: block.blockId,
      text: block.summary,
      title: block.summary.slice(0, 60) || block.blockId,
      blockId: block.blockId,
      tier: block.tier,
      tokens: defaultCountTokens(block.summary)
    });
    for (const seq of expandShadowedSeqs(session, block.blockId)) {
      if (claimed.has(seq)) continue;
      claimed.add(seq);
      const event = eventAtOf(session, seq);
      if (event === void 0) continue;
      const role = roleOfEvent(event);
      const text = extractEventText(event);
      if (role === null || text.length === 0) continue;
      docs.push({
        kind: "message",
        ref: `seq ${seq}`,
        text,
        title: `${role}: ${text.slice(0, 60)}`,
        role,
        blockId: block.blockId,
        tier: block.tier,
        tokens: defaultCountTokens(text)
      });
    }
  }
  for (const seq of session.surface.nodes) {
    if (claimed.has(seq)) continue;
    const event = eventAtOf(session, seq);
    if (event === void 0) continue;
    if (classifySurfaceEvent(event) === "metadata") continue;
    if (isCheckpointNode(event) || isSkillCatalogRow(event)) continue;
    const role = roleOfEvent(event);
    const text = extractEventText(event);
    if (role === null || text.length === 0) continue;
    docs.push({
      kind: "message",
      ref: `seq ${seq}`,
      text,
      title: `${role}: ${text.slice(0, 60)}`,
      role,
      tokens: defaultCountTokens(text)
    });
  }
  searchDocsCache.set(events, docs);
  return docs;
}
function handleSearch(env, rawArgs, exec) {
  const args = unwrapEnvelope(rawArgs);
  const session = requireAgent(exec).session;
  if (args.query.trim() === "") return { text: "recall: empty query (no matches)" };
  const docs = buildSearchDocs(session);
  const results = searchBlocks(docs, args.query, { limit: args.limit ?? 5, previewLength: 160 });
  if (results.length === 0) return { text: `recall: no matches for "${args.query}"` };
  const lines = results.map((r) => {
    const kind = r.kind === "block" ? `block ${r.ref}` : r.blockId === void 0 ? `message ${r.ref} (${r.role ?? "?"}, still visible \u2014 no read needed, recall({ seq: ${r.ref.slice(4)} }))` : `message ${r.ref} (${r.role ?? "?"}, in block ${r.blockId})`;
    return `  - ${kind} (score ${r.score.toFixed(2)}): ${r.preview}`;
  });
  const style = env.toolCallStyle ?? "native";
  return {
    text: `Matches for "${args.query}":
${lines.join("\n")}

Read a hit with: ${callHint(style, "recall", "{ blockId }")} or ${callHint(style, "recall", "{ seq }")}`
  };
}

// src/status.ts
var statusParameters = {
  detail: {
    type: "string",
    enum: ["overview", "compressed", "visible", "messages"],
    description: DEFAULT_TOOL_PARAM_TEXTS["acpStatus.detail"]
  },
  tool: {
    type: "string",
    description: DEFAULT_TOOL_PARAM_TEXTS["acpStatus.tool"]
  },
  sort: {
    type: "string",
    enum: ["size", "time", "tool", "age"],
    description: DEFAULT_TOOL_PARAM_TEXTS["acpStatus.sort"]
  },
  limit: {
    type: "integer",
    description: DEFAULT_TOOL_PARAM_TEXTS["acpStatus.limit"]
  }
};
function applyDetailAlias(args) {
  const { detail, ...rest } = args;
  if (detail === void 0) return args;
  switch (detail) {
    case "compressed":
      return { ...rest, scope: "compressed" };
    case "visible":
      return { ...rest, scope: "uncompressed", view: rest.view ?? "ranges" };
    case "messages":
      return { ...rest, scope: "uncompressed", view: rest.view ?? "messages" };
    default:
      return rest;
  }
}
async function handleStatus(env, rawArgs, exec) {
  const args = applyDetailAlias(unwrapEnvelope(rawArgs));
  const agent = requireAgent(exec);
  const session = agent.session;
  const state = env.store.stateFor(session);
  const surface = surfaceEventsOf(session);
  const toolNames = buildToolCallIndex(surface);
  const coreMessages = allLogMessages(session);
  const surfaceMessages = eventsToCoreMessages(surface, toolNames);
  const tokenCount = resolveTokenCount(agent, surfaceMessages);
  const window = await resolveEffectiveWindow(env, agent);
  const config = kernelConfigFor({
    ...env,
    modelContextLimit: window.limit,
    modelContextRawLimit: window.rawLimit ?? window.limit,
    outputReservationTokens: window.outputReserved ?? 0,
    hostCompactionCeilingTokens: hostCeilingOf(window)
  });
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount });
  const statusMessages = eventsToCoreMessages(
    surface.filter((event) => isCheckpointNode(event) === false),
    toolNames
  );
  const visibleSummaryIds = new Set(
    surfaceCarrierEntries(session).map((carrier) => carrier.entry.kernelBlockId).filter((id) => typeof id === "string")
  );
  const report = buildStatusReport(turn.state, statusMessages, defaultCountTokens, {
    ...args,
    visibleSummaryIds
  });
  const lines = [report];
  {
    const refs = turn.state.messageRefs;
    const byRaw = refs.byRaw;
    let first;
    let last;
    for (const seq of session.surface.nodes) {
      if (byRaw[String(seq)] === void 0) continue;
      first ??= seq;
      last = seq;
    }
    if (first !== void 0 && last !== void 0) {
      const all = buildCompressibleSeqRanges(
        session,
        { ranges: [{ startRef: byRaw[String(first)], endRef: byRaw[String(last)] }], refs: { byRef: refs.byRef } },
        { foldStaleInstructionRows: true }
      );
      const stranded = all.filter((range) => range.tokens < MIN_CONDENSE_SPAN_TOKENS);
      if (stranded.length > 0) {
        const total = stranded.reduce((sum, range) => sum + range.tokens, 0);
        lines.push("", "Below the per-range floor: " + stranded.length + " span(s), ~" + Math.round(total) + "t in total \u2014 no span is large enough to be a row of its own, but `condense` folds the oldest prefix and absorbs them into that batch, so they are reachable.");
      }
    }
  }
  if (args.scope === void 0) {
    const nudge = turn.nudge;
    if (nudge !== void 0) {
      const hold = !nudge.shouldInject ? void 0 : foldAwaitingBill(session) ? "waiting for the post-fold bill" : billPredatesLatestRewrite(session) ? "the newest bill predates the latest rewrite" : emergencyCapSpent(session) ? "the per-turn emergency budget is spent" : void 0;
      const verdict = nudge.shouldInject ? hold === void 0 ? "ACTIVE" : `ACTIVE (engine will skip: ${hold})` : "idle";
      lines.push("", nudge.shouldInject ? `Nudge: ${verdict} \u2014 ${nudge.reason}` : `Nudge: ${nudge.reason}`);
    }
    const carriersOnSurface = surfaceCarrierEntries(session);
    const checkpointRows = carriersOnSurface.filter((carrier) => carrier.entry.kernelBlockId !== null).map((carrier) => `${carrier.entry.kernelBlockId} \u2192 seq ${carrier.entry.summarySeq}`);
    if (checkpointRows.length > 0) {
      lines.push("", `Checkpoint seqs (active blocks \u2014 compress a checkpoint seq to distill it): ${checkpointRows.join(", ")}`);
    }
    const nativeRows = carriersOnSurface.filter((carrier) => carrier.entry.native).map((carrier) => `seq ${carrier.entry.summarySeq} (${carrier.entry.shadowedTokenCount}t shadowed)`);
    if (nativeRows.length > 0) {
      lines.push("", `Foreign compactions (another backend wrote these \u2014 no engine bN ref, not distillable): ${nativeRows.join(", ")}. The kernel report above may number one of them bN in ITS own space: that ref reads the originals through recall but is NOT a compress boundary.`);
    }
    const mediaOnSurface = surface.some((event) => {
      const counts = attachmentsOfEvent(event);
      return counts.images + counts.files > 0;
    });
    if (mediaOnSurface) {
      lines.push(
        "",
        "Note: the pressure line is provider-anchored (images/files priced by the live route); the breakdown above is a text-only estimate. They can differ on media-heavy sessions."
      );
    }
  }
  const usage = providerUsage(agent);
  if (usage !== void 0) {
    lines.push(
      "",
      `Provider usage (cumulative): ${usage.uncachedInputTokens} uncached input | ${usage.cacheReadTokens} cache read | ${usage.cacheWriteTokens} cache write | ${usage.outputTokens} output`
    );
    lines.push("", `Total request input: ${totalRequestInput(usage)}`);
  }
  const live = lastRequestInput(session);
  const displayRatio = displayInflation(session);
  const billedRatio = displayRatio ?? 1;
  const caliber = caliberNameOf(displayRatio);
  const billed = (tokens) => Math.round(tokens * billedRatio);
  const peak = peakRequestInput(session);
  const statusWindow = env.windowFor !== void 0 ? await env.windowFor(agent) : void 0;
  const contextLimit = statusWindow?.limit ?? env.modelContextLimit;
  const sizeParts = [];
  if (live > 0) sizeParts.push(`live ${live}`);
  if (peak > 0) sizeParts.push(`peak ${peak}`);
  const folds = rebuildBlockLedger(sessionEventsOf(session)).length;
  if (folds > 0) {
    lines.push("", `Fold barriers: ${folds} (each splits the surface and can never be folded again) \u2014 fewer, larger folds preserve room for later folds`);
    if (folds >= 2) {
      lines.push(`  obstacle: when every foldable gap is under the ${billed(MIN_CONDENSE_SPAN_TOKENS)}t a normal fold needs (the nudge table prints each row's size), distill the carriers explicitly instead \u2014 compress({ content: [{ startSeq: 'b1', endSeq: 'bN', summary }] }) over the carrier seqs acp_status's Checkpoint seqs row shows; the block-id boundaries are the tier-2 distill path, and the originals behind those carriers stay recall-readable (recall({ blockId }) pages them back).`);
    }
  }
  if (contextLimit > 0 && live > 0) {
    const rawWindow = statusWindow?.rawLimit;
    const ceilingApplied = statusWindow?.hostCeilingByRatio !== void 0;
    const pct2 = (tokens, over) => over > 0 ? `${Math.round(tokens / over * 100)}%` : "?";
    if (rawWindow !== void 0 && rawWindow > contextLimit) {
      sizeParts.push(`window ${rawWindow} (${pct2(live, rawWindow)} used)`);
      sizeParts.push(ceilingApplied ? `host takes the session at ${contextLimit} (${pct2(contextLimit, rawWindow)} of the window)` : `our budget ends at ${contextLimit} (${pct2(contextLimit, rawWindow)} of the window)`);
      const room = Math.max(0, contextLimit - live);
      sizeParts.push(`room ${room} to that line (${pct2(room, rawWindow)} of the window)`);
    } else {
      sizeParts.push(`window ${contextLimit} (${pct2(live, contextLimit)} used)`, `room ${Math.max(0, contextLimit - live)}`);
    }
  }
  if (sizeParts.length > 0) lines.push("", `Request input sizes: ${sizeParts.join(" | ")} (live/peak are the billed request header; the fold figures below are this engine's estimate, ${caliber})`);
  const statusPricing = foldPricingFor({ ...env, modelContextLimit: contextLimit });
  const floorTokens = statusPricing.floorTokens;
  const foldBill = lastFoldBillOf(session);
  lines.push("", `Fold payback: a printed fold cost is an UPPER bound, not a prediction \u2014 a fold re-reads everything after the rewrite point only if the provider's cache gives nothing back, and measured folds bill anywhere from ~0 up to the whole post-fold prompt. payback = fold cost / net saving in REQUESTS (reported for each range row; the condense election is gated by the working-set floor alone).${foldBill === void 0 ? "" : ` Last fold in this session: quoted ~${billed(foldBill.quote)}t, actually billed ~${foldBill.billed.toLocaleString("en-US")}t${foldBill.cached === 0 ? " (that request reused NOTHING, so its bill is the WHOLE prompt \u2014 the worst case, not the fold price)" : ` (its request reused ~${foldBill.cached.toLocaleString("en-US")}t)`}.`}`);
  if (floorTokens !== void 0 && floorTokens > 0) {
    const floorShown = floorTokens;
    const close = live > 0 && live < floorShown * 2;
    lines.push("", `Fold floor (provider tokens \u2014 window \xD7 foldFloorPct, NOT a local estimate): a fold must leave at least ~${floorShown} tokens visible on the WHOLE surface (injected rows and the note included, per the 2026-11-29 ruling), below which compress and condense both refuse${live > 0 ? ` (live is ${live}${close ? " \u2014 close to the floor: a fold leaves exactly the room it does NOT remove, so the SMALLER span is the one that stays above the floor; better still, stop compressing" : ""})` : ""}`);
  }
  const actionable = actionableFoldVolume(session, 5, statusPricing);
  lines.push("", actionable.tokens > 0 ? `Actionable fold volume (${caliber}): ${billed(actionable.tokens)}t \u2014 the largest single fold the current guards and the working-set floor allow (${actionable.runs} of ${actionable.candidates} unguarded run(s) clear the gates). The kernel ready figure above is a cross-barrier pending sum, not a foldable amount.` : `Actionable fold volume (${caliber}): 0t \u2014 no unguarded run clears both the ${billed(MIN_CONDENSE_SPAN_TOKENS)}t election minimum and the working-set floor, so a fold would be refused; the kernel ready figure above is a cross-barrier pending sum, not a foldable amount.`);
  if (statusWindow?.hostPressureDiag !== void 0) {
    lines.push("", statusWindow.hostHeadroom === void 0 || statusWindow.hostThresholdRatio === void 0 ? `Host pressure: no ceiling (${statusWindow.hostPressureDiag}) \u2014 the denominator is the ${statusWindow.source} window${statusWindow.outputReserved !== void 0 ? ` minus ${statusWindow.outputReserved} output reservation` : ""}, which is NOT necessarily where the host auto-compacts.` : `Host pressure: ceiling = min(raw ${statusWindow.rawLimit ?? contextLimit}\xD7${statusWindow.hostThresholdRatio}, raw \u2212 ${statusWindow.outputReserved ?? 0} output \u2212 ${statusWindow.hostHeadroom} host headroom) = ${contextLimit}, source ${statusWindow.hostPressureSource} (${statusWindow.hostCeilingByRatio ? "thresholdRatio is the binding side" : "headroom is the binding side"}; ${statusWindow.hostPressureDiag}).`);
  }
  if (env.textWarnings !== void 0 && env.textWarnings.length > 0) {
    lines.push("", ...env.textWarnings.map((line) => `Text overrides: ${line}`));
  }
  lines.push("", `Surface: ${surfaceSummary(session)}`);
  if (args.scope === "uncompressed") {
    lines.push("", "Note: drilldown rows are kernel refs (mN) \u2014 feed them straight to compress (auto-mapped to the live surface seq); an unknown mN fails with guidance.");
  }
  return { text: lines.join("\n") };
}

// src/params.ts
function replaceDescriptionAt(node, path, description) {
  if (path.length === 0) {
    if (node === void 0 || node === null) return void 0;
    if (node.description === description) return void 0;
    return { ...node, description };
  }
  const [head, ...rest] = path;
  const child = node?.[head];
  if (child === void 0) return void 0;
  const patched = replaceDescriptionAt(child, rest, description);
  if (patched === void 0) return void 0;
  const clone = Array.isArray(node) ? [...node] : { ...node };
  clone[head] = patched;
  return clone;
}
function withParamTexts(base, prompts, patches) {
  if (prompts.toolParamTexts === DEFAULT_PROMPTS.toolParamTexts) return base;
  let out = base;
  for (const [path, id] of patches) {
    const text = prompts.toolParamTexts[id];
    if (text === void 0) continue;
    const patched = replaceDescriptionAt(out, path, text);
    if (patched !== void 0) out = patched;
  }
  return out;
}
var COMPRESS_PARAM_PATCHES = [
  [["arguments"], "compress.arguments"],
  [["topic"], "compress.topic"],
  // `content` and `condense` are `oneOf` nodes: the documented form is branch 0
  // (array / object), and the extra branches are only recovery paths, so the
  // overridable copy lives on branch 0 — a patch aimed at the node itself would
  // silently match nothing and drop the override.
  [["content", "oneOf", 0], "compress.content"],
  [["content", "oneOf", 0, "items", "properties", "startSeq", "oneOf", 0], "compress.startSeq"],
  [["content", "oneOf", 0, "items", "properties", "startSeq", "oneOf", 1], "compress.startSeq.text"],
  [["content", "oneOf", 0, "items", "properties", "endSeq", "oneOf", 0], "compress.endSeq"],
  [["content", "oneOf", 0, "items", "properties", "endSeq", "oneOf", 1], "compress.endSeq.text"],
  [["content", "oneOf", 0, "items", "properties", "summary"], "compress.summary"],
  [["content", "oneOf", 0, "items", "properties", "topic"], "compress.item.topic"],
  [["content", "oneOf", 0, "items", "properties", "verifiedReadings"], "compress.verifiedReadings"],
  [["force"], "compress.force"],
  [["condense", "oneOf", 0, "properties", "summary"], "compress.condense.summary"],
  [["condense", "oneOf", 0, "properties", "topic"], "compress.condense.topic"],
  [["condense", "oneOf", 0, "properties", "force"], "compress.condense.force"],
  [["condense", "oneOf", 0, "properties", "verifiedReadings"], "compress.condense.verifiedReadings"],
  // The batch-handoff note fields landed on the `condense` node later than this table,
  // and nobody extended it: `ableTextIds()` lists `tool.param.compress.condense.spans*`
  // as overridable (so a user can set them in `config.prompts` and the host accepts the
  // key), but `withParamTexts` had no path for them and dropped the override at render
  // time — a knob with no writer, the same trap rounds 64/68 deleted features for.
  // `startSeq`/`endSeq` are `oneOf` nodes whose two branches share one text id: patch
  // BOTH, or a model reading the string branch sees the English default while the
  // integer branch shows the override.
  [["condense", "oneOf", 0, "properties", "spans"], "compress.condense.spans"],
  [["condense", "oneOf", 0, "properties", "spans", "items", "properties", "startSeq", "oneOf", 0], "compress.condense.spans.startSeq"],
  [["condense", "oneOf", 0, "properties", "spans", "items", "properties", "startSeq", "oneOf", 1], "compress.condense.spans.startSeq"],
  [["condense", "oneOf", 0, "properties", "spans", "items", "properties", "endSeq", "oneOf", 0], "compress.condense.spans.endSeq"],
  [["condense", "oneOf", 0, "properties", "spans", "items", "properties", "endSeq", "oneOf", 1], "compress.condense.spans.endSeq"],
  [["condense", "oneOf", 0, "properties", "spans", "items", "properties", "note"], "compress.condense.spans.note"]
];
var RECALL_PARAM_PATCHES = [
  [["query"], "recall.query"],
  [["blockId"], "recall.blockId"],
  [["seq"], "recall.seq"],
  [["chars"], "recall.chars"],
  [["maxResults"], "recall.maxResults"],
  [["offset"], "recall.offset"],
  [["pageLimit"], "recall.pageLimit"]
];
var STATUS_PARAM_PATCHES = [
  [["detail"], "acpStatus.detail"],
  [["tool"], "acpStatus.tool"],
  [["sort"], "acpStatus.sort"],
  [["limit"], "acpStatus.limit"]
];
function compressParametersFor(prompts) {
  let out = compressParameters;
  if (prompts.tools.condense !== DEFAULT_PROMPTS.tools.condense) {
    const patched = out.condense.oneOf.map(
      (branch, index) => index === 0 ? { ...branch, description: prompts.tools.condense } : branch
    );
    out = { ...out, condense: { ...out.condense, oneOf: patched } };
  }
  return withParamTexts(out, prompts, COMPRESS_PARAM_PATCHES);
}
function recallParametersFor(prompts) {
  return withParamTexts(recallParameters, prompts, RECALL_PARAM_PATCHES);
}
function statusParametersFor(prompts) {
  return withParamTexts(statusParameters, prompts, STATUS_PARAM_PATCHES);
}

// src/tools.ts
function makeTools(env) {
  const prompts = env.prompts ?? DEFAULT_RESOLVED;
  return [
    defineTool({
      name: COMPRESS_TOOL_NAME,
      description: prompts.tools.compress,
      parameters: compressParametersFor(prompts),
      output: textOutput(),
      async execute(args, exec) {
        return handleCompress(env, args, exec);
      }
    }),
    defineTool({
      name: "recall",
      description: prompts.tools.recall,
      parameters: recallParametersFor(prompts),
      output: textOutput(),
      execute(args, exec) {
        return Promise.resolve(handleRecall(env, args, exec));
      }
    }),
    defineTool({
      name: "acp_status",
      description: prompts.tools.acpStatus,
      parameters: statusParametersFor(prompts),
      output: textOutput(),
      execute(args, exec) {
        return handleStatus(env, args, exec);
      }
    })
  ];
}

// src/commands.ts
import { SettingsConflictError } from "@deepseek-ai/dsh-settings";

// src/settings.ts
import z from "@deepseek-ai/schemastery";
var ACP_SETTINGS_NAMESPACE = "compaction-acp";
var SETTINGS_KEYS = [
  "modelContextLimit",
  "autoModelContextLimit",
  "nudgeChangeFloorPct",
  "nudgeMaxContextLimitPct",
  "nudgeEmergencyThresholdPct",
  "autoNudge"
];
var SETTING_DEFAULTS = {
  autoModelContextLimit: true,
  nudgeMaxContextLimitPct: 0.7,
  nudgeEmergencyThresholdPct: 0.85,
  autoNudge: true
};
function filterSettingsEntry(entry) {
  return {
    ...entry.modelContextLimit !== void 0 ? { modelContextLimit: entry.modelContextLimit } : {},
    ...entry.autoModelContextLimit !== void 0 ? { autoModelContextLimit: entry.autoModelContextLimit } : {},
    ...entry.nudgeChangeFloorPct !== void 0 ? { nudgeChangeFloorPct: entry.nudgeChangeFloorPct } : {},
    ...entry.nudgeMaxContextLimitPct !== void 0 ? { nudgeMaxContextLimitPct: entry.nudgeMaxContextLimitPct } : {},
    ...entry.nudgeEmergencyThresholdPct !== void 0 ? { nudgeEmergencyThresholdPct: entry.nudgeEmergencyThresholdPct } : {},
    ...entry.autoNudge !== void 0 ? { autoNudge: entry.autoNudge } : {}
  };
}
var VOLATILE_WRITE = /* @__PURE__ */ Symbol.for("cosmokit.volatile.write");
function isVolatileRef(value) {
  return typeof value === "object" && value !== null && VOLATILE_WRITE in value;
}
function unwrapVolatile(value) {
  if (isVolatileRef(value)) return value.get();
  return value;
}
function liveSettingsFromRefs(entry) {
  const out = {};
  for (const key of SETTINGS_KEYS) {
    const value = unwrapVolatile(entry[key]);
    if (value !== void 0) out[key] = value;
  }
  return out;
}
function resolveAcpSettings(input) {
  return {
    modelContextLimit: input.modelContextLimit,
    autoModelContextLimit: input.autoModelContextLimit ?? SETTING_DEFAULTS.autoModelContextLimit,
    nudgeChangeFloorPct: input.nudgeChangeFloorPct,
    nudgeMaxContextLimitPct: input.nudgeMaxContextLimitPct ?? SETTING_DEFAULTS.nudgeMaxContextLimitPct,
    nudgeEmergencyThresholdPct: input.nudgeEmergencyThresholdPct ?? SETTING_DEFAULTS.nudgeEmergencyThresholdPct,
    autoNudge: input.autoNudge ?? SETTING_DEFAULTS.autoNudge
  };
}
var AcpSettingsSchema = z.object({
  modelContextLimit: z.number().step(1).min(1),
  autoModelContextLimit: z.boolean().default(SETTING_DEFAULTS.autoModelContextLimit),
  nudgeChangeFloorPct: z.number().min(0).max(1),
  nudgeMaxContextLimitPct: z.number().min(0).max(1).default(SETTING_DEFAULTS.nudgeMaxContextLimitPct),
  nudgeEmergencyThresholdPct: z.number().min(0).max(1).default(SETTING_DEFAULTS.nudgeEmergencyThresholdPct),
  autoNudge: z.boolean().default(SETTING_DEFAULTS.autoNudge)
});
function markVolatile(schema) {
  const capable = schema;
  return typeof capable.volatile === "function" ? capable.volatile.call(schema) : schema;
}
var AcpPluginConfigSchema = z.object({
  modelContextLimit: markVolatile(z.number().step(1).min(1)),
  autoModelContextLimit: markVolatile(z.boolean()),
  nudgeChangeFloorPct: markVolatile(z.number().min(0).max(1)),
  nudgeMaxContextLimitPct: markVolatile(z.number().min(0).max(1)),
  nudgeEmergencyThresholdPct: markVolatile(z.number().min(0).max(1)),
  autoNudge: markVolatile(z.boolean())
  // `disableBasic` deliberately stays OUT of this schema: it is a mount-time
  // decision, and this field set is the public SETTINGS contract (exactly six
  // volatile knobs — issue #193). It rides the raw composition row instead,
  // like `prompts` / `coreOverrides` / `textOverrides` do.
});
function describeSettingsChange(prev, next) {
  const warnings = [];
  if (next.nudgeChangeFloorPct !== void 0 && (next.nudgeChangeFloorPct <= 0 || next.nudgeChangeFloorPct > 1)) {
    warnings.push(
      `nudgeChangeFloorPct (${next.nudgeChangeFloorPct}) is not a fraction in (0, 1] \u2014 the movement gate is meaningless outside it`
    );
  }
  if (next.nudgeMaxContextLimitPct >= next.nudgeEmergencyThresholdPct) {
    warnings.push(
      `nudgeMaxContextLimitPct (${next.nudgeMaxContextLimitPct}) >= nudgeEmergencyThresholdPct (${next.nudgeEmergencyThresholdPct}) \u2014 the emergency tier loses its headroom`
    );
  }
  return {
    clearWindowCache: prev.modelContextLimit !== next.modelContextLimit || prev.autoModelContextLimit !== next.autoModelContextLimit,
    clearNudgeDedup: prev.autoNudge === false && next.autoNudge === true,
    warnings
  };
}
function parseSettingValue(raw) {
  const text = raw.trim();
  if (text === "true") return { ok: true, value: true };
  if (text === "false") return { ok: true, value: false };
  const num = Number(text);
  if (text !== "" && Number.isFinite(num)) return { ok: true, value: num };
  if (text === "null") return { ok: true, value: null };
  return {
    ok: false,
    reason: `"${text}" is not a valid value \u2014 use a number (0.65), true/false, or null to reset the key`
  };
}
function requireService(getService) {
  const service = getService();
  if (service === void 0) {
    throw new Error("runtime settings are not available in this process");
  }
  return service;
}
function makeSettingsCommandSurface(getService, getSnapshot) {
  let trackedRevision;
  const findDescriptor = () => {
    const service = getService();
    if (service === void 0) return void 0;
    const descriptor = service.describe().find((row) => String(row.ns) === ACP_SETTINGS_NAMESPACE);
    if (descriptor?.revision !== void 0) trackedRevision = descriptor.revision;
    return descriptor;
  };
  return {
    get available() {
      return getService() !== void 0;
    },
    snapshot: getSnapshot,
    describe: findDescriptor,
    async update(patch) {
      findDescriptor();
      await requireService(getService).update(ACP_SETTINGS_NAMESPACE, patch, trackedRevision);
    },
    async replaceSection(section) {
      findDescriptor();
      await requireService(getService).replace(ACP_SETTINGS_NAMESPACE, section, trackedRevision);
    }
  };
}

// src/presets.ts
var PRESET_NAMES = [
  "preserve",
  "relaxed",
  "balanced",
  "efficient",
  "aggressive"
];
var PRESETS = {
  preserve: {
    label: "keep context as long as possible \u2014 nudge only close to the limit",
    nudgeChangeFloorPct: 0.2,
    nudgeMaxContextLimitPct: 0.78,
    nudgeEmergencyThresholdPct: 0.93
  },
  relaxed: {
    label: "light-touch compression \u2014 nudges a little earlier than preserve",
    nudgeChangeFloorPct: 0.15,
    nudgeMaxContextLimitPct: 0.75,
    nudgeEmergencyThresholdPct: 0.9
  },
  balanced: {
    // == the current out-of-the-box engine defaults (kernel min 0.45, engine
    // max 0.70, engine emergency 0.85): choosing this changes nothing vs today.
    label: "default balance \u2014 the same thresholds the plugin ships with",
    nudgeChangeFloorPct: 0.1,
    nudgeMaxContextLimitPct: 0.7,
    nudgeEmergencyThresholdPct: 0.85
  },
  efficient: {
    label: "trim more often \u2014 favors low token usage over keeping full history",
    nudgeChangeFloorPct: 0.08,
    nudgeMaxContextLimitPct: 0.6,
    nudgeEmergencyThresholdPct: 0.78
  },
  aggressive: {
    label: "lean context \u2014 compresses early and frequently",
    nudgeChangeFloorPct: 0.05,
    nudgeMaxContextLimitPct: 0.5,
    nudgeEmergencyThresholdPct: 0.7
  }
};
function isPresetName(value) {
  return typeof value === "string" && PRESET_NAMES.includes(value);
}
function resolvePreset(name) {
  if (!isPresetName(name)) {
    throw new Error(`unknown preset "${name}" \u2014 valid presets: ${PRESET_NAMES.join(", ")}`);
  }
  return PRESETS[name];
}

// src/commands.ts
async function statusText(env, agent) {
  const session = agent.session;
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const totalTokens = ledger.reduce((sum, block) => sum + block.shadowedTokenCount, 0);
  const coreMessages = allLogMessages(session);
  const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session));
  const estimated = resolveTokenCount(agent, surfaceMessages);
  const window = await resolveEffectiveWindow(env, agent);
  const limit = window.limit;
  const hostNote = window.hostHeadroom === void 0 || window.hostThresholdRatio === void 0 ? window.hostPressureDiag === void 0 ? "" : `, host ceiling not applied (${window.hostPressureDiag})` : `, host ceiling ${window.hostCeilingByRatio ? "by thresholdRatio" : "by headroom"} = min(raw\xD7${window.hostThresholdRatio}, raw\u2212${window.outputReserved ?? 0}\u2212${window.hostHeadroom}), source ${window.hostPressureSource ?? "?"}`;
  const windowLine = window.rawLimit !== void 0 && window.outputReserved !== void 0 ? `  context window: ${limit} (raw ${window.rawLimit} \u2212 ${window.outputReserved} output reservation${hostNote}; ${windowSourceLabel(window)})` : `  context window: ${limit} (${windowSourceLabel(window)}${hostNote})`;
  const lines = [
    `ACP status \u2014 session ${session.id}`,
    `  blocks: ${ledger.length}`,
    `  tokens compressed: ${totalTokens}`,
    `  estimated context: ${estimated} / ${limit} (${Math.round(estimated / limit * 100)}%)`,
    windowLine
  ];
  if (env.preset !== void 0) {
    const ov = env.coreOverrides?.nudge;
    const pct2 = (value) => `${Math.round((value ?? 0) * 100)}%`;
    lines.push(
      `  preset: ${env.preset} (${PRESETS[env.preset].label}) [move ${pct2(ov?.changeFloorPct ?? env.nudgeChangeFloorPct)} \xB7 max ${pct2(ov?.maxContextLimitPct ?? env.nudgeMaxContextLimitPct)} \xB7 emergency ${pct2(ov?.emergencyThresholdPct ?? env.nudgeEmergencyThresholdPct)}]`
    );
  }
  if (window.probeFailed === true) {
    lines.push(`  \u26A0 window auto-detection failed \u2014 using the ${limit} fallback (change modelContextLimit or autoModelContextLimit via /acp-prune config \u2014 or restart \u2014 to re-probe)`);
  }
  const state = structuredClone(env.store.stateFor(session));
  const config = kernelConfigFor({ ...env, modelContextLimit: limit, modelContextRawLimit: window.rawLimit ?? limit, outputReservationTokens: window.outputReserved ?? 0, hostCompactionCeilingTokens: hostCeilingOf(window) });
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount: estimated });
  const nudge = turn.nudge;
  if (nudge !== void 0) {
    const label = nudge.shouldInject ? nudge.tier !== null ? `ACTIVE [T${nudge.tier}]` : "ACTIVE" : "idle";
    lines.push(`  nudge: ${label} \u2014 ${nudge.reason}`);
    if (!nudge.shouldInject) {
      const maxPct = config.nudge.maxContextLimitPct;
      const pressureLimit = window.rawLimit ?? limit;
      const toNudge = Math.max(0, Math.round(maxPct * pressureLimit - estimated));
      lines.push(`  next nudge: ~${toNudge.toLocaleString()} tokens to go (usage ${Math.round(nudge.contextUsage * 100)}% \u2192 ${Math.round(maxPct * 100)}% line)`);
    }
  }
  for (const block of ledger) {
    const tier = block.tier > 1 ? ` [T${block.tier}]` : "";
    const seqs = block.shadowedSeqs;
    const envelope = spanEnvelope(seqs);
    const span = envelope === void 0 ? "\u2014" : `${envelope.lo}..${envelope.hi}`;
    lines.push(`  - ${block.blockId.slice(0, 8)}${tier}: seqs ${span} \u2014 ${block.summary.replace(/\s+/g, " ").slice(0, 80)}`);
  }
  return lines.join("\n");
}
function compressText(_env, agent, args, sourceCommandId) {
  if (args.length < 3) {
    return "/acp-prune compress <startSeq> <endSeq> <summary...>";
  }
  const rawStart = Number(args[0]);
  const rawEnd = Number(args[1]);
  const summary = args.slice(2).join(" ");
  if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd)) {
    return "/acp-prune compress: startSeq and endSeq must be integers";
  }
  const swapped = rawStart > rawEnd;
  const startSeq = swapped ? rawEnd : rawStart;
  const endSeq = swapped ? rawStart : rawEnd;
  const session = agent.session;
  const { start, end } = resolveSurfaceRange(session, startSeq, endSeq);
  if (blockRefForSummarySeq(session, start) !== null || blockRefForSummarySeq(session, end) !== null) {
    return "/acp-prune compress: the range touches a compressed block summary node \u2014 distill it with the compress tool (seq-based batch), not /acp-prune compress";
  }
  const shadowed = shadowedSeqsOf(session, start, end);
  const instructionHits = guardedRowsInSpan(guardedSurfaceSeqsOf(session), shadowed);
  if (instructionHits.length > 0) {
    return protectedRowRejectionNote(start, end, instructionHits, shadowed, session);
  }
  const carriers = liveCheckpointCarriersInSpan(session, shadowed);
  if (carriers.length > 0) {
    return `/acp-prune compress:${liveCarrierRejectionNote(start, end, carriers)}`;
  }
  const shadowedTokens = shadowedTokensViaMeter(session, shadowed, agent.ctx);
  const { provider, model } = routeFor(agent);
  const { compactionId } = runCompactionTransaction(session, {
    start,
    end,
    shadowedSeqs: shadowed,
    summary: [{ type: "text", text: summary }],
    shadowedTokenCount: shadowedTokens,
    provider,
    model,
    // A slash command IS a human command: without this the checkpoint node could not
    // be correlated with the `/acp-prune compress` that asked for it, while the
    // `/compact` path (compactNow) already carries the id.
    ...sourceCommandId === void 0 ? {} : { sourceCommandId }
  });
  setCalibrationAnchor(session, surfaceTokens(session));
  return `Compressed seqs ${start}..${end} (${shadowed.length} messages) as block ${compactionId.slice(0, 8)}${swapped ? ` (args ${rawStart}..${rawEnd} were reversed \u2014 swapped)` : ""}`;
}
var DECOMPRESS_USAGE = "/acp-prune decompress <blockId> [offset] [limit]";
function decompressText(_env, agent, args) {
  if (args.length < 1) return DECOMPRESS_USAGE;
  const offset = args[1] === void 0 ? 0 : Number(args[1]);
  if (!Number.isInteger(offset) || offset < 0) return `${DECOMPRESS_USAGE} \u2014 offset must be a non-negative integer`;
  const limit = args[2] === void 0 ? DEFAULT_DECOMPRESS_PAGE : Number(args[2]);
  if (!Number.isInteger(limit) || limit < 1 || limit > DEFAULT_DECOMPRESS_PAGE) return `${DECOMPRESS_USAGE} \u2014 limit must be an integer between 1 and ${DEFAULT_DECOMPRESS_PAGE}`;
  const session = agent.session;
  const blockId = blockIdOfKernelRef(session, args[0]);
  const ledger = rebuildBlockLedger(sessionEventsOf(session));
  const block = blockId === null ? ledger.find((entry) => entry.blockId.startsWith(args[0])) : ledger.find((entry) => entry.blockId === blockId);
  if (block === void 0) return `block "${args[0]}" not found (see /acp-prune status)`;
  const expanded = expandShadowedSeqs(session, block.blockId);
  const page = sliceDecompressPage(
    expanded,
    offset,
    limit,
    DEFAULT_DECOMPRESS_PAGE_CHARS,
    (seq) => extractEventText(eventAtOf(session, seq)).length
  );
  if (page.seqs.length === 0) {
    if (page.total === 0) return `Block ${block.blockId} \u2014 ${block.summary}

(no recoverable content)`;
    return `block ${block.blockId} has ${page.total} messages; offset ${offset} is past the end \u2014 use an offset below ${page.total}`;
  }
  const parts = page.seqs.map((seq) => extractEventText(eventAtOf(session, seq))).filter((text) => text.length > 0);
  const lines = [
    `Block ${block.blockId} \u2014 ${block.summary}`,
    `[messages ${page.offset + 1}..${page.offset + page.seqs.length} of ${page.total}]`
  ];
  if (!page.exhausted) lines.push(`Continue with: /acp-prune decompress ${block.blockId.slice(0, 8)} ${page.offset + page.seqs.length}`);
  lines.push("", parts.join("\n\n") || "(no recoverable content)");
  return lines.join("\n");
}
function acpCommand(env) {
  return {
    name: "acp-prune",
    description: "Active Context Pruning \u2014 model-driven context compression. Usage: /acp-prune status | /acp-prune compress <startSeq> <endSeq> <summary> | /acp-prune decompress <blockId> [offset] [limit] | /acp-prune config [list|set <key> <value>|reset <key>|all]",
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      if (raw === "" || raw === "status") {
        return { kind: "success", text: await statusText(env, invocation.agent) };
      }
      if (raw === "config" || raw.startsWith("config ")) {
        return { kind: "success", text: await configText(env, raw.slice("config".length).trim()) };
      }
      if (raw.startsWith("compress")) {
        return { kind: "success", text: compressText(env, invocation.agent, raw.slice("compress".length).trim().split(/\s+/), invocation.commandId) };
      }
      if (raw.startsWith("decompress")) {
        return { kind: "success", text: decompressText(env, invocation.agent, raw.slice("decompress".length).trim().split(/\s+/)) };
      }
      return { kind: "error", text: `unknown /acp-prune subcommand "${raw.split(/\s+/)[0]}" \u2014 use status | compress | decompress | config` };
    }
  };
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isSettingsKey(key) {
  return SETTINGS_KEYS.includes(key);
}
function settingsWriteFailure(error) {
  if (error instanceof SettingsConflictError) {
    return "conflict: another writer changed this setting at the same time \u2014 run /acp-prune config again";
  }
  return `rejected: ${String(error)}`;
}
function formatSettingsValue(key, value) {
  if (value === void 0) {
    if (key === "modelContextLimit") return "auto";
    if (key === "nudgeChangeFloorPct") return "0.10 (kernel)";
    return "\u2014";
  }
  return String(value);
}
function configListText(surface) {
  if (surface === void 0) return "runtime settings are not wired in this engine build";
  const snapshot = surface.snapshot();
  const descriptor = surface.describe();
  const lines = [
    'ACP runtime settings \u2014 namespace "compaction-acp"',
    "  key                         value        source"
  ];
  for (const key of SETTINGS_KEYS) {
    const userSection = isRecord(descriptor?.user) ? descriptor.user : {};
    const baseSection = isRecord(descriptor?.base) ? descriptor.base : {};
    const source = key in userSection ? "user" : key in baseSection ? "base" : "default";
    lines.push(`  ${key.padEnd(27)} ${formatSettingsValue(key, snapshot[key]).padEnd(12)} ${source}`);
  }
  lines.push("", "  changes apply to running sessions immediately (no restart)");
  lines.push("  coreOverrides (composition layer) merge LAST and beat these values on same-name keys");
  lines.push("  /acp-prune config reset <key> returns the key to the composition row / engine default");
  return lines.join("\n");
}
async function configSetText(surface, key, rawValue) {
  if (!isSettingsKey(key)) {
    return `unknown key "${key}" \u2014 keys: ${SETTINGS_KEYS.join(", ")}`;
  }
  if (surface === void 0) return "runtime settings are not wired in this engine build";
  if (!surface.available) {
    return "no settings provider in this process \u2014 edit the compaction-acp row in cordis.patch.yml instead (a restart applies it)";
  }
  const parsed = parseSettingValue(rawValue);
  if (!parsed.ok) return parsed.reason;
  if (parsed.value === null) {
    return configResetText(surface, key);
  }
  if ((key === "autoNudge" || key === "autoModelContextLimit") && typeof parsed.value !== "boolean") {
    return `${key} takes true or false (got "${String(parsed.value)}")`;
  }
  const patch = key === "autoNudge" || key === "autoModelContextLimit" ? { [key]: parsed.value } : { [key]: parsed.value };
  try {
    await surface.update(patch);
  } catch (error) {
    return settingsWriteFailure(error);
  }
  const windowNote = key === "modelContextLimit" || key === "autoModelContextLimit" ? "\n  window cache cleared \u2014 the next step re-resolves the context window" : "";
  return `\u2713 ${key} = ${String(parsed.value)} \u2014 applied to running sessions${windowNote}`;
}
async function configResetText(surface, target) {
  if (surface === void 0) return "runtime settings are not wired in this engine build";
  if (!surface.available) {
    return "no settings provider in this process \u2014 edit the compaction-acp row in cordis.patch.yml instead (a restart applies it)";
  }
  if (target === "all") {
    try {
      await surface.replaceSection({});
    } catch (error) {
      return settingsWriteFailure(error);
    }
    return "\u2713 all runtime settings reset \u2014 values now come from the composition row / engine defaults";
  }
  if (!isSettingsKey(target)) {
    return `unknown key "${target}" \u2014 keys: ${SETTINGS_KEYS.join(", ")}`;
  }
  const descriptor = surface.describe();
  const userSection = isRecord(descriptor?.user) ? { ...descriptor.user } : {};
  delete userSection[target];
  try {
    await surface.replaceSection(userSection);
  } catch (error) {
    return settingsWriteFailure(error);
  }
  const baseSection = isRecord(descriptor?.base) ? descriptor.base : {};
  const baseValue = baseSection[target];
  return `\u2713 ${target} reset \u2014 it now reads ${baseValue === void 0 ? "the engine default" : `the composition value ${String(baseValue)}`}`;
}
async function configText(env, rest) {
  const surface = env.settingsCommand;
  const args = rest.split(/\s+/).filter((part) => part.length > 0);
  const verb = args[0] ?? "list";
  if (verb === "list") return configListText(surface);
  if (verb === "set") {
    if (args.length < 3) return "usage: /acp-prune config set <key> <value> (e.g. /acp-prune config set nudgeMaxContextLimitPct 0.72)";
    return configSetText(surface, args[1], args.slice(2).join(" "));
  }
  if (verb === "reset") {
    return configResetText(surface, args[1] ?? "all");
  }
  return `unknown /acp-prune config verb "${verb}" \u2014 use list | set <key> <value> | reset <key>|all`;
}

// src/registration.ts
var ACP_TOOL_NAMES = [COMPRESS_TOOL_NAME, "recall", "acp_status"];
var ACP_COMMAND_NAME = "acp-prune";
function shouldRestoreTool(tools, agent, name) {
  if (tools.get === void 0) return false;
  if (tools.get(name, agent) !== void 0) return false;
  return tools.get(name) === void 0;
}
function healRegistrations(env, tools, commands, agent) {
  const result = { tools: [], command: false };
  if (tools !== void 0) {
    let definitions;
    for (const name of ACP_TOOL_NAMES) {
      if (!shouldRestoreTool(tools, agent, name)) continue;
      definitions ??= new Map(makeTools(env).map((definition2) => [definition2.name, definition2]));
      const definition = definitions.get(name);
      if (definition === void 0) continue;
      try {
        tools.register(definition);
        result.tools.push(name);
      } catch {
      }
    }
  }
  if (commands !== void 0 && commands.find !== void 0 && commands.find(agent, ACP_COMMAND_NAME) === void 0) {
    try {
      commands.register(acpCommand(env));
      result.command = true;
    } catch {
    }
  }
  return result;
}

// src/system-prompt.ts
var ACP_SYSTEM_PROMPT = renderSystemPrompt(DEFAULT_PROMPTS);
var ACP_SYSTEM_PROMPT_ORDER = 150;

// src/host-pressure.ts
var HOST_HEADROOM_DEFAULT = 65536;
var HOST_THRESHOLD_RATIO_DEFAULT = 0.8;
function positiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}
function ratio(value) {
  return typeof value === "number" && value > 0 && value <= 1;
}
function policyOf(entry, provider, model) {
  const policy = entry;
  if (policy === null || policy === void 0) return null;
  if (policy.provider !== provider || policy.model !== model) return null;
  return positiveInt(policy.headroomTokens) && ratio(policy.thresholdRatio) ? { headroomTokens: policy.headroomTokens, thresholdRatio: policy.thresholdRatio } : null;
}
function realmCompactionProvider(agent) {
  try {
    const found = agent.ctx?.get?.("compaction");
    return found ?? null;
  } catch {
    return null;
  }
}
function isSelf(provider) {
  if (provider?.acpEngine === true) return true;
  return (provider?.constructor?.name ?? "").endsWith("AcpCompactionEngine");
}
function* mountedCompactionProviders(ctx) {
  const registry2 = ctx?.registry;
  if (typeof registry2?.values !== "function") return;
  for (const runtime of registry2.values()) {
    for (const fiber of runtime?.fibers ?? []) {
      for (const impl of fiber?.provisions ?? []) {
        if (impl?.name === "compaction" && impl.value !== void 0) yield impl.value;
      }
    }
  }
}
function findHostProvider(agent) {
  const direct = realmCompactionProvider(agent);
  if (direct !== null && !isSelf(direct)) return { probe: direct, via: "scope" };
  for (const candidate of mountedCompactionProviders(agent.ctx)) {
    if (!isSelf(candidate)) return { probe: candidate, via: "registry" };
  }
  return null;
}
function hostPressureFor(agent, provider, model, mode, overrides) {
  if (mode === "off") return null;
  const read = mode === "detect" ? findHostProvider(agent)?.probe ?? null : null;
  if (mode === "detect" && read === null) return null;
  const config = read?.config;
  const looksLikeBasic = config !== void 0 && (positiveInt(config.headroomTokens) || ratio(config.thresholdRatio)) && (read?.constructor?.name ?? "").toLowerCase().includes("basic");
  if (looksLikeBasic && config !== void 0) {
    const routed = Array.isArray(config.modelPolicies) ? config.modelPolicies.map((entry) => policyOf(entry, provider, model)).find(Boolean) : void 0;
    const headroomTokens = overrides?.headroomTokens ?? routed?.headroomTokens ?? (positiveInt(config.headroomTokens) ? config.headroomTokens : HOST_HEADROOM_DEFAULT);
    const thresholdRatio = overrides?.thresholdRatio ?? routed?.thresholdRatio ?? (ratio(config.thresholdRatio) ? config.thresholdRatio : HOST_THRESHOLD_RATIO_DEFAULT);
    return { headroomTokens, thresholdRatio, source: "provider" };
  }
  if (mode === "detect" && read !== null) {
    return null;
  }
  return {
    headroomTokens: overrides?.headroomTokens ?? HOST_HEADROOM_DEFAULT,
    thresholdRatio: overrides?.thresholdRatio ?? HOST_THRESHOLD_RATIO_DEFAULT,
    source: "mirror"
  };
}
function hostPressureDiag(agent, mode) {
  if (mode === "off") return "off (window minus output reservation)";
  if (mode === "mirror") return "mirrored host defaults (provider not probed)";
  const scope = realmCompactionProvider(agent);
  const found = findHostProvider(agent);
  if (found === null) {
    return scope === null ? "no compaction provider in this scope or in any realm" : "ACP answers compaction in this scope, and no host backend is mounted in any realm";
  }
  const name = found.probe.constructor?.name || "anonymous";
  const where = found.via === "registry" ? " via the process registry" : " in this scope";
  const config = found.probe.config;
  if (config === void 0) return `provider ${name}${where}: no readable config property`;
  if (!positiveInt(config.headroomTokens) && !ratio(config.thresholdRatio)) {
    return `provider ${name}${where}: config carries neither headroomTokens nor thresholdRatio`;
  }
  if (!name.toLowerCase().includes("basic")) return `provider ${name}${where}: not recognised as compaction-basic`;
  return `provider ${name}${where} (exact)`;
}
var headerCache = /* @__PURE__ */ new WeakMap();
function liveRequestMaxTokens(agent) {
  let events;
  try {
    events = sessionEventsOf(agent.session);
  } catch {
    return null;
  }
  const cached = headerCache.get(agent.session);
  if (cached !== void 0 && cached.logLength === events.length) return cached.maxTokens;
  let maxTokens = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type !== "request/header") continue;
    const header = event.data?.header;
    const value = header?.config?.maxTokens;
    maxTokens = positiveInt(value) ? value : null;
    break;
  }
  headerCache.set(agent.session, { logLength: events.length, maxTokens });
  return maxTokens;
}
function hostPressureCeiling(rawLimit, reserved, pressure) {
  if (pressure === null) return null;
  const messageBudget = rawLimit - reserved;
  if (messageBudget <= 0) return null;
  const pressureBudget = messageBudget - pressure.headroomTokens;
  if (pressureBudget <= 0) return null;
  return Math.floor(Math.min(rawLimit * pressure.thresholdRatio, pressureBudget));
}
function hostPressureFacts(window) {
  if (window.hostHeadroom === void 0 || window.hostThresholdRatio === void 0) return null;
  return {
    rawLimit: window.rawLimit ?? window.limit,
    ceiling: window.limit,
    byRatio: window.hostCeilingByRatio === true,
    thresholdRatio: window.hostThresholdRatio,
    headroomTokens: window.hostHeadroom,
    outputReserved: window.outputReserved ?? 0,
    source: window.hostPressureSource ?? "mirror"
  };
}

// src/tool-result-truncate.ts
import { PRUNE_MARKER, ToolResultPruner, codePointLength, resolveConfig } from "@deepseek-ai/dsh-compaction-tool-result-pruner";
var DEFAULT_TRUNCATE_CHARS = 8192;
function hostPrunerDelegate(thresholdChars) {
  const delegate = Object.create(ToolResultPruner.prototype);
  delegate.config = resolveConfig({ thresholdChars });
  return delegate;
}
function isTextBlock(block) {
  const b = block;
  return typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string";
}
function truncateToolResultContent(content, pruner) {
  let charsBefore = 0;
  let charsAfter = 0;
  let changed = false;
  const out = [];
  for (const block of content) {
    const b = block;
    if (b === null || typeof b !== "object" || b.type !== "tool-result" || !Array.isArray(b.content)) {
      out.push(block);
      continue;
    }
    const nested = b.content;
    let nestedBefore = 0;
    for (const inner of nested) {
      if (isTextBlock(inner)) nestedBefore += codePointLength(inner.text);
    }
    charsBefore += nestedBefore;
    const pruned = pruner.pruneContent(nested);
    if (pruned === null) {
      charsAfter += nestedBefore;
      out.push(block);
      continue;
    }
    for (const inner of pruned) {
      if (isTextBlock(inner)) charsAfter += codePointLength(inner.text);
    }
    out.push({ ...b, content: pruned });
    changed = true;
  }
  if (!changed) return null;
  return { content: out, charsBefore, charsAfter };
}
function truncateToolResults(session, processed, thresholdChars) {
  const pruned = [];
  let charsRemoved = 0;
  if (thresholdChars <= 0) return { pruned, charsRemoved };
  const pruner = hostPrunerDelegate(thresholdChars);
  for (const seq of [...session.surface.nodes]) {
    if (processed.has(seq)) continue;
    const event = eventAtOf(session, seq);
    if (event === void 0 || event.type !== "tool/result") continue;
    if (spillPathsOfEvent(event).length > 0) continue;
    const rawMessage = event.data.message;
    if (rawMessage === null || rawMessage === void 0 || typeof rawMessage !== "object") continue;
    const message = rawMessage;
    const replacement = truncateToolResultContent(message.content ?? [], pruner);
    if (replacement === null) continue;
    const callId = toolCallIdOfResultEvent(event) ?? "";
    session.append([["compaction/prune", {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: hostPriceEvent(event)
    }]]);
    const replacementData = { ...event.data };
    replacementData.message = { ...message, content: replacement.content };
    const replacementEvent = session.append([["tool/result", replacementData, {
      surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq]
    }]])[0];
    processed.add(replacementEvent.seq);
    pruned.push({ originalSeq: seq, replacementSeq: replacementEvent.seq, callId, charsBefore: replacement.charsBefore, charsAfter: replacement.charsAfter });
    charsRemoved += replacement.charsBefore - replacement.charsAfter;
  }
  return { pruned, charsRemoved };
}

// src/index.ts
var MIN_OVERFLOW_FOLD_TOKENS = 4096;
var OVERFLOW_FOLD_WINDOW_RATIO = 0.1;
var OVERFLOW_FOLD_PASSES = 3;
var DEFAULT_CONFIG = {
  autoModelContextLimit: true,
  autoTools: true,
  autoCommand: true,
  autoNudge: true,
  // Same default as the host's compaction-basic policy: one owned retry per
  // unrelieved overflow, then the original error is preserved.
  maxOverflowRetries: 1,
  // ACP is the only summarizer: the host's own `compaction-basic` engine would
  // otherwise fold on its own schedule with a summary contract it never read.
  // Default OFF — the plugin never changes the host composition (a review pass).
  disableBasic: false,
  // Default ON: the host backend is the fallback that actually takes the
  // session, so its trigger line is the real ceiling and ACP's pressure must
  // never read more generous than the host sees. `off` restores the
  // window-minus-output-cap denominator for profiles that disable basic.
  hostPressureMode: "detect",
  // Nudge thresholds: engine defaults 0.70/0.85 — deliberately below the
  // kernel/billion-context-pi 0.75/0.95. 0.95 leaves no room to act before
  // the API rejects, and the host's compaction-basic line (thresholdRatio
  // 0.80) shadows it in standard/code/cordis modes; 0.70 keeps the forced
  // over-limit nudge ahead of that 80% line. Explicit values always win
  // against these defaults — `coreOverrides` merges last and beats them on
  // same-name keys.
  nudgeMaxContextLimitPct: 0.7,
  nudgeEmergencyThresholdPct: 0.85,
  // No-action degrade fold: after 3 consecutive emergency-nudged turns without
  // a successful compress the engine folds the largest eligible span itself
  // (once per session, FOLD PROVENANCE stamped with the degrade cause, no overflow retry spent).
  emergencyFoldAfterTurns: 3,
  // Tool-result middle truncation: the host's own default budget (one source —
  // `DEFAULT_TRUNCATE_CHARS`), so a truncated result is byte-identical to what
  // compaction-basic would have pruned. 0 disables.
  toolResultPruneChars: DEFAULT_TRUNCATE_CHARS,
  // The host backend's instruction is untouched unless an operator asks: a rewrite
  // changes what a FALLBACK fold writes, and English is what the host's own
  // prior-checkpoint merge rule was written against.
  nativeCompactLanguage: "off"
};
function resolveAcpConfig(config = {}) {
  const resolved = resolvePresetThresholds({ ...DEFAULT_CONFIG, ...config }, config);
  assertNudgeThresholdOrder(resolved);
  const maxOverflowRetries = resolved.maxOverflowRetries ?? 1;
  if (!Number.isInteger(maxOverflowRetries) || maxOverflowRetries < 0) {
    throw new Error(`maxOverflowRetries must be a non-negative integer (got ${maxOverflowRetries})`);
  }
  return { ...resolved, maxOverflowRetries, emergencyFoldAfterTurns: normalizeEmergencyFoldAfterTurns(resolved.emergencyFoldAfterTurns), toolResultPruneChars: normalizeToolResultPruneChars(resolved.toolResultPruneChars), ...resolved.foldFloorPct === void 0 ? {} : { foldFloorPct: normalizeFoldFloorPct(resolved.foldFloorPct) } };
}
function normalizeFoldFloorPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`foldFloorPct must be a number between 0 and 1 (got ${String(value)})`);
  }
  return value;
}
function normalizeToolResultPruneChars(value) {
  if (value === void 0) return DEFAULT_TRUNCATE_CHARS;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`toolResultPruneChars must be a non-negative integer (got ${value})`);
  }
  return value;
}
function normalizeEmergencyFoldAfterTurns(value) {
  if (value === void 0) return 3;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`emergencyFoldAfterTurns must be a non-negative integer (got ${value})`);
  }
  return value;
}
function resolvePresetThresholds(base, config) {
  if (base.preset === void 0) return base;
  const preset = resolvePreset(base.preset);
  return {
    ...base,
    nudgeChangeFloorPct: config.nudgeChangeFloorPct ?? preset.nudgeChangeFloorPct,
    nudgeMaxContextLimitPct: config.nudgeMaxContextLimitPct ?? preset.nudgeMaxContextLimitPct,
    nudgeEmergencyThresholdPct: config.nudgeEmergencyThresholdPct ?? preset.nudgeEmergencyThresholdPct
  };
}
function presetFilledSettingsEntry(config) {
  const entry = filterSettingsEntry(config);
  if (config.preset === void 0) return entry;
  const preset = resolvePreset(config.preset);
  return {
    ...entry,
    nudgeChangeFloorPct: config.nudgeChangeFloorPct ?? preset.nudgeChangeFloorPct,
    nudgeMaxContextLimitPct: config.nudgeMaxContextLimitPct ?? preset.nudgeMaxContextLimitPct,
    nudgeEmergencyThresholdPct: config.nudgeEmergencyThresholdPct ?? preset.nudgeEmergencyThresholdPct
  };
}
function assertNudgeThresholdOrder(config) {
  const { nudgeChangeFloorPct: changeFloor, nudgeMaxContextLimitPct: max, nudgeEmergencyThresholdPct: emergency } = config;
  const describe = `changeFloor ${changeFloor ?? "kernel default"} / max ${max ?? "kernel default"} / emergency ${emergency ?? "kernel default"}`;
  if (changeFloor !== void 0 && (changeFloor <= 0 || changeFloor > 1)) {
    throw new Error(`nudge thresholds are invalid (${describe}) \u2014 nudgeChangeFloorPct must be a fraction in (0, 1]`);
  }
  if (max !== void 0 && emergency !== void 0 && max > emergency) {
    throw new Error(`nudge thresholds are inverted (${describe}) \u2014 nudgeMaxContextLimitPct must be <= nudgeEmergencyThresholdPct`);
  }
}
var AcpCompactionEngine = class _AcpCompactionEngine extends CompactionEngine {
  /**
   * Static plugin config schema — cordis reads `plugin.Config` off the raw
   * plugin value at fiber start and validates the composition row against it
   * (`resolveConfig`). Class-shaped mounts carry this (the bundle/composition
   * row path); function-shaped mounts skip validation and receive plain
   * values. On dsh-settings ≥ 0.1.7 hosts this SAME schema is what SettingsForms
   * builds its form from — the volatile fields are exactly what `/acp-prune
   * config` exposes (see AcpPluginConfigSchema for why fields are volatile and
   * default-free).
   */
  static Config = AcpPluginConfigSchema;
  /**
   * Marks this instance as OUR engine, for `hostPressureFor`'s self check. A
   * field, not a class-name comparison: `npm run build` bundles with tsup, which
   * minifies — `constructor.name` reads `_AcpCompactionEngine` in `dist/index.js`
   * (live, host 0.2.3), so the name test silently failed and ACP's own instance
   * was handed to the host-pressure reader as if it were the host backend.
   */
  acpEngine = true;
  /** The framework-agnostic ACP compression core, reused verbatim. */
  kernel;
  /** Per-session kernel state. */
  store;
  /** Resolved engine configuration. */
  config;
  /** Resolved prompt templates (validated at construction — fail-fast on template typos). */
  prompts;
  /**
   * One-line diagnostics from `textOverrides` (unknown ids, oversized values).
   * Empty when nothing was overridden. Logged once at construction and echoed by
   * `acp_status`, because a composition-row config has no other visible surface.
   */
  textOverrideLines;
  /** The prompt set ACTUALLY applied to the current step: `prompts` in native
   *  mode, its PTC variant in code mode (src/ptc.ts). `prompts` keeps the
   *  composition value so introspection and tests see what was configured. */
  currentPrompts;
  /** The calling convention the currently registered surface was built for. */
  appliedStyle;
  /** Disposers of the tool registrations this instance made — `tools.register()`
   *  returns the exact disposer, which is what lets a mode flip REPLACE the
   *  descriptions instead of stacking a second layer per flip. */
  toolDisposers = [];
  /** Same, for the ACP system-prompt section (`systemPrompt.section()`). */
  systemPromptDisposer;
  /** Per session: the newest leaked direct call already corrected, plus how many
   *  corrections were spent (the leak is silent on the host, so the nudge is the
   *  only channel — bounded to avoid a per-step nag). */
  ptcLeakNotes = /* @__PURE__ */ new Map();
  /**
   * The environment wired into tools / command / nudge. Exposed so tests (and
   * introspection) can assert the forwarding actually happened: the config
   * chain user config → this.config → env → kernelConfigFor is all OPTIONAL
   * fields, so a dropped forwarding line fails typecheck silently and would
   * revive lost-config bugs with every unit test green.
   */
  env;
  /** Set once the host's own auto-compaction entry has been handled (or proven absent), so the lookup runs at most once. */
  basicCompactionHandled = false;
  lastNudgeTurn = new LruMap(DEFAULT_SESSION_CACHE_LIMIT);
  /** Per-session set of surface seqs already truncated by the tool-result middle-truncation pass (src/tool-result-truncate.ts) — a replaced node must never be re-truncated. */
  truncatedToolResults = new LruMap(DEFAULT_SESSION_CACHE_LIMIT);
  /** Per-session emergency-nudge injection budget for the current user turn (issue #108). */
  emergencyNudges = /* @__PURE__ */ new Map();
  /** Successful compress call ids awaiting their tool/result so the pair can be hidden. */
  compressCallIdsToHide = /* @__PURE__ */ new Set();
  /** Per provider/model route the resolved window (probe failures cached too). */
  windowCache = /* @__PURE__ */ new Map();
  /** Live settings snapshot thunk (composition → user settings layer); swapped when the settings provider attaches (installSection on ≤0.1.6 lines, volatile-ref re-read on the ≥0.1.7 forms line). */
  readSettingsSource = () => resolveAcpSettings({});
  /** Hot-apply driver: re-reads the live source and runs the change diff; called once per agent step, a no-op unless something changed. */
  resyncSettings = () => {
  };
  /** The settings service, captured lazily for /acp-prune config (undefined in provider-less processes). Structurally typed — both host lines' real services satisfy it. */
  settingsService;
  /** /acp-prune config read/write surface. */
  settingsCommand;
  /** Per route the adapter's per-request output cap (the output reservation); null = undisclosed. */
  outputReservationCache = /* @__PURE__ */ new Map();
  /** Per-agent context-overflow recovery budget (mirrors the host's `overflowRetries`). */
  overflowRetries = /* @__PURE__ */ new Map();
  /** Per-session overflow agents, so session progress can reset the recovery budget. */
  overflowSessions = /* @__PURE__ */ new Map();
  /**
   * 方案 D layer 3 — per-session no-action counter. +1 whenever an EMERGENCY
   * nudge (≥ nudgeEmergencyThresholdPct) is actually injected and the session
   * has not yet degraded; reset to 0 whenever a successful compress lands (the
   * tool/result listener sees the call id that handleCompress queued for
   * hiding). The counter lives for the engine's lifetime, so an idle/overnight
   * resume at high pressure counts from where it left off — the cross-day
   * "first step after idle is already over the line" scenario degrades after
   * the configured K turns, not after K fresh turns.
   */
  noActionTurns = new LruMap(DEFAULT_SESSION_CACHE_LIMIT);
  /** Sessions that already took the one-time no-action degrade fold (loop guard). */
  degradedSessions = new LruMap(DEFAULT_SESSION_CACHE_LIMIT);
  /**
   * The USER TURN the no-action counter was last incremented on. `agent/pre-step`
   * runs per AGENT STEP and an emergency nudge may inject up to
   * `EMERGENCY_NUDGE_MAX_PER_TURN` (3) times inside one turn, so counting
   * injections would let `emergencyFoldAfterTurns: 3` fire inside a single turn
   * (cross-review 2026-11-28: both reviewers, independently). One increment per
   * turn is what the knob's documented unit means.
   */
  noActionCountedTurn = new LruMap(DEFAULT_SESSION_CACHE_LIMIT);
  /** The turn the degrade fold was last ATTEMPTED on — one attempt per turn, whatever the outcome. */
  degradeAttemptTurn = new LruMap(DEFAULT_SESSION_CACHE_LIMIT);
  /**
   * Hand over the host's own compaction entry ON THE ROOT PLANE, at most once per
   * plane. This is a handoff, not a deletion of the host policy (a review pass:
   * the host backend is the DEFAULT FALLBACK) — only the root-plane row is
   * touched, so preset realms keep their `compaction-basic` and everything the
   * fallback provides.
   *
   * A composition may load BOTH engines. `compaction-basic` runs its own
   * `agent/pre-step` auto-compaction (`config.auto` defaults to true) and
   * writes a summary that never read the ACP note contract — measured on a
   * live session: 121 messages / 77,280 tokens folded into a 32-character
   * summary with every user constraint in that span gone. Disabling its loader
   * entry is a RUNTIME action: `Entry.update({ disabled: true })` writes the
   * option and then disposes that entry's fiber
   * (`cordis-plugin-loader/lib/index.js`, `Entry.update` → `fiber.dispose()`),
   * so no restart is involved.
   *
   * ONE plane is touched, deliberately:
   * - the loader ROOT plane — the composition row the profile patch disables at
   *   rest; found through `loader.entries()` and disabled the same way.
   *
   * The other plane exists but is NEVER reached, and that is the whole safety of
   * this feature: the cordis preset (dsh-web-app `presets/cordis.patch.yml`)
   * mounts its compaction group inside the agent preset's own `EntryTree`
   * (`dsh-agent-preset-registry` PresetTree, `isolate: { compaction: true }`),
   * which the root loader's `entries()` can NEVER see (measured against loader
   * 1.2.0: a preset tree is a separate `EntryTree` rooted at the agent's scope
   * fiber, not a subtree of the main loader). Those realm rows are reachable
   * through the global service store (`ctx.reflect.store`, keyed by the realm's
   * own Symbol — `impl.ctx.fiber.entry` hands back the owning loader Entry), and
   * a store walk over them was tried and RETIRED — see the retirement note in
   * this method's body for why it must never come back.
   *
   * Fail-open in every direction — no loader service, no matching entry, or a
   * throwing dispose each log ONE warning and leave the plugin running. A mount
   * failure here would cost the session its only compression path, which is
   * strictly worse than two engines competing.
   */
  disableBasicOnce() {
    if (this.basicCompactionHandled || !this.config.disableBasic) return;
    let loader;
    let loaderMissing = false;
    try {
      loader = this.ctx.loader;
    } catch {
      loaderMissing = true;
    }
    if (!loaderMissing) {
      try {
        if (loader !== void 0 && typeof loader.entries === "function") {
          for (const entry of loader.entries()) {
            if (entry.options?.id !== "compaction-basic") continue;
            if (typeof entry.id === "string" && entry.id.includes(":")) continue;
            this.basicCompactionHandled = true;
            this.ctx.logger.warn("billion-context-dsh: root-plane compaction-basic disabled \u2014 handoff to ACP on this plane only; preset-realm basic stays mounted as the default fallback, so /compact and realm auto-compaction are unaffected");
            void Promise.resolve(entry.update({ disabled: true })).catch((error) => {
              const message = error instanceof Error ? error.message : String(error);
              this.ctx.logger.warn(`billion-context-dsh: could not disable compaction-basic: ${message} (will not retry)`);
            });
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.ctx.logger.warn(`billion-context-dsh: compaction-basic lookup failed: ${message}; will retry at the next pre-step`);
        return;
      }
    }
    if (loaderMissing) this.basicCompactionHandled = true;
  }
  constructor(ctx, config = {}) {
    super(ctx);
    this.config = resolveAcpConfig({ ...config, ...liveSettingsFromRefs(filterSettingsEntry(config)) });
    const textReport = applyTextOverrides(resolvePrompts(config.prompts), config.textOverrides);
    this.prompts = textReport.prompts;
    this.textOverrideLines = textOverrideWarningLines(textReport);
    if (this.textOverrideLines.length > 0) {
      for (const line of this.textOverrideLines) this.ctx.logger.warn(`billion-context-dsh: ${line}`);
    }
    this.appliedStyle = this.config.toolCallStyle === "ptc" ? "ptc" : "native";
    this.currentPrompts = this.appliedStyle === "ptc" ? toPtcPrompts(this.prompts) : this.prompts;
    const ports = this.config.countTokens !== void 0 ? { countTokens: this.config.countTokens } : {};
    this.kernel = createCore(ports);
    setDocCacheCap(128 * 1024 * 1024);
    this.store = new AcpStateStore();
    const compositionEntry = presetFilledSettingsEntry(config);
    const initialCurrent = resolveAcpSettings(liveSettingsFromRefs(compositionEntry));
    let current = initialCurrent;
    this.readSettingsSource = () => current;
    const engine = this;
    const applySettings = () => {
      const next = this.readSettingsSource();
      const prev = current;
      current = next;
      try {
        engine.onSettingsChanged(prev, next);
      } catch (error) {
        this.ctx.logger.warn(`billion-context-dsh: applying settings change failed: ${String(error)}`);
      }
    };
    this.resyncSettings = applySettings;
    this.settingsCommand = makeSettingsCommandSurface(() => this.settingsService, () => current);
    const detachSettings = () => {
      this.settingsService = void 0;
      this.readSettingsSource = () => initialCurrent;
    };
    if (this.config.settingsEnabled !== false) {
      ctx.inject(["settings"], (settingsCtx) => {
        const face = settingsCtx.settings;
        if (face === void 0 || typeof face !== "object") return void 0;
        const service = face;
        if (typeof service.installSection === "function") {
          const legacy = service;
          legacy.installSection(ctx, ACP_SETTINGS_NAMESPACE, AcpSettingsSchema, liveSettingsFromRefs(compositionEntry), {
            // The seam's source type follows the entry it registered, so `source`
            // is a partial view of the settings; re-resolve it into a
            // fully-defaulted snapshot so every reader sees the same shape the
            // composition path produced.
            setSource: (source) => {
              this.readSettingsSource = () => resolveAcpSettings(source());
            },
            onChange: applySettings
          });
          this.settingsService = legacy;
          return detachSettings;
        }
        if (typeof service.describe === "function" && typeof service.update === "function" && typeof service.replace === "function") {
          this.settingsService = {
            describe: service.describe.bind(service),
            update: service.update.bind(service),
            replace: service.replace.bind(service)
          };
          this.readSettingsSource = () => resolveAcpSettings(liveSettingsFromRefs(compositionEntry));
          try {
            const rows = service.describe.call(service);
            if (!rows.some((row) => String(row.ns) === ACP_SETTINGS_NAMESPACE)) {
              this.ctx.logger.warn(
                'billion-context-dsh: SettingsForms is present but no profile entry named "compaction-acp" is visible \u2014 the six knobs keep their composition values; /acp-prune config needs a composition row with that id (the bundle install provides it)'
              );
            }
          } catch {
          }
          return detachSettings;
        }
        this.ctx.logger.warn(
          "billion-context-dsh: host settings service speaks neither installSection (dsh-settings <= 0.1.6) nor SettingsForms describe/update/replace (>= 0.1.7) \u2014 the compaction-acp settings section is unavailable; the six knobs keep their composition values"
        );
        return void 0;
      });
    }
    const env = {
      kernel: this.kernel,
      store: this.store,
      // The settings-exposed knobs read LIVE from the settings source, so a
      // settings.yaml edit (or /acp-prune config set) hot-applies to every
      // subsequent call — consumers never see stale numbers. (ToolEnvironment
      // fields are readonly properties; getters satisfy them.)
      get modelContextLimit() {
        return engine.readSettingsSource().modelContextLimit ?? DEFAULT_CONTEXT_WINDOW;
      },
      get nudgeChangeFloorPct() {
        return engine.readSettingsSource().nudgeChangeFloorPct;
      },
      get nudgeMaxContextLimitPct() {
        return engine.readSettingsSource().nudgeMaxContextLimitPct;
      },
      get nudgeEmergencyThresholdPct() {
        return engine.readSettingsSource().nudgeEmergencyThresholdPct;
      },
      coreOverrides: this.config.coreOverrides,
      // The fold floor is a composition-row value, so a plain field is enough: it is
      // not hot-editable (see the `foldFloorPct` doc on AcpConfig), and `undefined`
      // falls through to DEFAULT_FOLD_FLOOR_PCT inside `foldPricingFor`.
      foldFloorPct: this.config.foldFloorPct,
      // Display-only: which named preset produced the thresholds above (if any),
      // so /acp-prune status can name it. The resolved pct values above are what the
      // kernel actually reads — this field never feeds kernelConfigFor.
      preset: this.config.preset,
      windowFor: (agent) => this.windowFor(agent),
      // Prompt set and calling convention read LIVE so a mode flip applies to
      // the next call without rebuilding env (the two are swapped together in
      // `applyToolCallStyle`, never independently — a PTC nudge with native
      // descriptions would send the model back to the failing shape).
      get prompts() {
        return engine.currentPrompts;
      },
      get toolCallStyle() {
        return engine.appliedStyle;
      },
      get textWarnings() {
        return engine.textOverrideLines;
      },
      compressCallIdsToHide: this.compressCallIdsToHide,
      settingsCommand: this.settingsCommand
    };
    this.env = env;
    if (this.config.autoTools) {
      const tools = ctx.get("tools");
      if (tools !== void 0) {
        this.registerToolSurface();
      } else {
        let done = false;
        ctx.on("internal/service", (name) => {
          if (name !== "tools" || done) return;
          done = true;
          this.registerToolSurface();
        });
      }
    }
    if (this.config.autoCommand) {
      const commands = ctx.get("commands");
      if (commands !== void 0) {
        commands.register(acpCommand(env));
      } else {
        let done = false;
        const registerCommand = () => {
          if (done) return;
          const registry2 = ctx.get("commands");
          if (registry2 === void 0) return;
          done = true;
          registry2.register(acpCommand(env));
        };
        ctx.on("internal/service", (name) => {
          if (name === "commands") registerCommand();
        });
      }
    }
    if (this.config.nativeCompactLanguage === "zh") {
      ctx.on("llm/stream", (options, next) => {
        try {
          applyNativeCompactionLanguage(options, NATIVE_COMPACTION_INSTRUCTION_ZH);
        } catch (error) {
          ctx.logger.warn(`billion-context-dsh: nativeCompactLanguage rewrite failed: ${String(error)}`);
        }
        return next();
      });
    }
    ctx.on("session/event", (session, event) => {
      if (event.type === "assistant/message") {
        const overflowAgent = this.overflowSessions.get(session);
        if (overflowAgent !== void 0) {
          this.overflowRetries.delete(overflowAgent);
          this.overflowSessions.delete(session);
        }
      }
      if (event.type !== "tool/result") return;
      const callId = toolCallIdOfResultEvent(event);
      if (typeof callId !== "string" || !this.compressCallIdsToHide.has(callId)) return;
      this.compressCallIdsToHide.delete(callId);
      this.noActionTurns.delete(session.id);
      this.noActionCountedTurn.delete(session.id);
      deferCompressPairHide(session, callId, event.seq, (error) => {
        ctx.logger.warn(`billion-context-dsh: hide compress call/result pair failed: ${String(error)}`);
      });
    });
    ctx.on("agent/pre-step", async (payload, next) => {
      try {
        this.disableBasicOnce();
        pruneStaleNudgeRows(payload.agent.session);
        stripOrphanedSurfaceToolMessages(payload.agent.session);
        const truncateChars = this.config.toolResultPruneChars ?? DEFAULT_TRUNCATE_CHARS;
        if (truncateChars > 0) {
          const sessionKey = payload.agent.session.id;
          let processed = this.truncatedToolResults.get(sessionKey);
          if (processed === void 0) {
            processed = /* @__PURE__ */ new Set();
            this.truncatedToolResults.set(sessionKey, processed);
          }
          const truncation = truncateToolResults(payload.agent.session, processed, truncateChars);
          if (truncation.pruned.length > 0) {
            ctx.logger.warn(
              `billion-context-dsh: truncated ${truncation.pruned.length} tool result(s) on session ${sessionKey} (${truncation.charsRemoved} chars removed)`
            );
          }
        }
        setCalibrationRoute(payload.agent.session, `${routeFor(payload.agent).provider}/${routeFor(payload.agent).model}`);
        const billed = lastRequestUsage(payload.agent.session);
        calibrateRequestPair(payload.agent.session, billed?.tokens ?? 0, billed?.seq ?? 0, surfaceTokens(payload.agent.session));
        const breakdown = lastRequestBreakdown(payload.agent.session);
        if (breakdown !== void 0) recordFoldOutcome(payload.agent.session, breakdown.seq, breakdown);
        engine.resyncSettings();
        const style = engine.resolveToolCallStyle(payload.agent.session);
        if (style !== engine.appliedStyle) engine.applyToolCallStyle(style);
        const healed = healRegistrations(
          env,
          engine.config.autoTools ? ctx.get("tools") : void 0,
          engine.config.autoCommand ? ctx.get("commands") : void 0,
          payload.agent
        );
        if (healed.tools.length > 0 || healed.command) {
          ctx.logger.warn(
            `billion-context-dsh: re-registered ${healed.tools.join(", ")}${healed.command ? " + /acp-prune" : ""} on session ${payload.agent.session.id} \u2014 the host registry was rebuilt since activation`
          );
        }
      } catch (error) {
        ctx.logger.warn(`billion-context-dsh: pre-step housekeeping failed (fail-open): ${String(error)}`);
      }
      if (!engine.readSettingsSource().autoNudge) return next();
      const decision = await next();
      if (decision.kind === "reject") return decision;
      try {
        if (openToolCallIds(payload.agent.session).size > 0) return decision;
        const window = await this.windowFor(payload.agent);
        const outcome = buildNudge(
          payload.agent,
          {
            ...env,
            modelContextLimit: window.limit,
            // ONE caliber for the figure and the verdict behind it: the provider's
            // raw window. `modelContextLimit` is the SUSTAINABLE input budget (raw
            // minus the output reservation, then capped at the host's trigger line)
            // and still bounds what physically fits a request; it is no longer the
            // denominator the nudge measures pressure against, because printing
            // "58% of the window" beside a verdict computed at 74% of a smaller
            // number is two calibers in one text (live 2026-12-07).
            modelContextRawLimit: window.rawLimit ?? window.limit,
            outputReservationTokens: window.outputReserved ?? 0,
            hostCompactionCeilingTokens: hostCeilingOf(window),
            hostPressure: hostPressureFacts(window) ?? void 0,
            // Consumed here, not inside buildNudge: the note rides the nudge this
            // step injects, and a step without a nudge must not silently spend it.
            ptcLeakNote: engine.takePtcLeakNote(payload.agent.session)
          },
          this.lastNudgeTurn,
          this.emergencyNudges,
          () => {
            ctx.logger.warn(
              `billion-context-dsh: emergency nudge suppressed \u2014 per-turn budget of ${EMERGENCY_NUDGE_MAX_PER_TURN} spent (session ${payload.agent.session.id}); pressure is still above the emergency threshold`
            );
          }
        );
        if (outcome === null) return decision;
        const sessionKey = payload.agent.session.id;
        if (outcome.emergency) {
          const k = this.config.emergencyFoldAfterTurns ?? 3;
          const turnNumber = findOpenTurn(sessionEventsOf(payload.agent.session)) ?? 0;
          if (this.noActionCountedTurn.get(sessionKey) !== turnNumber) {
            this.noActionCountedTurn.set(sessionKey, turnNumber);
            this.noActionTurns.set(sessionKey, (this.noActionTurns.get(sessionKey) ?? 0) + 1);
          }
          const count = this.noActionTurns.get(sessionKey) ?? 0;
          if (k > 0 && count >= k && !this.degradedSessions.has(sessionKey) && this.degradeAttemptTurn.get(sessionKey) !== turnNumber) {
            this.degradeAttemptTurn.set(sessionKey, turnNumber);
            try {
              const folded = await this.emergencyNoActionFold(payload.agent, count);
              if (folded !== null) {
                this.degradedSessions.set(sessionKey, true);
                this.noActionTurns.set(sessionKey, 0);
                this.noActionCountedTurn.delete(sessionKey);
                ctx.logger.warn(
                  `billion-context-dsh: EMERGENCY no-action degrade \u2014 the model was reminded ${count} turn(s) at or above the emergency threshold without calling compress; folded procedurally (seqs ${folded.start}-${folded.end}, ~${folded.shadowedTokenCount} tokens shadowed, FOLD PROVENANCE stamped, ledger row written). Semantic detail in the folded span is summarized by the marker; originals stay in the session log for recall. Overflow retry budget untouched.`
                );
                return decision;
              }
              ctx.logger.warn(
                `billion-context-dsh: no-action degrade armed but nothing eligible to fold on session ${sessionKey}; the hard nudge is delivered instead`
              );
            } catch (error) {
              ctx.logger.warn(`billion-context-dsh: no-action degrade fold failed (fail-open): ${String(error)}`);
            }
          }
        }
        return { kind: "enter", messages: [...decision.messages, outcome.message] };
      } catch (error) {
        ctx.logger.warn(`billion-context-dsh: nudge build failed (fail-open): ${String(error)}`);
        return decision;
      }
    });
    ctx.on("agent/status", ({ agent, status }) => {
      if (status !== "idle") return;
      this.overflowRetries.delete(agent);
      this.overflowSessions.delete(agent.session);
    });
    ctx.on("agent/request-finish", async ({ agent, reason, signal }, next) => {
      if (reason.kind !== "error" && reason.kind !== "aborted") return next();
      if (reason.failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next();
      this.overflowSessions.set(agent.session, agent);
      const retries = this.overflowRetries.get(agent) ?? 0;
      const max = this.config.maxOverflowRetries ?? 1;
      if (retries >= max) {
        this.ctx.logger.warn(
          `billion-context-dsh: context-overflow recovery budget spent (${max} retries) for session ${agent.session.id}; preserving the original request error`
        );
        return next();
      }
      const generation = agent.session.surface.replaceGeneration;
      let result;
      try {
        result = await this.compactForOverflow(agent, signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          this.ctx.logger.warn(
            `billion-context-dsh: context-overflow compaction failed after durable surface progress: ${message}; retrying from the replacement surface`
          );
          this.overflowRetries.set(agent, retries + 1);
          return { kind: "retry" };
        }
        this.ctx.logger.warn(
          `billion-context-dsh: context-overflow compaction failed: ${message}; ${signal.aborted ? "cancellation prevents retry" : "preserving the original request error"}`
        );
        return next();
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next();
      if (result !== null) {
        this.ctx.logger.info(
          `compaction (context overflow recovery): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.start}-${result.end}, ~${result.shadowedTokenCount} tokens)`
        );
      }
      this.overflowRetries.set(agent, retries + 1);
      return { kind: "retry" };
    });
    const systemPrompt = ctx.get("systemPrompt");
    if (systemPrompt !== void 0) {
      this.registerPromptSurface();
    } else {
      let done = false;
      ctx.on("internal/service", (name) => {
        if (name !== "systemPrompt" || done) return;
        done = true;
        this.registerPromptSurface();
      });
    }
  }
  /**
   * Register (and remember the disposer of) the four ACP tools for the CURRENT
   * prompt set. `tools.register()` returns the exact disposer, which
   * {@link applyToolCallStyle} uses to replace the surface on a mode flip.
   */
  registerToolSurface() {
    if (!this.config.autoTools) return;
    const registry2 = this.ctx.get("tools");
    if (registry2 === void 0) return;
    for (const tool of makeTools(this.env)) {
      const dispose = registry2.register(tool);
      if (typeof dispose === "function") this.toolDisposers.push(dispose);
    }
  }
  /** Register (and remember the disposer of) the ACP system-prompt section. */
  registerPromptSurface() {
    const registry2 = this.ctx.get("systemPrompt");
    if (registry2 === void 0) return;
    const dispose = registry2.section({
      name: "billion-context-dsh",
      order: ACP_SYSTEM_PROMPT_ORDER,
      text: renderSystemPrompt(this.currentPrompts)
    });
    if (typeof dispose === "function") this.systemPromptDisposer = dispose;
  }
  /**
   * Swap the model-visible calling convention (src/ptc.ts). Runs from
   * `agent/pre-step`, i.e. before the step builds its request, so the very next
   * request carries the new descriptions and section text.
   *
   * Dispose-then-register: `register()` on a name that is already registered
   * would stack a second layer contribution, so the old contributions go first.
   * A failed re-registration is not fatal — the registration self-heal
   * (`src/registration.ts`) restores whatever is missing on the next pre-step.
   */
  applyToolCallStyle(style) {
    if (style === this.appliedStyle) return;
    this.appliedStyle = style;
    this.currentPrompts = style === "ptc" ? toPtcPrompts(this.prompts) : this.prompts;
    for (const dispose of this.toolDisposers) {
      try {
        dispose();
      } catch {
      }
    }
    this.toolDisposers = [];
    if (this.systemPromptDisposer !== void 0) {
      try {
        this.systemPromptDisposer();
      } catch {
      }
      this.systemPromptDisposer = void 0;
    }
    this.registerToolSurface();
    this.registerPromptSurface();
  }
  /**
   * Resolve the calling convention for this step: a pinned config always wins,
   * otherwise the assembled system prompt of the session decides (`auto`).
   */
  resolveToolCallStyle(session) {
    const configured = this.config.toolCallStyle;
    if (configured === "native" || configured === "ptc") return configured;
    return detectPtcMode(
      surfaceEventsOf(session).filter((event) => event.type === "system/message").map(extractEventText)
    ) ? "ptc" : "native";
  }
  /** Per-session cap on direct-call corrections (a nag on every step would be
   *  noise; three covers a model that keeps trying the direct shape). */
  static PTC_LEAK_NOTE_MAX = 3;
  /**
   * True when the model just emitted a direct ACP call as TEXT — in PTC mode the
   * host rejects the name and the markup lands in the assistant text with no call
   * and no error result, so nothing tells the model it failed. The next nudge
   * carries the correction. Scans only the recent tail (a leak is a fresh event),
   * and reports once per distinct leaked seq.
   */
  takePtcLeakNote(session) {
    if (this.appliedStyle !== "ptc") return false;
    const events = surfaceEventsOf(session);
    let leakSeq = 0;
    for (const event of events.slice(-40)) {
      if (event.type !== "assistant/message") continue;
      if (!looksLikeLeakedAcpCall(extractEventText(event))) continue;
      const seq = event.seq;
      if (typeof seq === "number" && seq > leakSeq) leakSeq = seq;
    }
    if (leakSeq === 0) return false;
    const record = this.ptcLeakNotes.get(session.id) ?? { seq: 0, count: 0 };
    if (leakSeq <= record.seq || record.count >= _AcpCompactionEngine.PTC_LEAK_NOTE_MAX) return false;
    this.ptcLeakNotes.set(session.id, { seq: leakSeq, count: record.count + 1 });
    return true;
  }
  /**
   * Resolve the effective context window for an agent. An explicitly
   * configured `modelContextLimit` always wins (no probe). Otherwise the live
   * session projection (`contextPressure.contextWindow`) is preferred when it
   * discloses one — it tracks the session's CURRENT route, so a mid-session
   * model switch repairs itself without a restart or config (see
   * projectedContextWindow). Falls back to probing the model's real window
   * via `agent.ctx.llm.resolveModelInfo` (cached per provider/model route,
   * probe failures cached too) and finally to DEFAULT_CONTEXT_WINDOW when
   * auto-detection is disabled or unavailable. On the auto-detected paths the
   * adapter's per-request output cap is then SUBTRACTED from the window
   * (applyReservation): the RESULT is the sustainable input budget (window
   * minus output reservation) — it still governs whether a request physically
   * fits (emergency truncation, terminal floor) and bounds the change floor.
   * The nudge's PRESSURE figure and band thresholds measure against the RAW
   * window instead (`modelContextRawLimit`): the provider bills the raw
   * window, and a percentage printed against the raw window beside a verdict
   * computed at a fraction of a smaller number was two calibers in one text
   * (live 2026-12-07). The host's own compaction trigger line rides along as
   * `hostCeilingComputed` (applied or not) so the emergency band can keep a
   * margin in front of it. An explicit limit keeps the operator's exact
   * value (they own the denominator); a failed probe keeps the raw fallback.
   */
  async windowFor(agent) {
    const live = this.readSettingsSource();
    if (live.modelContextLimit !== void 0) {
      return { limit: live.modelContextLimit, source: "explicit" };
    }
    const { provider, model } = routeFor(agent);
    const key = `${provider}\0${model}`;
    if (live.autoModelContextLimit) {
      const projected = projectedContextWindow(agent);
      if (projected !== null) {
        const cap2 = await this.outputCapFor(agent, provider, model);
        return this.applyHostCeiling(
          this.applyReservation({ limit: projected, source: "projection", provider, model }, cap2),
          agent,
          provider,
          model,
          cap2
        );
      }
    }
    const cached = this.windowCache.get(key);
    if (cached !== void 0) return cached;
    let window;
    let cap = null;
    if (!live.autoModelContextLimit) {
      window = { limit: DEFAULT_CONTEXT_WINDOW, source: "default", provider, model };
    } else {
      const probe = await probeModelWindow(agent, provider, model);
      cap = probe.outputReservation;
      if (probe.contextWindow === null) {
        this.ctx.logger.warn(
          `billion-context-dsh: context-window auto-detection failed for ${provider}/${model} \u2014 using the ${DEFAULT_CONTEXT_WINDOW} fallback (change modelContextLimit or autoModelContextLimit via /acp-prune config \u2014 or restart \u2014 to re-probe)`
        );
        window = { limit: DEFAULT_CONTEXT_WINDOW, source: "default", provider, model, probeFailed: true };
        cap = null;
      } else {
        window = { limit: probe.contextWindow, source: "auto", provider, model };
      }
    }
    window = this.applyHostCeiling(this.applyReservation(window, cap), agent, provider, model, cap);
    this.windowCache.set(key, window);
    return window;
  }
  /**
   * Cap the resolved window at the HOST backend's own trigger line, so the
   * denominator ACP measures against is the one the host will act on:
   * `min(raw × thresholdRatio, raw − outputReserve − headroomTokens)` — the
   * arithmetic in compaction-basic's `resolveCompactSpec`, with the reservation
   * taken from THIS request's header first (a hand-raised output cap beats the
   * adapter default) and the policy read off the realm's live provider rather
   * than guessed.
   *
   * Applied only on the auto-detected paths, and only when it makes the limit
   * SMALLER: a host that triggers later than our output reservation implies no
   * extra urgency, and an explicit `modelContextLimit` never gets rewritten.
   * A ceiling below a tenth of the raw window is refused as arithmetic nonsense
   * (a mis-typed headroom would put every session permanently in emergency).
   */
  applyHostCeiling(window, agent, provider, model, cap) {
    if (window.source === "explicit" || this.config.hostPressureMode === "off") return window;
    const pressure = hostPressureFor(agent, provider, model, this.config.hostPressureMode, {
      headroomTokens: this.config.hostHeadroomTokens,
      thresholdRatio: this.config.hostThresholdRatio
    });
    const diag = hostPressureDiag(agent, this.config.hostPressureMode);
    if (pressure === null) return { ...window, hostPressureDiag: diag };
    const raw = window.rawLimit ?? window.limit;
    const reserved = liveRequestMaxTokens(agent) ?? cap ?? 0;
    const ceiling = hostPressureCeiling(raw, reserved, pressure);
    if (ceiling === null) return { ...window, hostPressureDiag: diag };
    if (ceiling >= window.limit) {
      return { ...window, hostCeilingComputed: ceiling, hostPressureDiag: diag };
    }
    if (ceiling < Math.max(1024, Math.floor(raw * 0.1))) {
      this.ctx.logger.warn(
        `billion-context-dsh: host pressure ceiling (${ceiling} of ${raw} raw, reserving ${reserved} output + ${pressure.headroomTokens} headroom, ratio ${pressure.thresholdRatio}, source ${pressure.source}) is below 10% of the window \u2014 ignoring it (check hostHeadroomTokens / hostThresholdRatio or set modelContextLimit)`
      );
      return window;
    }
    const byRatio = ceiling === Math.floor(raw * pressure.thresholdRatio);
    return {
      ...window,
      rawLimit: raw,
      outputReserved: window.outputReserved ?? reserved,
      hostCeilingComputed: ceiling,
      limit: ceiling,
      hostHeadroom: pressure.headroomTokens,
      hostThresholdRatio: pressure.thresholdRatio,
      hostPressureSource: pressure.source,
      hostCeilingByRatio: byRatio,
      hostPressureDiag: diag
    };
  }
  /**
   * Diff handler for runtime settings changes: drop the window cache when a
   * window-related key changed (probe FAILURES are cached too — clearing is
   * what lets the next pre-step re-probe after a fix), clear the per-turn
   * nudge dedup when nudges come back on, and warn on order anomalies
   * (accepted, never rejected — rejecting a write cannot fix an externally
   * edited settings.yaml, and an invalid stored section would fail the next
   * boot loud anyway).
   */
  onSettingsChanged(prev, next) {
    const effect = describeSettingsChange(prev, next);
    for (const warning of effect.warnings) {
      this.ctx.logger.warn(`billion-context-dsh: ${warning}`);
    }
    if (effect.clearWindowCache) this.windowCache.clear();
    if (effect.clearNudgeDedup) this.lastNudgeTurn.clear();
  }
  /**
   * The adapter's per-request output cap for a route, from one
   * probeModelWindow call (a local catalog lookup — no request is sent),
   * cached per route like the window itself.
   */
  async outputCapFor(agent, provider, model) {
    if (provider === "" || model === "") return null;
    const key = `${provider}\0${model}`;
    const known = this.outputReservationCache.get(key);
    if (known !== void 0) return known;
    const cap = (await probeModelWindow(agent, provider, model)).outputReservation;
    this.outputReservationCache.set(key, cap);
    return cap;
  }
  /**
   * Subtract the output reservation from a resolved window: `limit` becomes
   * the SUSTAINABLE input budget (`rawLimit - outputReserved`) — the budget
   * requests must physically fit into (emergency truncation, terminal floor,
   * the change floor's denominator). The nudge's pressure figure and band
   * thresholds read `rawLimit` instead (see kernelConfigFor's caliber fields).
   * No-op when the cap is unknown or not smaller than the window
   * (degenerate config) — the raw-window behavior is preserved.
   */
  applyReservation(window, cap) {
    if (cap === null || cap >= window.limit) return window;
    return { ...window, rawLimit: window.limit, outputReserved: cap, limit: window.limit - cap };
  }
  /**
   * Best-effort emergency compaction for one provider-confirmed context
   * overflow: pick the largest eligible (guarded, tool-pairing-balanced)
   * surface range and land the normal durable transaction with a fixed
   * engine-written marker summary. No LLM call — the provider just rejected
   * the request for being too large, so there is no model turn available to
   * write a summary; the originals stay in the append-only log, so
   * recall still indexes and restores them, and the
   * model can re-run the compress tool over the marker later to write a real
   * summary. Returns null when nothing eligible exists (nothing to reclaim).
   */
  async compactForOverflow(agent, signal) {
    signal.throwIfAborted();
    const session = agent.session;
    const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session));
    const tokenCount = resolveTokenCount(agent, surfaceMessages);
    const window = await this.windowFor(agent);
    const config = kernelConfigFor({
      ...this.env,
      modelContextLimit: window.limit,
      modelContextRawLimit: window.rawLimit ?? window.limit,
      outputReservationTokens: window.outputReserved ?? 0,
      hostCompactionCeilingTokens: hostCeilingOf(window)
    });
    const foldPricing = foldPricingFor({ ...this.env, modelContextLimit: window.limit });
    const minimumFold = Math.min(
      MIN_OVERFLOW_FOLD_TOKENS,
      Math.max(1, Math.floor(window.limit * OVERFLOW_FOLD_WINDOW_RATIO))
    );
    const foldPass = (pass) => {
      const messages = allLogMessages(session);
      const passTurn = this.kernel.processTurn({ messages, state: this.store.stateFor(session), config, tokenCount });
      const stateNow = passTurn.state;
      this.store.set(session, stateNow);
      const byRaw = stateNow.messageRefs.byRaw;
      let firstSeq;
      let lastSeq;
      for (const seq of session.surface.nodes) {
        if (byRaw[String(seq)] === void 0) continue;
        firstSeq ??= seq;
        lastSeq = seq;
      }
      if (firstSeq === void 0 || lastSeq === void 0) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const view = {
        ranges: [{ startRef: byRaw[String(firstSeq)], endRef: byRaw[String(lastSeq)] }],
        refs: { byRef: stateNow.messageRefs.byRef }
      };
      const ranges = buildCompressibleSeqRanges(session, view, {
        preserveRecent: 5,
        mediaPriceOf: meterMediaPriceResolver(agent, session),
        // Emergency semantics are "fold what is foldable": a stale instruction row
        // (superseded AGENTS.md injection / superseded catalog) cannot come back —
        // folding it while the newest copy stays visible reclaims real bytes and
        // never re-triggers an injection (rule 16, live-measured). Keeping it a
        // barrier here would make the emergency pool deny the only reclaim a long
        // session has left. The CURRENT copy stays a wall: it sits in
        // `protectedSurfaceSeqs` and outside `staleInstructionRowsOf` on every path.
        foldStaleInstructionRows: true,
        foldPricing
      });
      if (ranges.length === 0) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const aboveFloor = ranges.filter((range) => !range.belowFloor);
      const pool = aboveFloor.length > 0 ? aboveFloor : ranges;
      const best = pool.reduce((largest, range) => range.tokens > largest.tokens ? range : largest);
      if (best.tokens < minimumFold) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const priced = foldSpanPricing(session, best.start, best.end, foldPricing);
      const paired = pairedInflation(session);
      const inflation = paired ?? DEFAULT_OVERFLOW_INFLATION;
      const overhead = requestOverhead(session);
      const projected = priced.liveAfterTokens * inflation + overhead;
      const fitRisk = projected > window.limit;
      if (fitRisk) {
        this.ctx.logger.warn(
          `billion-context-dsh: overflow fold pass ${pass} proceeds with a FIT RISK \u2014 projected ${Math.round(projected)} > window ${window.limit} (liveAfter ${priced.liveAfterTokens}, overhead ${overhead}, inflation ${inflation.toFixed(2)}, ${paired === void 0 ? String(DEFAULT_OVERFLOW_INFLATION) + " fallback" : "paired sample"})`
        );
      }
      const provenanceParts = [];
      if (priced.belowFloor) {
        provenanceParts.push(`below-floor emergency fold: floor ~${foldPricing.floorTokens ?? 0}, folded ~${priced.spanTokens}, live-after ~${priced.liveAfterTokens}, window ${window.limit}, reason overflow-no-above-floor`);
      }
      if (fitRisk) {
        provenanceParts.push(`FIT RISK when folding: projected ~${Math.round(projected)} > window ${window.limit}, live-after ~${priced.liveAfterTokens}, overhead ${overhead}, inflation ${inflation.toFixed(2)}, ${paired === void 0 ? String(DEFAULT_OVERFLOW_INFLATION) + " fallback" : "paired sample"}`);
      }
      const provenance = provenanceParts.length > 0 ? provenanceParts.join("; ") : void 0;
      const startRef = byRaw[String(best.start)];
      const endRef = byRaw[String(best.end)];
      if (startRef === void 0 || endRef === void 0) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const spanSeqs = shadowedSeqsOf(session, best.start, best.end);
      const overflowEnvelope = spanEnvelope(spanSeqs);
      const summary = overflowMarkerSummary(best.count, provenance, overflowEnvelope === void 0 ? void 0 : { startSeq: overflowEnvelope.lo, endSeq: overflowEnvelope.hi }, "overflow");
      const applied = this.kernel.applyCompression({
        ranges: [{ startRef, endRef, summary, topic: "context-overflow recovery" }],
        messages,
        state: stateNow,
        config
      });
      if (applied.result.blocksCreated === 0) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const previousIds = new Set(stateNow.blocks.map((block) => block.blockId));
      const created = applied.state.blocks.find((block) => !previousIds.has(block.blockId));
      if (created === void 0) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const shadowed = spanSeqs;
      if (shadowed.length === 0) return { record: null, fitRisk: false, liveAfterTokens: 0, remainingReclaimTokens: 0, inflation: DEFAULT_OVERFLOW_INFLATION, overhead: 0 };
      const shadowedTokenCount = shadowedTokensViaMeter(session, shadowed, agent.ctx);
      const { provider, model } = routeFor(agent);
      const transaction = runCompactionTransaction(session, {
        start: best.start,
        end: best.end,
        shadowedSeqs: shadowed,
        summary: [{ type: "text", text: summary }],
        shadowedTokenCount,
        provider,
        model,
        topic: "context-overflow recovery",
        kernelBlockId: created.blockId,
        directMessageIds: created.directMessageIds,
        effectiveMessageIds: created.effectiveMessageIds
      });
      this.store.set(session, applied.state);
      const remainingReclaim = ranges.filter((range) => range !== best && range.tokens >= minimumFold).reduce((sum, range) => sum + range.tokens, 0);
      return {
        record: {
          start: best.start,
          end: best.end,
          shadowedSeqs: shadowed,
          shadowedTokenCount,
          transactionSeqs: transaction.seqs,
          summaryText: summary
        },
        fitRisk,
        liveAfterTokens: priced.liveAfterTokens,
        remainingReclaimTokens: remainingReclaim,
        inflation,
        overhead
      };
    };
    const overheadBlocksFit = requestOverhead(session) >= window.limit;
    let recovered = null;
    for (let pass = 0; pass < OVERFLOW_FOLD_PASSES; pass += 1) {
      const outcome = foldPass(pass);
      if (outcome.record === null) break;
      recovered ??= outcome.record;
      if (!outcome.fitRisk) break;
      if (overheadBlocksFit) break;
      if ((outcome.liveAfterTokens - outcome.remainingReclaimTokens) * outcome.inflation + outcome.overhead > window.limit) break;
    }
    if (recovered !== null) setCalibrationAnchor(session, surfaceTokens(session));
    return recovered;
  }
  /**
   * 方案 D layer 2 — the no-action degrade fold. The session has been riding at
   * or above the emergency nudge threshold for `emergencyFoldAfterTurns`
   * consecutive turns with no successful `compress` call; the model has been
   * reminded (the hard rider made the nudge an action instruction) and did not
   * act, so the engine executes ONE marker fold itself — the same durable
   * transaction the overflow path runs (largest guarded eligible span,
   * engine-written marker summary, runCompactionTransaction ledger, no LLM
   * call), but NOT through `agent/request-finish`: no retry is consumed and the
   * overflow budget is untouched. Runs at most once per session
   * (`degradedSessions`) so a still-ignored fold cannot loop into barrier spam.
   * The marker carries a FOLD PROVENANCE tag naming the no-action reason and
   * the reminder count, so a later reader knows the loss of semantic detail was
   * procedural, not model-written. The calibration anchor is re-pointed at the
   * folded surface exactly like `compactForOverflow` does.
   * Returns null when nothing eligible exists (nothing to reclaim).
   */
  async emergencyNoActionFold(agent, reminderCount) {
    const provenance = `no-action degrade: the model was reminded ${reminderCount} turn(s) at or above the emergency threshold without calling compress; this fold was written procedurally by the engine`;
    return this.foldLargestEligibleSpan(agent, "no-action emergency degrade", provenance, "degrade");
  }
  /**
   * The ONE engine-written marker fold both procedural paths share: elect the
   * largest guarded eligible span on the surface, fold it through the same
   * durable transaction `compactForOverflow` runs (engine-written marker
   * summary, runCompactionTransaction ledger, no LLM call), and re-point the
   * calibration anchor at the folded surface. The caller owns WHEN — overflow
   * recovery, the no-action degrade, and `/compact` each pass their own topic
   * and provenance — while this method owns HOW, so the three paths cannot
   * drift into three different guard sets.
   * Returns null when nothing eligible exists (nothing to reclaim).
   */
  async foldLargestEligibleSpan(agent, topic, provenance, reason = "manual", sourceCommandId, signal) {
    const session = agent.session;
    const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session));
    const tokenCount = resolveTokenCount(agent, surfaceMessages);
    const window = await this.windowFor(agent);
    signal?.throwIfAborted();
    const config = kernelConfigFor({
      ...this.env,
      modelContextLimit: window.limit,
      modelContextRawLimit: window.rawLimit ?? window.limit,
      outputReservationTokens: window.outputReserved ?? 0,
      hostCompactionCeilingTokens: hostCeilingOf(window)
    });
    const messages = allLogMessages(session);
    const turn = this.kernel.processTurn({ messages, state: this.store.stateFor(session), config, tokenCount });
    const stateNow = turn.state;
    this.store.set(session, stateNow);
    const byRaw = stateNow.messageRefs.byRaw;
    let firstSeq;
    let lastSeq;
    for (const seq of session.surface.nodes) {
      if (byRaw[String(seq)] === void 0) continue;
      firstSeq ??= seq;
      lastSeq = seq;
    }
    if (firstSeq === void 0 || lastSeq === void 0) return null;
    const view = {
      ranges: [{ startRef: byRaw[String(firstSeq)], endRef: byRaw[String(lastSeq)] }],
      refs: { byRef: stateNow.messageRefs.byRef }
    };
    const seqBeforeRanges = session.snapshotEvents().length;
    const ranges = buildCompressibleSeqRanges(session, view, {
      preserveRecent: 5,
      mediaPriceOf: meterMediaPriceResolver(agent, session),
      foldStaleInstructionRows: true,
      // Same denominator as the request shape just above: `window.limit`, not the
      // configured fallback (see the overflow path's note).
      foldPricing: foldPricingFor({ ...this.env, modelContextLimit: window.limit })
    });
    const fail = (message) => {
      if (reason !== "manual") return null;
      throw new ManualCompactionError("summary", message);
    };
    if (ranges.length === 0) {
      if (reason === "manual" && session.snapshotEvents().length !== seqBeforeRanges) {
        throw new ManualCompactionError(
          "changed",
          "no foldable range remains, and the surface changed while it was being looked at (an orphaned tool pair was pruned), so /compact cannot report a clean no-op"
        );
      }
      return null;
    }
    const aboveFloor = ranges.filter((range) => !range.belowFloor);
    const pool = aboveFloor.length > 0 ? aboveFloor : ranges;
    const best = pool.reduce((largest, range) => range.tokens > largest.tokens ? range : largest);
    const startRef = byRaw[String(best.start)];
    const endRef = byRaw[String(best.end)];
    if (startRef === void 0 || endRef === void 0) {
      return fail("the elected span " + best.start + ".." + best.end + " has no kernel ref, so the surface and the kernel disagree about what is foldable");
    }
    const spanSeqs = shadowedSeqsOf(session, best.start, best.end);
    const overflowEnvelope = spanEnvelope(spanSeqs);
    const summary = overflowMarkerSummary(best.count, provenance, overflowEnvelope === void 0 ? void 0 : { startSeq: overflowEnvelope.lo, endSeq: overflowEnvelope.hi }, reason);
    const applied = this.kernel.applyCompression({
      ranges: [{ startRef, endRef, summary, topic }],
      messages,
      state: stateNow,
      config
    });
    if (applied.result.blocksCreated === 0) {
      return fail("the compression kernel refused span " + best.start + ".." + best.end + " without saying why");
    }
    const previousIds = new Set(stateNow.blocks.map((block) => block.blockId));
    const created = applied.state.blocks.find((block) => !previousIds.has(block.blockId));
    if (created === void 0) {
      return fail("the kernel reported a new block for span " + best.start + ".." + best.end + " but the state carries none");
    }
    const shadowed = spanSeqs;
    if (shadowed.length === 0) {
      return fail("span " + best.start + ".." + best.end + " resolved to an empty surface slice");
    }
    const shadowedTokenCount = shadowedTokensViaMeter(session, shadowed, agent.ctx);
    const { provider, model } = routeFor(agent);
    const transaction = runCompactionTransaction(session, {
      start: best.start,
      end: best.end,
      shadowedSeqs: shadowed,
      summary: [{ type: "text", text: summary }],
      shadowedTokenCount,
      provider,
      model,
      topic,
      ...sourceCommandId === void 0 ? {} : { sourceCommandId },
      kernelBlockId: created.blockId,
      directMessageIds: created.directMessageIds,
      effectiveMessageIds: created.effectiveMessageIds
    });
    this.store.set(session, applied.state);
    setCalibrationAnchor(session, surfaceTokens(session));
    return {
      start: best.start,
      end: best.end,
      shadowedSeqs: shadowed,
      shadowedTokenCount,
      transactionSeqs: transaction.seqs,
      compactionId: transaction.compactionId,
      summaryText: summary
    };
  }
  /** ACP is model-driven: automatic pressure policy never summarizes by itself. */
  async compactIfNeeded(_agent, _trigger, signal) {
    signal.throwIfAborted();
    return null;
  }
  /**
   * Explicit idle-session compaction (`/compact`): an EXPLICIT user instruction
   * is not the automatic policy this engine declines — automatic summarization
   * stays off (`compactIfNeeded` returns null), but the command layer reports
   * `null` as "No compactable history yet.", which on a session full of
   * foldable history is a LIE the user sees. So the explicit path runs the ONE
   * procedural fold this engine already owns (foldLargestEligibleSpan, the same
   * guarded geometry the overflow recovery and the no-action degrade use, no
   * LLM call), labeled with its own provenance; `null` means exactly what the
   * command copy says — nothing eligible. `runMaintenance` serializes the fold
   * against active turns, per the seam contract on `ManualCompactAgentContext`.
   */
  async compactNow(agent, signal, sourceCommandId) {
    signal.throwIfAborted();
    let running;
    let maintenanceAborted = false;
    try {
      running = agent.runMaintenance(async (maintenanceSignal) => {
        maintenanceSignal.addEventListener("abort", () => {
          maintenanceAborted = true;
        }, { once: true });
        maintenanceSignal.throwIfAborted();
        const operationSignal = AbortSignal.any([maintenanceSignal, signal]);
        operationSignal.throwIfAborted();
        const folded = await this.foldLargestEligibleSpan(
          agent,
          "manual /compact fold",
          "manual fold: the user ran /compact on a session mounted with billion-context-dsh, so the engine folded the largest guarded span itself \u2014 the model was not asked to write a summary",
          "manual",
          sourceCommandId,
          operationSignal
        );
        if (folded === null) return null;
        const [startSeq, summarySeq, , endSeq] = folded.transactionSeqs ?? [];
        if (folded.transactionSeqs === void 0 || folded.summaryText === void 0 || startSeq === void 0 || summarySeq === void 0 || endSeq === void 0 || folded.compactionId === void 0) {
          throw new ManualCompactionError(
            "commit",
            "the fold committed a block but its transaction result is incomplete, so /compact cannot report it"
          );
        }
        return {
          compactionId: CompactionId2(folded.compactionId),
          ...sourceCommandId === void 0 ? {} : { sourceCommandId },
          startSeq: SessionSeq(startSeq),
          summarySeq: SessionSeq(summarySeq),
          endSeq: SessionSeq(endSeq),
          summary: [{ type: "text", text: folded.summaryText }],
          shadowedRange: { start: SessionSeq(folded.start), end: SessionSeq(folded.end) },
          shadowedSeqs: folded.shadowedSeqs.map(SessionSeq),
          shadowedTokenCount: folded.shadowedTokenCount
        };
      });
    } catch (error) {
      if (error instanceof ManualCompactionError) throw error;
      throw new ManualCompactionError("busy", "another compaction or an active turn holds this session: " + String(error), { cause: error });
    }
    return running.catch((error) => {
      if (error instanceof ManualCompactionError) throw error;
      if (signal.aborted || maintenanceAborted) throw error;
      throw new ManualCompactionError("commit", "the fold was refused before anything was written: " + String(error), { cause: error });
    });
  }
  /**
   * The model-driven path lands through the `compress` tool, which runs the
   * full durable transaction directly. This seam method rejects with guidance:
   * automatic summarization is exactly what ACP replaces.
   */
  async compactRegion(_start, _end, _agent, signal) {
    signal?.throwIfAborted();
    throw new ManualCompactionError(
      "summary",
      "billion-context-dsh is model-driven: use the compress tool instead of automatic summarization"
    );
  }
};
var index_default = AcpCompactionEngine;
export {
  ACP_SETTINGS_NAMESPACE,
  ACP_SYSTEM_PROMPT,
  ACP_SYSTEM_PROMPT_ORDER,
  AcpCompactionEngine,
  AcpPluginConfigSchema,
  AcpSettingsSchema,
  AcpStateStore,
  AlreadyCompressedRangeError,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_PROMPTS,
  DEFAULT_RESOLVED,
  EMERGENCY_NUDGE_MAX_PER_TURN,
  PRESETS,
  PRESET_NAMES,
  SETTINGS_KEYS,
  SETTING_DEFAULTS,
  VOLATILE_WRITE,
  ableTextIds,
  acpCommand,
  applyTextOverrides,
  assertNoActiveCompaction,
  blockRefForSummarySeq,
  blockRegistry,
  buildNudge,
  compactionIdsOfKernelBlocks,
  index_default as default,
  describeSettingsChange,
  detectContextWindow,
  eventsToCoreMessages,
  expandShadowedSeqs,
  extractEventText,
  filterSettingsEntry,
  findOpenTurn,
  hideCompressToolPair,
  isPresetName,
  isVolatileRef,
  kernelConfigFor,
  liveSettingsFromRefs,
  makeSettingsCommandSurface,
  makeTools,
  parseSettingValue,
  projectEvent,
  projectedContextWindow,
  rebuildBlockLedger,
  renderSystemPrompt,
  renderTemplate,
  resolveAcpConfig,
  resolveAcpSettings,
  resolvePreset,
  resolvePrompts,
  resolveSurfaceRange,
  resolveTokenCount,
  runCompactionTransaction,
  shadowedSeqsOf,
  stripOrphanedSurfaceToolMessages,
  summarySeqOfKernelBlock,
  surfaceEventsOf,
  textById,
  textOverrideWarningLines,
  unwrapVolatile,
  windowSourceLabel
};
//# sourceMappingURL=index.js.map