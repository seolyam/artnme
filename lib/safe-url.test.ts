import { describe, expect, it } from "vitest";
import { httpsUrl } from "./safe-url";

describe("httpsUrl", () => {
  it("keeps an https link", () => {
    expect(httpsUrl("https://m.me/ana.cruz")).toBe("https://m.me/ana.cruz");
  });

  it("drops script, data and plain-http links", () => {
    expect(httpsUrl("javascript:alert(1)")).toBeNull();
    expect(httpsUrl("data:text/html,hi")).toBeNull();
    expect(httpsUrl("http://example.com")).toBeNull();
  });

  it("drops empty and unparseable values", () => {
    expect(httpsUrl(null)).toBeNull();
    expect(httpsUrl("")).toBeNull();
    expect(httpsUrl("not a url")).toBeNull();
  });
});
