const LOST = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);

/** True when an error means the database connection itself is gone (as
 *  opposed to a query that failed on a healthy connection). Drizzle wraps
 *  driver errors in DrizzleQueryError with the original as `cause`. */
export function isConnectionLost(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === "object" && e !== null; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && LOST.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
