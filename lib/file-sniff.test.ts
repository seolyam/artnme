import { describe, expect, it } from "vitest";
import { sniffMime, bytesMatchType, sanitizedSvgUrl } from "./file-sniff";

const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));

describe("sniffMime", () => {
  it("knows the formats the shop accepts by their first bytes", () => {
    expect(sniffMime(bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffMime(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMime(bytes("GIF89a"))).toBe("image/gif");
    expect(sniffMime(bytes("RIFF", [0, 0, 0, 0], "WEBP"))).toBe("image/webp");
    expect(sniffMime(bytes("%PDF-1.7"))).toBe("application/pdf");
    expect(sniffMime(bytes([0, 0, 0, 0x18], "ftypheic"))).toBe("image/heic");
    expect(sniffMime(bytes('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe("image/svg+xml");
    // UTF-8 byte order mark, then whitespace.
    expect(sniffMime(bytes([0xef, 0xbb, 0xbf], " <svg viewBox='0 0 1 1'></svg>"))).toBe("image/svg+xml");
  });

  it("reads SVGs from design tools with a doctype, comments and an entity subset", () => {
    const corel = '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<!-- Creator: CorelDRAW -->\n<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    const illustrator = '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [\n<!ENTITY ns_svg "http://www.w3.org/2000/svg">\n]>\n<svg version="1.1"></svg>';
    expect(sniffMime(bytes(corel))).toBe("image/svg+xml");
    expect(sniffMime(bytes(illustrator))).toBe("image/svg+xml");
  });

  it("doesn't recognise HTML or scripts", () => {
    expect(sniffMime(bytes("<!doctype html><script>alert(1)</script>"))).toBeNull();
    expect(sniffMime(bytes("MZ"))).toBeNull();
  });
});

describe("sanitizedSvgUrl", () => {
  it("serves SVG uploads through Cloudinary's sanitizer", () => {
    expect(sanitizedSvgUrl("https://res.cloudinary.com/shop/image/upload/v1/quotes/logo.svg")).toBe(
      "https://res.cloudinary.com/shop/image/upload/fl_sanitize/v1/quotes/logo.svg",
    );
  });

  it("doesn't add the flag twice (older rows and new ones go through it)", () => {
    const once = "https://res.cloudinary.com/shop/image/upload/fl_sanitize/v1/quotes/logo.svg";
    expect(sanitizedSvgUrl(once)).toBe(once);
  });

  it("leaves other files alone", () => {
    const png = "https://res.cloudinary.com/shop/image/upload/v1/quotes/logo.png";
    expect(sanitizedSvgUrl(png)).toBe(png);
  });
});

describe("bytesMatchType", () => {
  it("accepts a file whose bytes match the type the browser claimed", () => {
    expect(bytesMatchType(bytes([0xff, 0xd8, 0xff, 0xdb]), "image/jpeg")).toBe(true);
    expect(bytesMatchType(bytes([0xff, 0xd8, 0xff, 0xdb]), "image/jpg")).toBe(true);
    expect(bytesMatchType(bytes([0, 0, 0, 0x18], "ftypmif1"), "image/heif")).toBe(true);
  });

  it("refuses HTML dressed up as a PNG", () => {
    expect(bytesMatchType(bytes("<html><body>login here</body></html>"), "image/png")).toBe(false);
  });
});
