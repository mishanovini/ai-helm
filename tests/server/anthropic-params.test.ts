import { describe, it, expect } from "vitest";
import { anthropicRejectsSampling, anthropicSamplingParams } from "../../server/anthropic-params";

// Claude 4.7+ removed temperature/top_p/top_k — sending them returns 400
// ("`temperature` is deprecated for this model."). Observed live on production
// 2026-08-20 the moment the claude-opus alias resolved to claude-opus-5: the
// Creative writing rule matched, Opus was selected, and generation immediately
// 400'd and rerouted to GPT. These tests pin the model→params mapping.

describe("anthropicRejectsSampling", () => {
  const rejecting = [
    "claude-opus-5", "claude-sonnet-5", "claude-fable-5",
    "claude-opus-4-7", "claude-opus-4-8", "claude-opus-4-8-20260101",
  ];
  const accepting = [
    "claude-haiku-4-5", "claude-haiku-4-5-20251001",
    "claude-opus-4-6", "claude-sonnet-4-6", "claude-sonnet-4-5-20250514",
    "claude-3-5-sonnet-20241022",
  ];

  for (const id of rejecting) {
    it(`${id} rejects sampling params`, () => {
      expect(anthropicRejectsSampling(id)).toBe(true);
    });
  }
  for (const id of accepting) {
    it(`${id} accepts sampling params`, () => {
      expect(anthropicRejectsSampling(id)).toBe(false);
    });
  }
});

describe("anthropicSamplingParams", () => {
  it("omits temperature for Opus 5", () => {
    expect(anthropicSamplingParams("claude-opus-5", 0.7)).toEqual({});
  });
  it("keeps temperature for Haiku 4.5", () => {
    expect(anthropicSamplingParams("claude-haiku-4-5", 0.3)).toEqual({ temperature: 0.3 });
  });
  it("sends nothing when temperature is undefined", () => {
    expect(anthropicSamplingParams("claude-haiku-4-5")).toEqual({});
  });
});
