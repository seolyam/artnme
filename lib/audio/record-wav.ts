import { DICTATION_SAMPLE_RATE, MAX_DICTATION_SECONDS, encodeWav } from "./wav";

/**
 * Browser only. Turns whatever MediaRecorder produced (webm in Chrome, mp4 in
 * Safari) into 16 kHz mono WAV, cut at MAX_DICTATION_SECONDS.
 */
export async function recordingToWav(recording: Blob): Promise<Uint8Array> {
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(await recording.arrayBuffer());
    const seconds = Math.min(decoded.duration, MAX_DICTATION_SECONDS);
    const length = Math.max(1, Math.ceil(seconds * DICTATION_SAMPLE_RATE));
    // A one-channel destination mixes stereo down; the offline context resamples.
    const offline = new OfflineAudioContext(1, length, DICTATION_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    return encodeWav(rendered.getChannelData(0), DICTATION_SAMPLE_RATE);
  } finally {
    void context.close();
  }
}
