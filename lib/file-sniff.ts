// The browser's Content-Type is whatever the sender says it is. Uploads are
// checked against their first bytes, so an HTML page or script can't be
// stored on the shop's Cloudinary account labelled as an image.

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.slice(from, to));

const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif"]);

/** How much of a file to read for sniffMime: an SVG can start with a long prolog. */
export const SNIFF_BYTES = 4096;

/** The file's real type from its first bytes, for the formats the shop takes. */
export function sniffMime(b: Uint8Array): string | null {
  if (b[0] === 0x89 && ascii(b, 1, 4) === "PNG") return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "image/webp";
  if (ascii(b, 0, 5) === "%PDF-") return "application/pdf";
  if (ascii(b, 4, 8) === "ftyp" && HEIF_BRANDS.has(ascii(b, 8, 12))) return "image/heic";
  // SVG is text: a BOM, then any mix of XML prolog, comments and an SVG
  // doctype (Illustrator adds an internal [ ... ] subset, CorelDRAW a comment
  // after it), then <svg.
  let head = new TextDecoder().decode(b.slice(0, SNIFF_BYTES)).replace(/^\ufeff/, "").trimStart();
  const preamble = /^(<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg[^[>]*(\[[\s\S]*?\])?\s*>)\s*/i;
  for (let i = 0; i < 20 && preamble.test(head); i++) head = head.replace(preamble, "");
  return /^<svg[\s>]/i.test(head) ? "image/svg+xml" : null;
}

/**
 * SVG is a document that can carry scripts, and staff open uploads in a new
 * tab. Delivering it through Cloudinary's fl_sanitize strips scripts and
 * event handlers; every other file keeps its plain URL.
 */
export function sanitizedSvgUrl(url: string) {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return url;
  }
  if (!/\.svg$/i.test(path) || path.includes("/fl_sanitize/")) return url;
  return url.replace("/image/upload/", "/image/upload/fl_sanitize/");
}

/** True when the bytes are the kind of file the browser said they are. */
export function bytesMatchType(b: Uint8Array, claimed: string): boolean {
  const real = sniffMime(b);
  if (!real) return false;
  const norm = (t: string) => t.toLowerCase().replace("image/jpg", "image/jpeg").replace("image/heif", "image/heic");
  return norm(real) === norm(claimed);
}
