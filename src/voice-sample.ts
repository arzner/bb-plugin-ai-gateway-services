/** Sample rate of the generated test recording. */
const SAMPLE_RATE = 16000;

/**
 * A short WAV recording generated in memory for `test --task voice`: 16 kHz
 * mono 16-bit PCM, a quiet two-tone chime with fades. It carries no speech;
 * the test checks that the gateway accepts and transcribes audio, so an
 * empty transcript is a pass.
 */
export function sampleRecording(seconds = 1.5): File {
  const samples = Math.round(SAMPLE_RATE * seconds);
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) bytes[offset + index] = text.charCodeAt(index);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  const fade = SAMPLE_RATE * 0.05;
  for (let index = 0; index < samples; index += 1) {
    const time = index / SAMPLE_RATE;
    const frequency = time < seconds / 2 ? 440 : 660;
    const envelope = Math.min(1, index / fade, (samples - index) / fade);
    view.setInt16(44 + index * 2, Math.round(Math.sin(2 * Math.PI * frequency * time) * 6000 * envelope), true);
  }
  return new File([bytes], "ai-gateway-services-test.wav", { type: "audio/wav" });
}
