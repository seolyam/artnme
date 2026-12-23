import * as fc from "fast-check";
import { expect, it } from "vitest";
import { encodeWav, isWav } from "./audio/wav";
import { clampBrief } from "./customizer/brief";
import { PRINT_COLORS } from "./customizer/colors";
import { SHIRT_TEMPLATES } from "./customizer/templates";

it("whatever the model answers, a shirt gets its template's fields only, within their limits, none blank unless optional", async () => {
  const keys = [...new Set(SHIRT_TEMPLATES.flatMap((t) => t.fields.map((f) => f.key))), "secret", "__proto__"];
  const answer = fc.record({
    templateId: fc.oneof(fc.constantFrom(...SHIRT_TEMPLATES.map((t) => t.id)), fc.string()),
    values: fc.array(fc.record({ key: fc.constantFrom(...keys), value: fc.string({ maxLength: 80 }) }), { maxLength: 10 }),
    shirtColor: fc.oneof(fc.constantFrom(...PRINT_COLORS.map((c) => c.name)), fc.string()),
    reason: fc.string({ maxLength: 400 }),
  });
  await fc.assert(
    fc.property(answer, (a) => {
      const r = clampBrief(a);
      expect(Object.keys(r.values).sort()).toEqual(r.template.fields.map((f) => f.key).sort());
      for (const f of r.template.fields) {
        expect(r.values[f.key].length).toBeLessThanOrEqual(f.maxLength);
        if (f.hint !== "Optional") expect(r.values[f.key]).not.toBe("");
        if (f.numeric) expect(r.values[f.key]).toMatch(/^\d*$/);
      }
      expect(r.shirtColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(r.reason.length).toBeLessThanOrEqual(140);
    }),
    { numRuns: 1000 },
  );
});

it("a WAV's header always states its real size, and every sample is in range", async () => {
  await fc.assert(
    fc.property(fc.float32Array({ maxLength: 300 }), fc.integer({ min: 1, max: 96_000 }), (samples, rate) => {
      const wav = encodeWav(samples, rate);
      const view = new DataView(wav.buffer);
      expect(isWav(wav)).toBe(true);
      expect([view.getUint32(4, true) + 8, view.getUint32(40, true) + 44, view.getUint32(24, true)]).toEqual([wav.length, wav.length, rate]);
      samples.forEach((s, i) => {
        const got = view.getInt16(44 + i * 2, true);
        if (s >= 1) expect(got).toBe(32767);
        else if (s <= -1) expect(got).toBe(-32768);
        else if (!Number.isNaN(s)) expect(Math.abs(got - s * 32768)).toBeLessThanOrEqual(2);
      });
    }),
  );
});
