// Dictation is sent as plain 16 kHz mono WAV: every browser can make it with the
// Web Audio API, and Gemini accepts it, whatever format the browser recorded in.

export const DICTATION_SAMPLE_RATE = 16_000;
export const MAX_DICTATION_SECONDS = 60;
/** A full-length recording: 44-byte header + 2 bytes a sample (~1.9 MB). */
export const MAX_DICTATION_BYTES = 44 + MAX_DICTATION_SECONDS * DICTATION_SAMPLE_RATE * 2;

function writeAscii(view: DataView, at: number, text: string) {
  for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
}

/** 16-bit PCM mono WAV from samples in -1..1 (values outside are clamped). */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const view = new DataView(new ArrayBuffer(44 + dataBytes));
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per sample frame
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(view.buffer);
}

/** True when the bytes start with a RIFF/WAVE header. */
export function isWav(bytes: Uint8Array): boolean {
  if (bytes.length < 44) return false;
  const tag = (at: number) => String.fromCharCode(...bytes.slice(at, at + 4));
  return tag(0) === "RIFF" && tag(8) === "WAVE";
}
