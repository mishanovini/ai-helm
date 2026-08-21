/**
 * Model Alias System
 *
 * Maps version-free aliases (e.g., "gemini-pro") to actual provider API model IDs
 * (e.g., "gemini-3.1-pro-preview"). The resolved model IDs are updated automatically
 * by the model discovery service, which polls provider APIs every 24 hours.
 *
 * Why aliases?
 * - Providers release new model versions frequently
 * - Code shouldn't need updates when "gemini-3.1-pro" becomes "gemini-4.0-pro"
 * - The alias registry is the single source of truth for model metadata
 *
 * Last updated: 2026-08-21 — model IDs verified against LIVE provider model
 * lists via the production deployment's discovery service (GET /api/models/live;
 * zero errors), and pricing verified the same day against the providers' public
 * pricing pages (ai.google.dev/gemini-api/docs/pricing,
 * developers.openai.com/api/docs/pricing, platform.claude.com pricing docs).
 *
 * IMPORTANT: these defaultModelId values are only a floor. They are superseded at
 * runtime by the discovery service — but ONLY if the server has provider keys of
 * its own (see the scheduler block in server/routes.ts). A deployment where every
 * user brings their own browser-stored key runs on these literals forever, so they
 * must be kept real. `npm run check:providers` verifies each one against the live
 * provider model list.
 */

import type { Provider } from "./types";

export type CostTier = "ultra-low" | "low" | "medium" | "high" | "premium";
export type SpeedTier = "ultra-fast" | "fast" | "medium" | "slow";

export interface ModelPricing {
  input: number;  // per 1M input tokens
  output: number; // per 1M output tokens
}

export interface ModelFamily {
  /** Version-free alias used throughout the codebase, e.g., "gemini-pro" */
  alias: string;
  /** AI provider */
  provider: Provider;
  /** Human-readable name without version, e.g., "Gemini Pro" */
  displayName: string;
  /** Relative cost tier */
  costTier: CostTier;
  /** Relative speed tier */
  speedTier: SpeedTier;
  /** Task strengths for routing decisions */
  strengths: string[];
  /** Regex to match provider model IDs to this family */
  idPattern: RegExp;
  /** Fallback model ID used before auto-discovery runs */
  defaultModelId: string;
  /** Manually maintained pricing (not available from provider APIs) */
  pricing: ModelPricing;
  /** Context window in tokens */
  contextWindow: number;
  /**
   * Whether this model supports native web search grounding.
   * - Gemini: googleSearch grounding tool
   * - OpenAI: web_search tool
   * - Anthropic: server-side web_search tool (Sonnet 4.6+ / Opus 4.6+ only;
   *   Haiku 4.5 is left false — it predates the tool variant used here)
   *
   * NOTE: this flag only DECLARES provider capability. The generation path must
   * also actually send the tool — see response-generator.ts. Setting it true
   * without sending the tool yields ungrounded answers to search queries.
   */
  webSearchCapable: boolean;
}

// ---------------------------------------------------------------------------
// Alias Registry — one entry per model family
// ---------------------------------------------------------------------------

const MODEL_FAMILIES: ModelFamily[] = [
  // Gemini — googleSearch grounding supported
  {
    alias: "gemini-flash-lite",
    provider: "gemini",
    displayName: "Gemini Flash-Lite",
    costTier: "ultra-low",
    speedTier: "ultra-fast",
    contextWindow: 1_000_000,
    strengths: ["speed", "cost", "high-volume", "simple-tasks"],
    idPattern: /^gemini-[\d.]+-flash-lite/,
    defaultModelId: "gemini-3.5-flash-lite",
    pricing: { input: 0.30, output: 2.50 },
    webSearchCapable: true,
  },
  {
    alias: "gemini-flash",
    provider: "gemini",
    displayName: "Gemini Flash",
    costTier: "low",
    speedTier: "fast",
    contextWindow: 1_000_000,
    strengths: ["balanced", "multimodal", "production", "agents"],
    idPattern: /^gemini-[\d.]+-flash(?:-preview)?$/,
    defaultModelId: "gemini-3.7-flash",
    // Promotional through 2026-12-31; rises to 1.50/7.50 on 2027-01-01.
    pricing: { input: 0.75, output: 3.75 },
    webSearchCapable: true,
  },
  {
    alias: "gemini-pro",
    provider: "gemini",
    displayName: "Gemini Pro",
    costTier: "medium",
    speedTier: "medium",
    contextWindow: 1_000_000,
    strengths: ["math", "science", "long-context", "coding", "web-dev", "reasoning"],
    idPattern: /^gemini-[\d.]+-pro/,
    defaultModelId: "gemini-3.1-pro-preview",
    pricing: { input: 2.00, output: 12.00 },
    webSearchCapable: true,
  },

  // OpenAI — web_search_preview tool supported
  {
    alias: "gpt-nano",
    provider: "openai",
    displayName: "GPT Nano",
    costTier: "ultra-low",
    speedTier: "ultra-fast",
    contextWindow: 400_000,
    strengths: ["speed", "mobile", "edge", "high-volume"],
    idPattern: /^gpt-[\d.]+-nano/,
    defaultModelId: "gpt-5.4-nano",
    pricing: { input: 0.20, output: 1.25 },
    webSearchCapable: true,
  },
  {
    alias: "gpt-mini",
    provider: "openai",
    displayName: "GPT Mini",
    costTier: "low",
    speedTier: "fast",
    contextWindow: 400_000,
    strengths: ["balanced", "cost-efficient", "general-purpose"],
    idPattern: /^gpt-[\d.]+-mini/,
    defaultModelId: "gpt-5.4-mini",
    pricing: { input: 0.75, output: 4.50 },
    webSearchCapable: true,
  },
  {
    alias: "gpt",
    provider: "openai",
    displayName: "GPT",
    // gpt-5.5 at 5.00/30.00 prices above Claude Opus 5 — this is a premium
    // flagship, not a mid-tier model.
    costTier: "high",
    speedTier: "medium",
    contextWindow: 400_000,
    strengths: ["conversation", "multimodal", "reasoning", "agentic", "general"],
    idPattern: /^gpt-[\d.]+$/,
    defaultModelId: "gpt-5.5",
    pricing: { input: 5.00, output: 30.00 },
    webSearchCapable: true,
  },

  // Anthropic — server-side web_search tool. These were all marked false, which
  //             excluded Claude from every web-search query in the router.
  {
    alias: "claude-haiku",
    provider: "anthropic",
    displayName: "Claude Haiku",
    costTier: "low",
    speedTier: "ultra-fast",
    contextWindow: 200_000,
    strengths: ["speed", "coding", "extended-thinking", "ui-scaffolding"],
    idPattern: /^claude-haiku/,
    defaultModelId: "claude-haiku-4-5-20251001",
    pricing: { input: 1.00, output: 5.00 },
    webSearchCapable: false,
  },
  {
    alias: "claude-sonnet",
    provider: "anthropic",
    displayName: "Claude Sonnet",
    costTier: "medium",
    speedTier: "fast",
    contextWindow: 1_000_000,
    strengths: ["best-coding", "complex-agents", "system-design", "production", "agentic-search"],
    idPattern: /^claude-sonnet/,
    defaultModelId: "claude-sonnet-5",
    // Sonnet 5 launch pricing was made permanent (the 3.00/15.00 increase
    // scheduled for 2026-09-01 was cancelled).
    pricing: { input: 2.00, output: 10.00 },
    webSearchCapable: true,
  },
  {
    alias: "claude-opus",
    provider: "anthropic",
    displayName: "Claude Opus",
    costTier: "high",
    speedTier: "medium",
    contextWindow: 1_000_000,
    strengths: ["creative", "edge-cases", "code-review", "deep-reasoning", "agentic", "long-horizon"],
    idPattern: /^claude-opus/,
    defaultModelId: "claude-opus-5",
    pricing: { input: 5.00, output: 25.00 },
    webSearchCapable: true,
  },
];

// ---------------------------------------------------------------------------
// Resolved model map — updated by the discovery service
// ---------------------------------------------------------------------------

/** Alias → resolved API model ID. Initialized with defaults. */
const resolvedModels = new Map<string, string>();

// Seed with defaults
for (const family of MODEL_FAMILIES) {
  resolvedModels.set(family.alias, family.defaultModelId);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Returns all model family definitions. */
export function getModelFamilies(): ModelFamily[] {
  return MODEL_FAMILIES;
}

/** Returns the model family for a given alias, or undefined. */
export function getModelFamily(alias: string): ModelFamily | undefined {
  return MODEL_FAMILIES.find((f) => f.alias === alias);
}

/** Reverse lookup: find the family that a raw model ID belongs to. */
export function getFamilyByModelId(modelId: string): ModelFamily | undefined {
  return MODEL_FAMILIES.find((f) => f.idPattern.test(modelId));
}

/**
 * Resolve an alias to its current API model ID.
 * Falls back to the default if discovery hasn't run or didn't find a match.
 */
export function resolveAlias(alias: string): string {
  const resolved = resolvedModels.get(alias);
  if (resolved) return resolved;

  // Maybe the caller passed a raw model ID — return as-is for backwards compat
  const family = getFamilyByModelId(alias);
  if (family) return alias;

  // Unknown alias — return the input unchanged
  return alias;
}

/** Returns the full alias → model ID map. */
export function resolveAllAliases(): Record<string, string> {
  const result: Record<string, string> = {};
  resolvedModels.forEach((modelId, alias) => {
    result[alias] = modelId;
  });
  return result;
}

/**
 * Update the resolved model ID for an alias.
 * Called by the model discovery service when new versions are detected.
 */
export function updateResolvedModel(alias: string, modelId: string): void {
  const family = getModelFamily(alias);
  if (family) {
    resolvedModels.set(alias, modelId);
  }
}

/**
 * Returns the set of resolved model IDs that support native web search.
 * Used by model-selection.ts to filter the candidate list when web search is required.
 */
export function getWebSearchCapableModelIds(): Set<string> {
  const ids = new Set<string>();
  for (const family of MODEL_FAMILIES) {
    if (family.webSearchCapable) {
      ids.add(resolvedModels.get(family.alias) ?? family.defaultModelId);
    }
  }
  return ids;
}

/** Reset all aliases to their defaults (for testing). */
export function resetToDefaults(): void {
  for (const family of MODEL_FAMILIES) {
    resolvedModels.set(family.alias, family.defaultModelId);
  }
}
