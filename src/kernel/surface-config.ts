/**
 * Surface text configuration layer.
 *
 * The kernel classifies prompt content as load-bearing (the four {@link Prompts}
 * rules, risk-gated via resolvePrompts) or surface (section chrome, tool
 * descriptions — presentation only, safe to customize freely). This module is
 * the shared mechanism for the surface class, used by the kernel's own prompt
 * builders and by adapters (billion-context-pi, the billion-context proxy) so
 * every host exposes the same config semantics:
 *
 *   string  → replace the default text
 *   null    → remove the section
 *   omitted → keep the default
 *
 * Malformed values (wrong type) are ignored — a bad override never clobbers a
 * good default.
 */

/** Tri-state override for one named section of a system prompt. */
export type SectionOverride = string | null;

/**
 * Section keys of the kernel's compress system-prompt builders. Each builder
 * honors a subset ({@link buildCompressSystemPrompt}: acpTags/tools/
 * summariesInContext; text variant: acpTags/textProtocol/textTools; hybrid:
 * acpTags/textProtocol/functionTools). A section's text is the full section —
 * header line included.
 */
export type CompressPromptSections = {
  acpTags?: SectionOverride;
  tools?: SectionOverride;
  summariesInContext?: SectionOverride;
  textProtocol?: SectionOverride;
  textTools?: SectionOverride;
  functionTools?: SectionOverride;
};

/** Per-tool surface overrides. Keyed by tool name (see ACP_TOOL_NAMES). */
export interface ToolPromptOverrides {
  /** Replace the tool's description. */
  description?: string;
  /**
   * Replace parameter descriptions by property name, at any nesting depth
   * (top-level `properties` and array `items` properties).
   */
  paramDescriptions?: Record<string, string>;
}

/** Map of tool name → surface overrides. */
export type ToolPrompts = Record<string, ToolPromptOverrides>;

/**
 * Apply tri-state section overrides to an ordered list of sections. Each
 * section is a `[key, text]` pair. `string` replaces, `null` removes,
 * omitted/undefined keeps the default; unknown override keys are ignored.
 * Returns the surviving texts in original order.
 */
export function applySectionOverrides(
  sections: ReadonlyArray<readonly [string, string]>,
  overrides?: Record<string, SectionOverride>,
): string[] {
  const out: string[] = [];
  for (const [key, text] of sections) {
    const o = overrides?.[key];
    if (o === null) continue;
    out.push(typeof o === "string" ? o : text);
  }
  return out;
}

function cloneNode(node: unknown, overrides: Record<string, string>): unknown {
  if (Array.isArray(node))
    return node.map((item) => cloneNode(item, overrides));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(
      node as Record<string, unknown>,
    )) {
      const cloned = cloneNode(value, overrides);
      if (
        Object.hasOwn(overrides, name) &&
        cloned &&
        typeof cloned === "object" &&
        !Array.isArray(cloned)
      ) {
        (cloned as Record<string, unknown>).description = overrides[name];
      }
      out[name] = cloned;
    }
    return out;
  }
  return node;
}
