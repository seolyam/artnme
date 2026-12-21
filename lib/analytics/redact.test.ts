import { describe, expect, it } from "vitest";
import { redactAnalyticsUrl } from "./redact";

describe("redactAnalyticsUrl", () => {
  it("hides the private token in tracking links", () => {
    expect(redactAnalyticsUrl("https://artnme.vercel.app/track/abc123-SECRET_token")).toBe(
      "https://artnme.vercel.app/track/[token]",
    );
    expect(redactAnalyticsUrl("https://artnme.vercel.app/track/abc123?utm_source=sms#top")).toBe(
      "https://artnme.vercel.app/track/[token]?utm_source=sms#top",
    );
  });

  it("leaves every other page as it is", () => {
    for (const url of [
      "https://artnme.vercel.app/",
      "https://artnme.vercel.app/quote?product=T-Shirt",
      "https://artnme.vercel.app/portfolio",
      "https://artnme.vercel.app/tracking-info",
    ]) {
      expect(redactAnalyticsUrl(url)).toBe(url);
    }
  });
});
