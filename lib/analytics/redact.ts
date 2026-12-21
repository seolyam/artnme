/**
 * Tracking links carry a private token (anyone with the link sees the order),
 * so analytics records them all as /track/[token]. Every other URL is kept.
 */
export function redactAnalyticsUrl(url: string): string {
  return url.replace(/\/track\/[^/?#]+/, "/track/[token]");
}
