import { describe, expect, it } from "vitest";
import { MAX_SHARED_CHARS, sharedText } from "./share-target";

describe("sharedText", () => {
  it("is empty when nothing was shared", () => {
    expect(sharedText({})).toBe("");
    expect(sharedText({ from: "12", customer: "abc" })).toBe("");
  });

  it("joins title, text and url, one per line", () => {
    expect(sharedText({ title: "Chat with Ana", text: "50 shirts, size L", url: "https://m.me/ana" })).toBe(
      "Chat with Ana\n50 shirts, size L\nhttps://m.me/ana",
    );
  });

  it("skips parts already contained in another (apps often repeat the link inside the text)", () => {
    expect(sharedText({ title: "50 shirts", text: "50 shirts, size L", url: "" })).toBe("50 shirts, size L");
    expect(sharedText({ text: "see https://m.me/ana", url: "https://m.me/ana" })).toBe("see https://m.me/ana");
  });

  it("ignores repeated query params and trims", () => {
    expect(sharedText({ text: ["  hello  ", "x"] as unknown as string, title: "  " })).toBe("");
    expect(sharedText({ text: "  hello  " })).toBe("hello");
  });

  it("caps very long shares", () => {
    expect(sharedText({ text: "a".repeat(MAX_SHARED_CHARS + 50) })).toHaveLength(MAX_SHARED_CHARS);
  });
});
