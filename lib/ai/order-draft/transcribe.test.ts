import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { transcribeDictation } from "./transcribe";

const usage = {
  inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

function textModel(text: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
  });
}

const audio = new Uint8Array([82, 73, 70, 70]);

describe("transcribeDictation", () => {
  it("returns the transcript, trimmed", async () => {
    const res = await transcribeDictation(audio, { model: textModel('{"transcript":"  50 ka shirts para kay Ana  "}') });
    expect(res).toEqual({ ok: true, text: "50 ka shirts para kay Ana" });
  });

  it("sends the recording to the model as a WAV file part", async () => {
    const model = textModel('{"transcript":"hi"}');
    await transcribeDictation(audio, { model });
    const user = model.doGenerateCalls[0].prompt.find((m) => m.role === "user");
    const file = (user?.content as Array<{ type: string; mediaType?: string }>).find((p) => p.type === "file");
    expect(file?.mediaType).toBe("audio/wav");
  });

  it("reports silence as empty, so staff can try again", async () => {
    const res = await transcribeDictation(audio, { model: textModel('{"transcript":"   "}') });
    expect(res).toEqual({ ok: false, reason: "empty" });
  });

  it("reports a provider failure instead of throwing", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("down");
      },
    });
    const res = await transcribeDictation(audio, { model, maxRetries: 0 });
    expect(res).toEqual({ ok: false, reason: "unavailable" });
  });
});
