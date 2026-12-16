/**
 * The Material Symbols the 3D Studio renders. The font is requested subset to these
 * names only: about 4 KB of woff2 instead of the full 1.2 MB icon font.
 * Adding an icon to a studio component? Add its name here (kept sorted); the test
 * in icons.test.ts fails if one is missing, since a missing name shows as plain text.
 */
export const STUDIO_ICONS: readonly string[] = [
  "360",
  "add",
  "add_photo_alternate",
  "arrow_back",
  "arrow_downward",
  "arrow_forward",
  "arrow_upward",
  "center_focus_strong",
  "delete",
  "download",
  "flip",
  "layers",
  "link",
  "link_off",
  "north",
  "palette",
  "progress_activity",
  "restart_alt",
  "south",
  "visibility",
  "visibility_off",
];

export function studioIconFontHref(): string {
  return (
    "https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@24,400,0,0" +
    "&icon_names=" +
    STUDIO_ICONS.join(",") +
    "&display=block"
  );
}
