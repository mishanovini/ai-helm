/**
 * Multi-Provider Response Generator
 *
 * Generates AI responses using the appropriate provider (Gemini, OpenAI, or Anthropic)
 * based on the selected model from intelligent model selection.
 *
 * Supports both full-response and streaming modes.
 */

import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { openaiSamplingParams } from './openai-params';
import { anthropicSamplingParams } from './anthropic-params';
import type { Provider, ParameterTuning, APIKeys, ConversationMessage } from '../shared/types';

/**
 * Generate AI response using the appropriate provider (non-streaming)
 *
 * @param systemPrompt - Optional system-level instruction injected per-provider:
 *   - OpenAI: `{ role: 'system' }` message at start
 *   - Anthropic: `system:` parameter in messages.create()
 *   - Gemini: `systemInstruction` in config
 * @param webSearch - When true, activates native web search for providers that support it.
 *   Gemini: googleSearch grounding tool. OpenAI: web_search_preview tool.
 *   Anthropic: server-side web_search tool (Sonnet/Opus only — see anthropicSupportsWebSearch).
 */
export async function generateResponse(
  optimizedPrompt: string,
  conversationHistory: ConversationMessage[],
  provider: Provider,
  model: string,
  parameters: ParameterTuning,
  apiKeys: APIKeys,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  switch (provider) {
    case 'gemini':
      return generateGeminiResponse(optimizedPrompt, conversationHistory, model, parameters, apiKeys.gemini!, systemPrompt, webSearch);
    case 'openai':
      return generateOpenAIResponse(optimizedPrompt, conversationHistory, model, parameters, apiKeys.openai!, systemPrompt, webSearch);
    case 'anthropic':
      return generateAnthropicResponse(optimizedPrompt, conversationHistory, model, parameters, apiKeys.anthropic!, systemPrompt, webSearch);
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}

/**
 * Stream AI response tokens via a callback.
 * Returns the full accumulated response.
 * Supports cancellation via AbortController signal.
 *
 * @param systemPrompt - Optional system-level instruction injected per-provider
 * @param webSearch - When true, activates native web search for providers that support it.
 *   Gemini: googleSearch grounding tool. OpenAI: web_search_preview tool.
 *   Anthropic: server-side web_search tool (Sonnet/Opus only — see anthropicSupportsWebSearch).
 */
export async function generateResponseStream(
  optimizedPrompt: string,
  conversationHistory: ConversationMessage[],
  provider: Provider,
  model: string,
  parameters: ParameterTuning,
  apiKeys: APIKeys,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  switch (provider) {
    case 'gemini':
      return streamGeminiResponse(optimizedPrompt, conversationHistory, model, parameters, apiKeys.gemini!, onToken, signal, systemPrompt, webSearch);
    case 'openai':
      return streamOpenAIResponse(optimizedPrompt, conversationHistory, model, parameters, apiKeys.openai!, onToken, signal, systemPrompt, webSearch);
    case 'anthropic':
      return streamAnthropicResponse(optimizedPrompt, conversationHistory, model, parameters, apiKeys.anthropic!, onToken, signal, systemPrompt, webSearch);
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}

// ============================================================================
// Anthropic server-side web search
// ============================================================================

/**
 * Anthropic's server-side web search tool.
 *
 * The dated `type` string is the tool VERSION, not a model date. This variant
 * requires Sonnet 4.6+ / Opus 4.6+; Haiku 4.5 and older do not accept it, which
 * is why `webSearchCapable` stays false for the Haiku family in model-aliases.ts.
 *
 * Typed as a loose object because the pinned @anthropic-ai/sdk (0.37) predates
 * the tool and does not carry its type definition. The wire format is correct.
 */
const ANTHROPIC_WEB_SEARCH_TOOL = { type: "web_search_20260209", name: "web_search" };

/** Models that accept ANTHROPIC_WEB_SEARCH_TOOL. Haiku is deliberately excluded. */
function anthropicSupportsWebSearch(model: string): boolean {
  return /^claude-(sonnet|opus|fable)/.test(model);
}

/** Tool block to spread into an Anthropic request, or nothing. */
function anthropicWebSearchTools(model: string, webSearch?: boolean) {
  if (!webSearch || !anthropicSupportsWebSearch(model)) return {};
  return { tools: [ANTHROPIC_WEB_SEARCH_TOOL] as any };
}

// ============================================================================
// Non-streaming implementations
// ============================================================================

async function generateGeminiResponse(
  prompt: string,
  conversationHistory: ConversationMessage[],
  model: string,
  parameters: ParameterTuning,
  apiKey: string,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  const ai = new GoogleGenAI({ apiKey });

  // Build multi-turn contents array (Gemini uses "model" role, not "assistant")
  const contents = [
    ...conversationHistory.map(msg => ({
      role: msg.role === "assistant" ? "model" as const : "user" as const,
      parts: [{ text: msg.content }],
    })),
    { role: "user" as const, parts: [{ text: prompt }] },
  ];

  const response = await ai.models.generateContent({
    model: model,
    contents,
    config: {
      temperature: parameters.temperature,
      topP: parameters.top_p,
      maxOutputTokens: parameters.max_tokens,
      ...(systemPrompt ? { systemInstruction: systemPrompt } : {}),
      ...(webSearch ? { tools: [{ googleSearch: {} }] } : {}),
    }
  });

  if (!response.text) {
    console.error('Gemini response.text is empty. Full response:', JSON.stringify(response, null, 2));
  }

  return response.text || "I apologize, but I couldn't generate a response at this time.";
}

async function generateOpenAIResponse(
  prompt: string,
  conversationHistory: ConversationMessage[],
  model: string,
  parameters: ParameterTuning,
  apiKey: string,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  const openai = new OpenAI({ apiKey });

  const messages: Array<{role: 'user' | 'assistant' | 'system', content: string}> = [
    ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
    ...conversationHistory.map(msg => ({ role: msg.role as 'user' | 'assistant', content: msg.content })),
    { role: 'user' as const, content: prompt }
  ];

  const response = await openai.chat.completions.create({
    model: model,
    messages,
    max_completion_tokens: parameters.max_tokens,
    ...openaiSamplingParams(model, parameters.temperature, parameters.top_p),
    // `web_search_preview` is a Responses-API tool type and is rejected by
    // chat.completions, which only accepts {type:"function"}. It was previously
    // forced through with `as any`. Web search for OpenAI needs the Responses
    // API; until that migration lands we do not send an invalid tool.
  });
  if (webSearch) {
    console.warn(
      `[openai] Web search requested for ${model} but chat.completions cannot serve it; ` +
      "answering without grounding. Migrate this path to the Responses API."
    );
  }

  return response.choices[0]?.message?.content || "I apologize, but I couldn't generate a response at this time.";
}

async function generateAnthropicResponse(
  prompt: string,
  conversationHistory: ConversationMessage[],
  model: string,
  parameters: ParameterTuning,
  apiKey: string,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  const anthropic = new Anthropic({ apiKey });

  const messages: Array<{role: 'user' | 'assistant', content: string}> = [
    ...conversationHistory.map(msg => ({ role: msg.role, content: msg.content })),
    { role: 'user' as const, content: prompt }
  ];

  const response = await anthropic.messages.create({
    model: model,
    max_tokens: parameters.max_tokens,
    ...anthropicSamplingParams(model, parameters.temperature),
    messages,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    ...anthropicWebSearchTools(model, webSearch),
  });

  const textContent = response.content.find(block => block.type === 'text');
  return textContent && 'text' in textContent
    ? textContent.text
    : "I apologize, but I couldn't generate a response at this time.";
}

// ============================================================================
// Streaming implementations
// ============================================================================

async function streamGeminiResponse(
  prompt: string,
  conversationHistory: ConversationMessage[],
  model: string,
  parameters: ParameterTuning,
  apiKey: string,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  const ai = new GoogleGenAI({ apiKey });

  // Build multi-turn contents array (Gemini uses "model" role, not "assistant")
  const contents = [
    ...conversationHistory.map(msg => ({
      role: msg.role === "assistant" ? "model" as const : "user" as const,
      parts: [{ text: msg.content }],
    })),
    { role: "user" as const, parts: [{ text: prompt }] },
  ];

  const response = await ai.models.generateContentStream({
    model,
    contents,
    config: {
      temperature: parameters.temperature,
      topP: parameters.top_p,
      maxOutputTokens: parameters.max_tokens,
      ...(systemPrompt ? { systemInstruction: systemPrompt } : {}),
      ...(webSearch ? { tools: [{ googleSearch: {} }] } : {}),
    },
  });

  let fullText = "";
  for await (const chunk of response) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const text = chunk.text || "";
    if (text) {
      fullText += text;
      onToken(text);
    }
  }

  return fullText || "I apologize, but I couldn't generate a response at this time.";
}

async function streamOpenAIResponse(
  prompt: string,
  conversationHistory: ConversationMessage[],
  model: string,
  parameters: ParameterTuning,
  apiKey: string,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  const openai = new OpenAI({ apiKey });

  const messages: Array<{role: 'user' | 'assistant' | 'system', content: string}> = [
    ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
    ...conversationHistory.map(msg => ({ role: msg.role as 'user' | 'assistant', content: msg.content })),
    { role: 'user' as const, content: prompt }
  ];

  const sampling = openaiSamplingParams(model, parameters.temperature, parameters.top_p);
  const stream = await openai.chat.completions.create({
    model,
    messages,
    max_completion_tokens: parameters.max_tokens,
    temperature: sampling.temperature,
    top_p: sampling.top_p,
    stream: true,
    // See generateOpenAIResponse: web_search_preview is Responses-API only.
  });

  let fullText = "";
  for await (const chunk of stream) {
    if (signal?.aborted) {
      stream.controller.abort();
      throw new DOMException("Aborted", "AbortError");
    }
    const delta = chunk.choices[0]?.delta?.content || "";
    if (delta) {
      fullText += delta;
      onToken(delta);
    }
  }

  return fullText || "I apologize, but I couldn't generate a response at this time.";
}

async function streamAnthropicResponse(
  prompt: string,
  conversationHistory: ConversationMessage[],
  model: string,
  parameters: ParameterTuning,
  apiKey: string,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  systemPrompt?: string,
  webSearch?: boolean
): Promise<string> {
  const anthropic = new Anthropic({ apiKey });

  const messages: Array<{role: 'user' | 'assistant', content: string}> = [
    ...conversationHistory.map(msg => ({ role: msg.role, content: msg.content })),
    { role: 'user' as const, content: prompt }
  ];

  const stream = anthropic.messages.stream({
    model,
    max_tokens: parameters.max_tokens,
    ...anthropicSamplingParams(model, parameters.temperature),
    messages,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    ...anthropicWebSearchTools(model, webSearch),
  });

  let fullText = "";

  stream.on("text", (text) => {
    if (signal?.aborted) {
      stream.abort();
      return;
    }
    fullText += text;
    onToken(text);
  });

  // Wait for stream to finish
  const finalMessage = await stream.finalMessage();

  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  return fullText || "I apologize, but I couldn't generate a response at this time.";
}

// ============================================================================
// Gemini Deep Research (Interactions API)
// ============================================================================

/** Deep Research agent model — Google's purpose-built multi-source research agent */
const DEEP_RESEARCH_MODEL = "deep-research-pro-preview-12-2025";

/** Polling interval in ms when waiting for deep research to complete */
const DEEP_RESEARCH_POLL_INTERVAL = 5_000;

/**
 * Safety-net ceiling to prevent runaway polling if the API silently stalls.
 * The Gemini Interactions API provides NO liveness signal — `updated` stays
 * frozen at the creation timestamp throughout, and no intermediate fields
 * appear. The only signals are the terminal statuses: "completed" / "failed".
 * So we use a generous wall-clock limit to catch true runaways (like the
 * 2-hour poll observed in production) while still allowing long research.
 * Users can always cancel earlier via the stop button (AbortSignal).
 */
const DEEP_RESEARCH_MAX_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Generate a response using Gemini's Deep Research API.
 *
 * This is a long-running operation (typically 1–3 minutes, occasionally 10+):
 * the model performs multi-source web research in the background. We poll for
 * completion every few seconds and call `onStatus` with human-readable progress
 * strings intended for the process log — NOT the chat response area.
 *
 * @param prompt - The optimized research prompt
 * @param apiKey - Gemini API key
 * @param onStatus - Called periodically with a status string for the process log
 * @param signal - Optional AbortSignal for cancellation (user's stop button)
 * @returns The final research response text
 */
export async function generateDeepResearchResponse(
  prompt: string,
  apiKey: string,
  onStatus: (message: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const ai = new GoogleGenAI({ apiKey });

  // Start deep research interaction (non-blocking — runs in background)
  const interaction = await ai.interactions.create({
    input: prompt,
    agent: DEEP_RESEARCH_MODEL,
    background: true,
  });

  const interactionId = interaction.id;
  if (!interactionId) {
    throw new Error("Deep research failed to start: no interaction ID returned");
  }

  onStatus("Deep research started — analyzing multiple sources");

  const deadline = Date.now() + DEEP_RESEARCH_MAX_MS;
  const MAX_CONSECUTIVE_ERRORS = 5;
  let pollCount = 0;
  let consecutiveErrors = 0;

  while (true) {
    if (signal?.aborted) {
      try { await ai.interactions.cancel(interactionId); } catch { /* ignore */ }
      throw new DOMException("Aborted", "AbortError");
    }

    if (Date.now() > deadline) {
      try { await ai.interactions.cancel(interactionId); } catch { /* ignore */ }
      throw new Error(
        `Deep research did not complete within ${DEEP_RESEARCH_MAX_MS / 60_000} minutes. ` +
        "Try a more focused query, or try again later."
      );
    }

    await new Promise(resolve => setTimeout(resolve, DEEP_RESEARCH_POLL_INTERVAL));
    pollCount++;

    let result;
    try {
      result = await ai.interactions.get(interactionId);
    } catch (pollError: any) {
      // Network error, 500, rate limit, etc. — don't silently loop forever.
      // Allow a few transient failures before giving up.
      consecutiveErrors++;
      console.warn(
        `Deep research poll error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}):`,
        pollError.message,
      );
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        throw new Error(
          `Deep research polling failed ${MAX_CONSECUTIVE_ERRORS} times in a row: ${pollError.message}`
        );
      }
      continue; // retry on next poll
    }
    consecutiveErrors = 0; // reset on successful poll

    if (result.status === "completed") {
      // Extract final text from outputs (Content_2 is a union; cast to access .text)
      const outputs = result.outputs || [];
      const lastOutput = outputs.length > 0 ? outputs[outputs.length - 1] : null;
      const finalText = lastOutput && "text" in lastOutput
        ? (lastOutput as any).text || ""
        : "";

      if (!finalText) {
        throw new Error("Deep research completed but returned no text");
      }

      return finalText;
    }

    if (result.status === "failed" || result.status === "cancelled") {
      const errorMsg = (result as any).error || `Deep research ${result.status}`;
      throw new Error(`Deep research ${result.status}: ${errorMsg}`);
    }

    if (result.status !== "in_progress") {
      // Unknown status — log it and treat as terminal to avoid infinite loops
      console.error(`Deep research returned unexpected status: "${result.status}"`);
      throw new Error(`Deep research returned unexpected status: "${result.status}"`);
    }

    // Still running — send periodic status updates to the process log
    if (pollCount % 3 === 0) {
      const elapsedSec = Math.round((pollCount * DEEP_RESEARCH_POLL_INTERVAL) / 1000);
      const elapsed = elapsedSec >= 60
        ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`
        : `${elapsedSec}s`;
      onStatus(`Researching... (${elapsed} elapsed)`);
    }
  }
}
