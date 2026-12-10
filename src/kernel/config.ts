import type { Config } from "./types.ts";

export function defaultConfig(
  modelContextLimit: number,
  overrides: Partial<Config> = {},
): Config {
  const base: Config = {
    tiers: { enabled: true, tier2Trigger: 1000, tier3Trigger: 2000 },
    nudge: {
      maxContextLimitPct: 0.75,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      changeFloorPct: 0.1,
      minFoldableTokens: 49_152,
      emergencyThresholdPct: 0.95,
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
      maxSummaryLength: 20000,
      minSummaryLength: 50,
    },
    protectedTools: [],
    protectedLatestTools: [],
    preserveRecentMessages: 5,
    preserveRecentTokens: 5000,
    modelContextLimit,
  };
  return {
    ...base,
    ...overrides,
    tiers: { ...base.tiers, ...overrides.tiers },
    nudge: { ...base.nudge, ...overrides.nudge },
    truncate: { ...base.truncate, ...overrides.truncate },
    compress: { ...base.compress, ...overrides.compress },
  };
}

export function validateConfig(config: Config): string[] {
  const errors: string[] = [];
  if (
    !Number.isFinite(config.modelContextLimit) ||
    config.modelContextLimit <= 0
  ) {
    errors.push("modelContextLimit must be a positive number");
  }
  if (config.nudge.maxContextLimitPct > config.nudge.emergencyThresholdPct) {
    errors.push(
      "nudge.maxContextLimitPct must not exceed nudge.emergencyThresholdPct",
    );
  }
  if (
    !Number.isFinite(config.nudge.minFoldableTokens) ||
    config.nudge.minFoldableTokens < 0 ||
    !Number.isFinite(config.nudge.changeFloorPct) ||
    config.nudge.changeFloorPct <= 0 ||
    config.nudge.changeFloorPct > 1
  ) {
    errors.push("nudge.changeFloorPct must be a fraction in (0, 1]");
  }
  if (config.promotionThreshold < 1) {
    errors.push("promotionThreshold must be >= 1");
  }
  if (config.truncate.threshold <= 0 || config.truncate.threshold > 1) {
    errors.push("truncate.threshold must be in (0, 1]");
  }
  if (
    config.truncate.terminalEscapeAfter !== undefined &&
    (!Number.isInteger(config.truncate.terminalEscapeAfter) ||
      config.truncate.terminalEscapeAfter < 0)
  ) {
    errors.push("truncate.terminalEscapeAfter must be an integer >= 0");
  }
  for (const tier of [config.tiers.tier2Trigger, config.tiers.tier3Trigger]) {
    if (tier < 1) errors.push("tier triggers must be >= 1");
  }
  if (config.tiers.tier3Trigger <= config.tiers.tier2Trigger) {
    errors.push("tiers.tier3Trigger must be greater than tiers.tier2Trigger");
  }
  if (
    config.neverPreserveRecentTools !== undefined &&
    (!Array.isArray(config.neverPreserveRecentTools) ||
      config.neverPreserveRecentTools.some((t) => typeof t !== "string"))
  ) {
    errors.push("neverPreserveRecentTools must be a string array");
  }
  if (
    config.preserveRecentTools !== undefined &&
    (!Array.isArray(config.preserveRecentTools) ||
      config.preserveRecentTools.some((t) => typeof t !== "string"))
  ) {
    errors.push("preserveRecentTools must be a string array");
  }
  return errors;
}
