import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { STUDIO_ICONS, studioIconFontHref } from "./icons";

// Every Material Symbols name the 3D Studio renders: literal glyph text inside a
// material-symbols span, string literals inside one ({a ? "x" : "y"}), and icon="..." props.
function usedIcons(): Set<string> {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx$/.test(name) && !/\.test\./.test(name)) files.push(p);
    }
  };
  walk("app/customizer");
  walk("components/customizer");
  const used = new Set<string>();
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/material-symbols-outlined[^>]*>([\s\S]*?)<\/span>/g)) {
      const body = m[1].trim();
      if (/^[a-z0-9_]+$/.test(body)) used.add(body);
      for (const s of body.matchAll(/"([a-z0-9_]+)"/g)) used.add(s[1]);
    }
    for (const m of src.matchAll(/\bicon="([a-z0-9_]+)"/g)) used.add(m[1]);
  }
  return used;
}

describe("3D Studio icon font subset", () => {
  it("includes every icon the studio renders", () => {
    const used = usedIcons();
    expect(used.size).toBeGreaterThan(5);
    const missing = [...used].filter((n) => !STUDIO_ICONS.includes(n));
    expect(missing).toEqual([]);
  });

  it("lists names sorted, as Google Fonts' icon_names requires", () => {
    expect([...STUDIO_ICONS]).toEqual([...STUDIO_ICONS].sort());
    expect(studioIconFontHref()).toContain("icon_names=" + STUDIO_ICONS.join(","));
  });
});
