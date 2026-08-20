/**
 * OpenAI request-parameter compatibility
 *
 * OpenAI's reasoning families (the `gpt-5*` models and the `o*` series) removed
 * two Chat Completions parameters that older chat models still accept:
 *
 *   - `max_tokens`   → replaced by `max_completion_tokens`. The installed SDK's
 *                      own typings mark `max_tokens` as deprecated and state it
 *                      "is not compatible with o-series models".
 *   - `temperature` / `top_p` → only the default value is accepted; sending an
 *                      explicit non-default value is rejected.
 *
 * Sending either to a reasoning model returns HTTP 400. Because a 400 is not an
 * auth error, the analysis pipeline used to swallow it and substitute non-AI
 * constants (see consolidated-analysis.ts), so the failure was invisible.
 *
 * These helpers keep the distinction in ONE place. Call sites always send
 * `max_completion_tokens` and spread the sampling helper.
 */

// Reasoning-family detection lives in shared/model-selection.ts so model
// selection can avoid these models for latency-critical roles; re-exported
// here so server call sites keep one import for OpenAI param concerns.
export { isReasoningModel } from "../shared/model-selection";
import { isReasoningModel } from "../shared/model-selection";

/**
 * Sampling parameters to spread into a Chat Completions request.
 * Returns an empty object for reasoning models, which reject them.
 */
export function openaiSamplingParams(
  modelId: string,
  temperature?: number,
  topP?: number,
): { temperature?: number; top_p?: number } {
  if (isReasoningModel(modelId)) return {};
  const params: { temperature?: number; top_p?: number } = {};
  if (temperature !== undefined) params.temperature = temperature;
  if (topP !== undefined) params.top_p = topP;
  return params;
}
