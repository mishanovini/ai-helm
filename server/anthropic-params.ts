/**
 * Anthropic request-parameter compatibility
 *
 * Claude models from the 4.7 generation onward (Opus 4.7/4.8/5, Sonnet 5,
 * Fable 5) removed explicit sampling parameters: sending `temperature`,
 * `top_p`, or `top_k` returns HTTP 400
 * ("`temperature` is deprecated for this model.").
 * Observed live on production 2026-08-20 (request req_011CeEnmi9vUEAv58Ki5pp1j)
 * the moment the claude-opus alias moved to claude-opus-5.
 *
 * Older models (Haiku 4.5, Opus 4.6, Sonnet 4.6 and earlier) still accept them.
 *
 * Mirror of openai-params.ts — same failure class, other provider.
 */

/**
 * True when the model rejects explicit sampling parameters.
 *
 * Matches claude-opus-5*, claude-sonnet-5*, claude-fable-5*, claude-opus-4-7,
 * claude-opus-4-8 (date-suffixed variants included). Conservative in the safe
 * direction: unrecognized future majors (claude-*-6…) are treated as
 * no-sampling, since the parameter removal is permanent going forward.
 */
export function anthropicRejectsSampling(modelId: string): boolean {
  if (/^claude-(opus|sonnet|haiku|fable)-4-[0-6]\b/.test(modelId)) return false; // 4.0–4.6 accept
  if (/^claude-(opus|sonnet|haiku|fable)-[5-9]/.test(modelId)) return true;      // 5+ reject
  if (/^claude-(opus|sonnet)-4-[7-9]\b/.test(modelId)) return true;              // 4.7–4.9 reject
  return false; // claude-3-*, unknown legacy IDs: keep previous behaviour
}

/**
 * Sampling parameters to spread into an Anthropic messages.create/stream call.
 * Empty for models that reject them.
 */
export function anthropicSamplingParams(
  modelId: string,
  temperature?: number,
): { temperature?: number } {
  if (anthropicRejectsSampling(modelId)) return {};
  return temperature !== undefined ? { temperature } : {};
}
