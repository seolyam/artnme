import { describe, expect, it } from "vitest";
import { isConnectionLost } from "./db-connection-errors";

describe("isConnectionLost", () => {
  it("recognises postgres.js and socket errors that mean the connection is gone", () => {
    for (const code of ["CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECTION_ENDED", "CONNECT_TIMEOUT", "ECONNRESET", "EPIPE", "ETIMEDOUT"]) {
      expect(isConnectionLost(Object.assign(new Error("x"), { code }))).toBe(true);
    }
  });

  it("looks through Drizzle's wrapper, which keeps the driver error as cause", () => {
    const driver = Object.assign(new Error("closed"), { code: "CONNECTION_CLOSED" });
    const wrapped = Object.assign(new Error("Failed query: select 1"), { cause: driver });
    expect(isConnectionLost(wrapped)).toBe(true);
  });

  it("treats query errors (the connection is fine) as not lost", () => {
    expect(isConnectionLost(Object.assign(new Error("dup"), { code: "23505" }))).toBe(false);
    expect(isConnectionLost(new Error("app error"))).toBe(false);
    expect(isConnectionLost("nope")).toBe(false);
  });
});
