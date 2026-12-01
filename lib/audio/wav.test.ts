import { describe, expect, it } from "vitest";
import { encodeWav, isWav } from "./wav";

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.slice(at, at + n));

describe("encodeWav", () => {
  it("writes a 16-bit mono PCM header for the given rate", () => {
    const bytes = encodeWav(new Float32Array(10), 16_000);
    const v = new DataView(bytes.buffer);
    expect(ascii(bytes, 0, 4)).toBe("RIFF");
    expect(ascii(bytes, 8, 4)).toBe("WAVE");
    expect(v.getUint16(22, true)).toBe(1); // channels
    expect(v.getUint32(24, true)).toBe(16_000); // sample rate
    expect(v.getUint16(34, true)).toBe(16); // bits per sample
    expect(v.getUint32(40, true)).toBe(20); // data bytes
    expect(bytes.length).toBe(44 + 20);
  });

  it("clamps samples outside -1..1 instead of wrapping around", () => {
    const v = new DataView(encodeWav(new Float32Array([2, -2, 0]), 8000).buffer);
    expect(v.getInt16(44, true)).toBe(32767);
    expect(v.getInt16(46, true)).toBe(-32768);
    expect(v.getInt16(48, true)).toBe(0);
  });
});

describe("isWav", () => {
  it("accepts what encodeWav writes", () => expect(isWav(encodeWav(new Float32Array(4), 16_000))).toBe(true));
  it("rejects other files", () => expect(isWav(new TextEncoder().encode("not a wav file at all, no header here"))).toBe(false));
  it("rejects a file too short for a header", () => expect(isWav(new Uint8Array(10))).toBe(false));
});
