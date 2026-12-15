import type { DesignAsset } from "@/components/customizer/CustomizerProvider";
import { createTextTexture } from "@/components/customizer/Shirt";
import { loadStudioFont } from "@/lib/customizer/fonts";
import { neckCutouts, printRect, textureSize } from "@/lib/customizer/try-on/print-layout";
import type { ShirtPattern } from "@/lib/customizer/try-on/shirt-pattern";

/** Width of the ribbed collar band, metres. */
const COLLAR = 0.014;

/**
 * The fitting room shirt's texture: the blank's color with every visible print
 * on it, a collar band, and the neck opening cut out (alpha 0; the material
 * discards it). Browser only.
 */
export async function drawPrintCanvas(
  assets: DesignAsset[],
  shirtColor: string,
  pattern: Pick<ShirtPattern, "top" | "hem" | "sleeve" | "neck">,
): Promise<HTMLCanvasElement> {
  const size = textureSize(pattern);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = shirtColor;
  ctx.fillRect(0, 0, size.width, size.height);

  const visible = assets.filter((a) => a.visible);
  const sources = await Promise.all(visible.map(sourceOf));
  visible.forEach((asset, i) => {
    const source = sources[i];
    if (!source) return;
    const r = printRect(asset, pattern, size);
    ctx.save();
    ctx.translate(r.cx, r.cy);
    ctx.rotate(r.rotation);
    if (r.mirror) ctx.scale(-1, 1);
    // Stretched to its box, as the studio's decals are.
    ctx.drawImage(source, -r.w / 2, -r.h / 2, r.w, r.h);
    ctx.restore();
  });

  const band = (COLLAR * size.width) / 2 / (2 * pattern.sleeve);
  for (const neck of neckCutouts(pattern, size)) {
    // The collar: a slightly darker band of the blank's own color around the opening.
    ctx.fillStyle = shirtColor;
    ctx.beginPath();
    ctx.ellipse(neck.cx, neck.cy, neck.rx + band, neck.ry + band, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(0, 0, 0, 0.18)";
    ctx.fill();
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000"; // opaque: destination-out removes as much alpha as the fill has
    ctx.beginPath();
    ctx.ellipse(neck.cx, neck.cy, neck.rx, neck.ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  return canvas;
}

async function sourceOf(asset: DesignAsset): Promise<CanvasImageSource | null> {
  if (asset.kind === "text") {
    if (!asset.text) return null;
    const font = asset.fontFamily ?? "Inter";
    await loadStudioFont(font);
    const texture = createTextTexture(asset.text, asset.textColor ?? "#D32F2F", false, font);
    const image = texture.image as HTMLCanvasElement;
    texture.dispose();
    return image;
  }
  if (!asset.url) return null;
  const image = new Image();
  image.src = asset.url;
  try {
    await image.decode();
    return image;
  } catch {
    return null;
  }
}
