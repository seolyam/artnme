/**
 * Which install help a phone needs, when the browser can't offer its own
 * install button. Android Chrome fires beforeinstallprompt, so it needs none.
 *
 * - "in-app": Messenger, Facebook or Instagram's built-in browser. They can't
 *   install apps, and staff often open shared links there first.
 * - "ios": Safari (and every iOS browser) only installs through
 *   Share → Add to Home Screen, which a page can't trigger.
 */
export type InstallHint = "ios" | "in-app";

export function installHint(env: {
  ua: string;
  platform: string;
  maxTouchPoints: number;
  standalone: boolean;
}): InstallHint | null {
  if (env.standalone) return null;
  if (/FBAN|FBAV|FB_IAB|Messenger|Instagram|Line\//i.test(env.ua)) return "in-app";
  // iPadOS reports itself as a Mac; only the touch screen tells them apart.
  const ios = /iPhone|iPad|iPod/.test(env.ua) || (env.platform === "MacIntel" && env.maxTouchPoints > 1);
  return ios ? "ios" : null;
}
