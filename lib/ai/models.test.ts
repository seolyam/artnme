import { describe, expect, it } from "vitest";
import { estimateCostUsd } from "./models";

const million = { inputTokens: 1_000_000, outputTokens: 1_000_000 };

describe("estimateCostUsd", () => {
  it("prices gateway models", () => {
    expect(estimateCostUsd("google/gemini-2.5-flash-lite", million)).toBeCloseTo(0.5);
  });

  it("prices the Gemini API models by their bare id and their eval id", () => {
    expect(estimateCostUsd("gemini-3.5-flash-lite", million)).toBeCloseTo(2.8);
    expect(estimateCostUsd("direct:gemini-3.8-flash", million)).toBeCloseTo(4.5);
  });

  it("is 0 for an unknown model", () => {
    expect(estimateCostUsd("acme/unknown", million)).toBe(0);
  });
});
