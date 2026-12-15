# three-drape (vendored)

NeDO cloth solver for Three.js on WebGPU, used by the 3D Studio fitting room.

- Source: https://github.com/serdarozturk/three-drape
- Commit: 682ba9aa1f15a6a4fd73a3331c966fac496c8fb4 (2026-12-12)
- License: Apache-2.0 (see LICENSE and NOTICE). Derived from NeDO (https://github.com/zhojyu/nedo), Apache-2.0.
- Copied: `src/` unchanged, plus `webgpu.d.ts` (type reference added here).
- Assets from the same commit: `public/try-on/nedo-48.bin` (the 48-wide network, trained with NeDO's code)
  and `public/try-on/xbot.glb` (Xbot, from the three.js examples, MIT).

Not on npm, so it is vendored at a pinned commit. To update, copy `src/` from a newer commit and re-run
`npx tsc --noEmit` and the fitting room on a real phone.
