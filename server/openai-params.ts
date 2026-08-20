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

/**
 * True when the model belongs to an OpenAI family that rejects explicit
 * sampling parameters.
 *
 * Matches `gpt-5`, `gpt-5.2`, `gpt-5-nano`, `o1`, `o3-mini`, `o4-...`, etc.
 * Deliberately conservative in the safe direction: an unrecognised model is
 * treated as a legacy chat model and keeps its sampling params, which is how
 * the code behaved before this module existed.
 */
export function isReasoningModel(modelId: string): boolean {
  return /^gpt-[5-9]/.test(modelId) || /^o\d/.test(modelId);
}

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
