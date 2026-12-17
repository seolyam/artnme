import { describe, expect, it } from "vitest";
import { installHint } from "./install-hint";

const UA = {
  iphoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
  iphoneChrome:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  // iPadOS asks for desktop sites, so it looks like a Mac; touch gives it away.
  ipadDesktop:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
  androidChrome:
    "Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidMessenger:
    "Mozilla/5.0 (Linux; Android 14; SM-A155F Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.81 Mobile Safari/537.36 [FB_IAB/Orca-Android;FBAV/489.0.0.53.109;]",
  iphoneFacebook:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22C152 [FBAN/FBIOS;FBAV/489.0.0.40.109;FBBV/1;FBDV/iPhone15,3;FBMD/iPhone;FBSN/iOS;FBSV/18.2;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/5]",
  instagram:
    "Mozilla/5.0 (Linux; Android 14; SM-A155F; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 360.0.0.30.109 Android",
  windowsChrome:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const base = { platform: "", maxTouchPoints: 0, standalone: false };

describe("installHint", () => {
  it("gives iPhone and iPad users the Add to Home Screen steps", () => {
    expect(installHint({ ...base, ua: UA.iphoneSafari, platform: "iPhone", maxTouchPoints: 5 })).toBe("ios");
    expect(installHint({ ...base, ua: UA.iphoneChrome, platform: "iPhone", maxTouchPoints: 5 })).toBe("ios");
    expect(installHint({ ...base, ua: UA.ipadDesktop, platform: "MacIntel", maxTouchPoints: 5 })).toBe("ios");
  });

  it("tells people inside Messenger, Facebook or Instagram to open a real browser", () => {
    expect(installHint({ ...base, ua: UA.androidMessenger, platform: "Linux armv8l", maxTouchPoints: 5 })).toBe(
      "in-app",
    );
    expect(installHint({ ...base, ua: UA.iphoneFacebook, platform: "iPhone", maxTouchPoints: 5 })).toBe("in-app");
    expect(installHint({ ...base, ua: UA.instagram, platform: "Linux armv8l", maxTouchPoints: 5 })).toBe("in-app");
  });

  it("leaves Android Chrome to its own install prompt, and desktops alone", () => {
    expect(installHint({ ...base, ua: UA.androidChrome, platform: "Linux armv8l", maxTouchPoints: 5 })).toBeNull();
    expect(installHint({ ...base, ua: UA.windowsChrome, platform: "Win32" })).toBeNull();
    // A Mac without touch is a Mac.
    expect(installHint({ ...base, ua: UA.ipadDesktop, platform: "MacIntel", maxTouchPoints: 0 })).toBeNull();
  });

  it("says nothing once the app is installed", () => {
    expect(installHint({ ua: UA.iphoneSafari, platform: "iPhone", maxTouchPoints: 5, standalone: true })).toBeNull();
  });
});
