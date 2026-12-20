import { describe, expect, it, vi } from "vitest";
import { generateText, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { defaultEvalModel, resolveModel, withFallback } from "./provider";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

function answering(text: string, modelId = "mock") {
  return new MockLanguageModelV4({
    modelId,
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: "stream-start", warnings: [] });
          c.enqueue({ type: "text-start", id: "1" });
          c.enqueue({ type: "text-delta", id: "1", delta: text });
          c.enqueue({ type: "text-end", id: "1" });
          c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage });
          c.close();
        },
      }),
    }),
  });
}

function failing() {
  const err = Object.assign(new Error("quota exceeded"), { statusCode: 429 });
  return new MockLanguageModelV4({
    doGenerate: async () => {
      throw err;
    },
    doStream: async () => {
      throw err;
    },
  });
}

describe("resolveModel", () => {
  it("keeps the gateway model id when no Gemini key is set", () => {
    expect(resolveModel("google/gemini-2.5-flash-lite", {})).toBe("google/gemini-2.5-flash-lite");
  });

  it("keeps a model with no direct stand-in on the gateway", () => {
    expect(resolveModel("openai/gpt-5-nano", { GOOGLE_GENERATIVE_AI_API_KEY: "k" })).toBe("openai/gpt-5-nano");
  });

  it("keeps public features on the gateway even when a key is set", () => {
    // The gateway budget is a hard cap; the Gemini billing account isn't.
    expect(
      resolveModel("google/gemini-2.5-flash-lite", { GOOGLE_GENERATIVE_AI_API_KEY: "k" }, { gatewayOnly: true }),
    ).toBe("google/gemini-2.5-flash-lite");
  });

  it("goes straight to Gemini when a key is set", () => {
    const model = resolveModel("google/gemini-2.5-flash-lite", { GOOGLE_GENERATIVE_AI_API_KEY: "k" });
    expect(typeof model).toBe("object");
    expect((model as { modelId: string }).modelId).toBe("gemini-3.5-flash-lite");
  });
});

describe("withFallback", () => {
  it("answers from the primary when it works, without calling the backup", async () => {
    const backup = answering("backup");
    const res = await generateText({ model: withFallback(answering("primary"), backup), prompt: "hi", maxRetries: 0 });
    expect(res.text).toBe("primary");
    expect(backup.doGenerateCalls).toHaveLength(0);
  });

  it("sends the same request to the backup when the primary fails", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const backup = answering("backup");
    const res = await generateText({ model: withFallback(failing(), backup), prompt: "50 shirts", maxRetries: 0 });
    expect(res.text).toBe("backup");
    expect(JSON.stringify(backup.doGenerateCalls[0].prompt)).toContain("50 shirts");
    // Metadata only: the error status, never the request.
    expect(String(log.mock.calls[0][0])).toMatch(/^ai fallback from=\S+ err=\S+:429$/);
    log.mockRestore();
  });

  it("falls back for streamed calls too", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const res = streamText({ model: withFallback(failing(), answering("streamed")), prompt: "hi", maxRetries: 0 });
    expect(await res.text).toBe("streamed");
    vi.restoreAllMocks();
  });

  it("falls back when the primary doesn't answer within its own time limit", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const hanging = new MockLanguageModelV4({
      doGenerate: ({ abortSignal }) =>
        new Promise((_, reject) => {
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
        }),
    });
    const model = withFallback(hanging, answering("backup"), { primaryTimeoutMs: 20 });
    const res = await generateText({ model, prompt: "hi", maxRetries: 0 });
    expect(res.text).toBe("backup");
    vi.restoreAllMocks();
  });

  it("lets a stream that has started run past the primary's time limit", async () => {
    let seen: AbortSignal | undefined;
    const slowStream = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        seen = abortSignal;
        return {
          stream: new ReadableStream({
            async start(c) {
              await new Promise((r) => setTimeout(r, 50));
              c.enqueue({ type: "stream-start", warnings: [] });
              c.enqueue({ type: "text-start", id: "1" });
              c.enqueue({ type: "text-delta", id: "1", delta: "primary" });
              c.enqueue({ type: "text-end", id: "1" });
              c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage });
              c.close();
            },
          }),
        };
      },
    });
    const model = withFallback(slowStream, answering("backup"), { primaryTimeoutMs: 20 });
    const res = streamText({ model, prompt: "hi", maxRetries: 0 });
    expect(await res.text).toBe("primary");
    expect(seen?.aborted).toBe(false);
  });

  it("names the backup as the model that answered", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const model = withFallback(failing(), answering("backup", "google/gemini-2.5-flash-lite"));
    const res = await generateText({ model, prompt: "hi", maxRetries: 0 });
    expect(res.response.modelId).toBe("google/gemini-2.5-flash-lite");
    vi.restoreAllMocks();
  });

  it("doesn't fall back once the caller has given up", async () => {
    const backup = answering("backup");
    const controller = new AbortController();
    const primary = new MockLanguageModelV4({
      doGenerate: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    });
    await expect(
      generateText({ model: withFallback(primary, backup), prompt: "hi", maxRetries: 0, abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(backup.doGenerateCalls).toHaveLength(0);
  });
});

describe("defaultEvalModel", () => {
  // Evals should measure the model production serves, and production serves the
  // Gemini stand-in whenever the key is set (resolveModel).
  it("measures the Gemini stand-in when the key is set", () => {
    expect(defaultEvalModel("google/gemini-2.5-flash-lite", { GOOGLE_GENERATIVE_AI_API_KEY: "k" })).toBe(
      "direct:gemini-3.5-flash-lite",
    );
  });

  it("measures the gateway model when no key is set", () => {
    expect(defaultEvalModel("google/gemini-2.5-flash-lite", {})).toBe("google/gemini-2.5-flash-lite");
  });

  it("keeps a model with no stand-in on the gateway", () => {
    expect(defaultEvalModel("openai/gpt-5-nano", { GOOGLE_GENERATIVE_AI_API_KEY: "k" })).toBe("openai/gpt-5-nano");
  });
});
