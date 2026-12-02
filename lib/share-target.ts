/** Longest shared text the new order page takes (the AI reader keeps less anyway). */
export const MAX_SHARED_CHARS = 8000;

/** The page's search params; only title, text and url are read. */
type ShareParams = { title?: unknown; text?: unknown; url?: unknown } & Record<string, unknown>;

/**
 * Text another app shared into the installed staff app (manifest share_target
 * opens /dashboard/orders/new?title=&text=&url=). Parts that another part
 * already contains are dropped: apps often repeat the title or link inside
 * the text.
 */
export function sharedText(params: ShareParams): string {
  const parts = [params.title, params.text, params.url]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  const kept = parts.filter((p, i) => !parts.some((other, j) => j !== i && other.length > p.length && other.includes(p)));
  const unique = kept.filter((p, i) => kept.indexOf(p) === i);
  return unique.join("\n").slice(0, MAX_SHARED_CHARS);
}
