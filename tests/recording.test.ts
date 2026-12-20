import { describe, expect, it } from "vitest";

import { interimRecordingAudio, wavDurationSeconds } from "../src/recording.js";
import { Transcriber } from "../src/transcribe.js";
import { sampleRecording } from "../src/voice-sample.js";
import { fakeRecording, wavWithWords } from "./helpers/fake-omniroute.js";

describe("interim recording audio", () => {
  it("reads the duration of WAV files from their header", async () => {
    expect(wavDurationSeconds(wavWithWords(2, "x"))).toBe(2);
    expect(wavDurationSeconds(new Uint8Array(await sampleRecording().arrayBuffer()))).toBe(1.5);
    const streaming = wavWithWords(1, "x");
    new DataView(streaming.buffer).setUint32(40, 0xffffffff, true);
    expect(wavDurationSeconds(streaming)).toBe(1);
    expect(wavDurationSeconds(new TextEncoder().encode("not a wav file"))).toBeNull();
  });

  it("sends short WAV recordings whole and refuses everything it cannot read", async () => {
    expect(interimRecordingAudio.plan(wavWithWords(30, "x"), "audio/wav")).toMatchObject({
      path: "unsupported",
      durationSeconds: 30,
      canSplit: false,
    });
    const transcriber = new Transcriber({ audio: interimRecordingAudio });
    const target = { baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-x", voiceModel: "codex/transcribe", maxConcurrency: 2 };
    await expect(
      transcriber.transcribe(target, fakeRecording(10, "x"), { signal: new AbortController().signal }),
    ).rejects.toThrow("AI Gateway Services cannot read this recording (this build cannot decode recordings yet)");
  });
});
