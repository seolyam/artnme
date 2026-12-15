# Fitting room bodies

`public/try-on/body-male.bin` and `body-female.bin` are baked from
[Anny](https://github.com/naver/anny) 0.6.2 by `bake_anny_body.py` (how to run
it is at the top of the script). The app only reads the baked files.

- Anny's code and body model: Copyright (C) 2025 NAVER Corp., Apache License 2.0
  (`licenses/LICENSE-anny`). The baked files are derived from it.
- The mesh (topology `notoes`) is MakeHuman-derived, adapted by Anny from MPFB2,
  CC0 1.0 (`licenses/LICENSE-mpfb2.md`).
- Not used: Anny's optional `smplx` topology, which is for non-commercial use only.

Changed from Anny: arms posed straight out (T-pose), Y-up, six shapes per gender
at height 0/1 by weight -1/0.5/4 (weight extrapolated), quantized to 16 bits,
plus tables of height and mass.
