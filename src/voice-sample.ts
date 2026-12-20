import { encodeWav, PCM_SAMPLE_RATE } from "./audio/index.js";

/**
 * A short WAV recording generated in memory for `test --task voice`: 16 kHz
 * mono 16-bit PCM, a quiet two-tone chime with fades. It carries no speech;
 * the test checks that the gateway accepts and transcribes audio, so an
 * empty transcript is a pass.
 */
export function sampleRecording(seconds = 1.5): File {
  const count = Math.round(PCM_SAMPLE_RATE * seconds);
  const fade = PCM_SAMPLE_RATE * 0.05;
  const samples = new Int16Array(count);
  for (let index = 0; index < count; index += 1) {
    const time = index / PCM_SAMPLE_RATE;
    const frequency = time < seconds / 2 ? 440 : 660;
    const envelope = Math.min(1, index / fade, (count - index) / fade);
    samples[index] = Math.round(Math.sin(2 * Math.PI * frequency * time) * 6000 * envelope);
  }
  return new File([encodeWav(samples) as Uint8Array<ArrayBuffer>], "ai-gateway-services-test.wav", { type: "audio/wav" });
}
