import * as fc from "fast-check";
import { convertToModelMessages } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";
import { normalizeContact } from "@/lib/phone";
import { DIRECT_MODELS, MODELS } from "./models";

// What may cross the line between the shop and a model, in both directions.

const seen = vi.hoisted(() => ({ rows: [] as unknown[], resolved: [] as { id: string; opts?: object }[], model: null as unknown }));
vi.mock("./usage", async (original) => ({
  ...(await original<typeof import("./usage")>()),
  recordAiCall: (entry: unknown) => void seen.rows.push(entry),
}));
vi.mock("./provider", async (original) => ({
  ...(await original<typeof import("./provider")>()),
  resolveModel: (id: string, _env: unknown, opts?: object) => {
    seen.resolved.push({ id, opts });
    return seen.model;
  },
}));

import { cleanAssistantMessages, MAX_CHARS, MAX_MESSAGES } from "./assistant/messages";
import { sanitizeForModel } from "./assistant/tools";
import { reviewArtwork } from "./artwork/review";
import { runStructured } from "./call";
import { draftOrderFromText } from "./order-draft/extract";
import { transcribeDictation } from "./order-draft/transcribe";
import { redactContacts } from "./redact";
import { draftStudioBrief } from "./studio";
import { toAiCallRow } from "./usage";

const { resolveModel, withFallback } = await vi.importActual<typeof import("./provider")>("./provider");

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};
const answering = (text: string) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] }),
  });
const throwing = (value: unknown) =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw value;
    },
  });
const hanging = () =>
  new MockLanguageModelV4({
    doGenerate: ({ abortSignal }) => new Promise((_, reject) => abortSignal?.addEventListener("abort", () => reject(abortSignal.reason))),
  });

const info = vi.spyOn(console, "info").mockImplementation(() => {});
afterAll(() => info.mockRestore());
beforeEach(() => {
  info.mockClear();
  seen.rows.length = 0;
  seen.resolved.length = 0;
});

// ─── Contacts ───────────────────────────────────────────────────────────────

const digits = (n: number) => fc.stringMatching(new RegExp(`^[0-9]{${n}}$`));
const SEPARATORS = ["", " ", "-", ".", "  ", " - "];
const word = fc.constantFrom("call", "me", "50 pcs", "tarp 3x5", "₱350", "\n", ",", "(", ")", "salamat", "Dec 12 2026", "#23", "po.");
const contact = fc.oneof(
  digits(9).map((d) => `09${d}`),
  digits(9).map((d) => `+639${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5)}`),
  fc.stringMatching(/^[a-z][a-z0-9]{2,8}$/).map((u) => `${u}@gmail.com`),
  fc.stringMatching(/^[a-z][a-z0-9]{4,12}$/).map((u) => `https://m.me/${u}`),
);
const chat = fc.array(fc.oneof(word, contact, fc.string({ maxLength: 12 })), { maxLength: 12 }).map((p) => p.join(" "));

describe("contacts never reach a model", () => {
  it("masks a PH mobile in every separator, grouping and prefix normalizeContact accepts", async () => {
    // All 4 x 6 x 6 x 6 x 2 layouts; the digits themselves are random.
    for (const prefix of ["0", "+63", "63", ""])
      for (const s0 of prefix.endsWith("63") ? SEPARATORS : [""])
        for (const s1 of SEPARATORS)
          for (const s2 of SEPARATORS)
            for (const cut of [5, 6]) {
              const [d] = await fc.sample(digits(9), { numRuns: 1 });
              const typed = `${prefix}${s0}9${d.slice(0, 2)}${s1}${d.slice(2, cut)}${s2}${d.slice(cut)}`;
              expect(normalizeContact(typed), typed).toBe(`09${d}`);
              const { text, contacts } = redactContacts(`text me ${typed}, salamat`);
              expect(text, typed).toBe("text me [PHONE_1], salamat");
              expect(contacts.phones).toEqual([`09${d}`]);
            }
  });

  it("is idempotent: a second pass finds nothing left to mask", async () => {
    await fc.assert(
      fc.property(chat, (input) => {
        const once = redactContacts(input).text;
        expect(redactContacts(once)).toEqual({ text: once, contacts: { phones: [], emails: [], messenger: [] } });
      }),
      { numRuns: 2000 },
    );
  });

  it("sends the draft model only masked text, and logs and stores none of it", async () => {
    await fc.assert(
      fc.asyncProperty(chat, digits(9), async (around, d) => {
        seen.rows.length = 0;
        info.mockClear();
        const model = throwing(new Error(`echo 09${d}`));
        await draftOrderFromText(`${around} 09${d} ana${d}@gmail.com`, { presets: [], model });
        const sent = JSON.stringify(model.doGenerateCalls);
        expect(model.doGenerateCalls.length).toBeGreaterThan(0);
        for (const out of [sent, JSON.stringify(seen.rows), JSON.stringify(info.mock.calls)]) expect(out).not.toContain(d);
      }),
      { numRuns: 100 },
    );
  });

  it("strips contacts from tool results at any depth", async () => {
    const { tree } = fc.letrec((tie) => ({
      tree: fc.oneof({ maxDepth: 4 }, contact, fc.integer({ min: -9_999_999, max: 99_999_999 }), fc.array(tie("tree"), { maxLength: 4 }), fc.dictionary(fc.constantFrom("name", "notes", "contactNumber", "trackingToken", "items"), tie("tree"))),
    }));
    await fc.assert(
      fc.property(tree, (value) => {
        const out = JSON.stringify(sanitizeForModel(value)) ?? "";
        expect(out).not.toMatch(/\d{9}|@gmail|m\.me|contactNumber|trackingToken/);
      }),
      { numRuns: 1000 },
    );
  });
});

// ─── Calls ──────────────────────────────────────────────────────────────────

describe("runStructured", () => {
  const base = { instructions: "x", schema: z.object({ n: z.number() }), feature: "t", maxRetries: 0 };

  it("never throws, whatever the model throws or answers, and records no content", async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.anything().map(throwing), fc.string().map(answering), fc.json().map(answering)), async (model) => {
        const res = await runStructured({ ...base, model, prompt: "SECRET-PROMPT" });
        if (!res.ok) expect(["invalid", "unavailable"]).toContain(res.reason);
        expect(JSON.stringify([seen.rows, info.mock.calls])).not.toContain("SECRET-PROMPT");
      }),
      { numRuns: 300 },
    );
  });

  it("falls back to the gateway on any primary failure, hung calls included", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(fc.anything(), { nil: "HANG" }), fc.integer({ min: 1, max: 15 }), async (failure, primaryTimeoutMs) => {
        const model = withFallback(failure === "HANG" ? hanging() : throwing(failure), answering('{"n":1}'), { primaryTimeoutMs });
        const res = await runStructured({ ...base, model, prompt: "x", timeoutMs: 5000 });
        expect(res).toMatchObject({ ok: true, output: { n: 1 } });
      }),
      { numRuns: 100 },
    );
  });
});

describe("who pays", () => {
  it("resolves to the gateway unless a staff feature has a key and a stand-in (all cases)", () => {
    const ids = [...new Set([...Object.keys(DIRECT_MODELS), ...Object.values(MODELS), "openai/gpt-5-nano"])];
    for (const id of ids)
      for (const key of [undefined, "", "k"])
        for (const gatewayOnly of [true, false]) {
          const direct = !gatewayOnly && Boolean(key) && id in DIRECT_MODELS;
          expect(typeof resolveModel(id, { GOOGLE_GENERATIVE_AI_API_KEY: key }, { gatewayOnly })).toBe(direct ? "object" : "string");
        }
  });

  it("keeps public features on the gateway's hard cap and gives Gemini 60% of the time", async () => {
    seen.model = throwing(new Error("down"));
    const image = { image: new Uint8Array(1), mediaType: "image/jpeg", productType: "Mug" as const };
    await draftStudioBrief("reunion");
    await reviewArtwork({ ...image, audience: "customer" });
    await reviewArtwork({ ...image, audience: "staff" });
    await draftOrderFromText("50 shirts", { presets: [] });
    await transcribeDictation(new Uint8Array(44));
    const fast = { primaryTimeoutMs: 9_000 };
    expect(seen.resolved.map((r) => r.opts)).toEqual([
      { ...fast, gatewayOnly: true },
      { ...fast, gatewayOnly: true },
      { ...fast, gatewayOnly: false },
      { ...fast, gatewayOnly: undefined },
      { primaryTimeoutMs: 18_000, gatewayOnly: undefined },
    ]);
  }, 60_000);
});

it("a usage row has counts only, whatever else the entry carries", async () => {
  await fc.assert(
    fc.property(fc.dictionary(fc.string(), fc.string()), fc.nat(1e6), fc.nat(1e6), (extra, inputTokens, outputTokens) => {
      const row = toAiCallRow({ ...extra, feature: "f", model: "google/gemini-3.8-flash", ok: true, error: "", inputTokens, outputTokens, ms: 1 });
      expect(Object.keys(row).sort()).toEqual(["costUsd", "error", "feature", "inputTokens", "model", "ms", "ok", "outputTokens"]);
      expect(Number(row.costUsd)).toBeGreaterThanOrEqual(0);
    }),
  );
});

// ─── Chat history from the browser ──────────────────────────────────────────

describe("cleanAssistantMessages", () => {
  const part = fc.oneof(
    fc.record({ type: fc.constant("text"), text: fc.string({ maxLength: 600 }) }),
    fc.record({ type: fc.constant("file"), url: fc.webUrl(), mediaType: fc.constant("image/png") }),
    fc.record({ type: fc.constantFrom("source-url", "step-start", "data-x", "dynamic-tool"), url: fc.webUrl() }),
    fc.record({ type: fc.constant("tool-getOrder"), toolCallId: fc.string(), state: fc.constant("output-available"), input: fc.constant({}), output: fc.jsonValue() }),
    fc.jsonValue(),
  );
  const turn = fc.record({ role: fc.constantFrom("user", "user", "assistant", "system", "tool"), parts: fc.array(part, { maxLength: 3 }) });
  const question = fc.record({ role: fc.constant("user"), parts: fc.array(fc.record({ type: fc.constant("text"), text: fc.string({ maxLength: 1100 }) }), { minLength: 1, maxLength: 2 }) });
  const reply = fc.record({ role: fc.constant("assistant"), parts: fc.array(part, { maxLength: 4 }) });
  const body = fc.oneof(
    fc.jsonValue(),
    fc.array(fc.oneof(turn, question, reply), { maxLength: 14 }).map((messages) => ({ messages })),
    fc.tuple(fc.array(fc.oneof(question, reply), { maxLength: 12 }), question).map(([m, q]) => ({ messages: [...m, q] })),
  );

  it("lets through only user and assistant turns, plain capped questions and no files", async () => {
    let accepted = 0;
    await fc.assert(
      fc.asyncProperty(body, async (input) => {
        const res = cleanAssistantMessages(input);
        if (!res.ok) return;
        accepted++;
        expect(res.messages.length).toBeLessThanOrEqual(MAX_MESSAGES);
        expect(res.messages.at(-1)?.role).toBe("user");
        for (const m of res.messages) {
          expect(["user", "assistant"]).toContain(m.role);
          if (m.role !== "user") continue;
          for (const p of m.parts) expect(Object.keys(p)).toEqual(["type", "text"]);
          expect(m.parts.reduce((n, p) => n + (p as { text: string }).text.length, 0)).toBeLessThanOrEqual(MAX_CHARS);
        }
        const sent = await convertToModelMessages(res.messages);
        for (const m of sent) {
          expect(m.role).not.toBe("system");
          if (typeof m.content !== "string") for (const p of m.content) expect(["file", "image", "source"]).not.toContain(p.type);
        }
      }),
      { numRuns: 1000 },
    );
    expect(accepted).toBeGreaterThan(100); // the property isn't passing by rejecting everything
  });
});
