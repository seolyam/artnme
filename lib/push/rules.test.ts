import { describe, expect, it } from "vitest";
import { isPushEndpoint, newQuotePush, parsePushSubscription, shouldDropSubscription } from "./rules";

const KEYS = { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" };

describe("isPushEndpoint", () => {
  it("accepts the browser push services", () => {
    expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/abc:123")).toBe(true);
    expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isPushEndpoint("https://wns2-sg2p.notify.windows.com/w/?token=abc")).toBe(true);
    expect(isPushEndpoint("https://web.push.apple.com/QGx")).toBe(true);
  });

  it("rejects anything the server shouldn't POST to", () => {
    expect(isPushEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isPushEndpoint("https://fcm.googleapis.com.evil.example/x")).toBe(false);
    expect(isPushEndpoint("https://evilfcm.googleapis.com/x")).toBe(false);
    expect(isPushEndpoint("https://fcm.googleapis.com@evil.example/x")).toBe(false);
    expect(isPushEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(isPushEndpoint("https://localhost/x")).toBe(false);
    expect(isPushEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(isPushEndpoint("not a url")).toBe(false);
  });
});

describe("parsePushSubscription", () => {
  it("keeps the endpoint and keys from PushSubscription.toJSON()", () => {
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", expirationTime: null, keys: KEYS };
    expect(parsePushSubscription(sub)).toEqual({ endpoint: sub.endpoint, p256dh: KEYS.p256dh, auth: KEYS.auth });
  });

  it("rejects a foreign endpoint, missing keys or junk", () => {
    expect(parsePushSubscription({ endpoint: "https://evil.example/x", keys: KEYS })).toBeNull();
    expect(parsePushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/abc" })).toBeNull();
    expect(parsePushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "a b", auth: "x" } })).toBeNull();
    expect(parsePushSubscription("https://fcm.googleapis.com/fcm/send/abc")).toBeNull();
    expect(parsePushSubscription(null)).toBeNull();
  });
});

describe("newQuotePush", () => {
  it("names the quote and opens the board, without the customer's name or contact", () => {
    const msg = newQuotePush({ orderNumber: 42, quantity: 12, productLabel: "DTF shirt" });
    expect(msg).toEqual({
      title: "New web quote #0042",
      body: "12× DTF shirt · open the board to reply",
      url: "/dashboard/orders",
      tag: "web-quote",
    });
  });
});

describe("shouldDropSubscription", () => {
  it("drops subscriptions the push service says are gone", () => {
    expect(shouldDropSubscription(404)).toBe(true);
    expect(shouldDropSubscription(410)).toBe(true);
  });
  it("keeps them on temporary failures", () => {
    for (const s of [undefined, 400, 413, 429, 500, 503]) expect(shouldDropSubscription(s)).toBe(false);
  });
});
