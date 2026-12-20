import { describe, expect, it } from "vitest";

import { interimRecordingAudio, sniffContainer, wavDurationSeconds } from "../src/recording.js";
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

describe("interim WAV validation", () => {
  it("rejects headers that disagree with the format or the file size", () => {
    const valid = wavWithWords(3, "x");
    expect(wavDurationSeconds(valid)).toBe(3);
    const rate = wavWithWords(3, "x");
    new DataView(rate.buffer).setUint32(28, 8000, true);
    expect(wavDurationSeconds(rate)).toBeNull();
    const block = wavWithWords(3, "x");
    new DataView(block.buffer).setUint16(32, 4, true);
    expect(wavDurationSeconds(block)).toBeNull();
    const shortSize = wavWithWords(3, "x");
    new DataView(shortSize.buffer).setUint32(40, 32000, true);
    expect(wavDurationSeconds(shortSize)).toBeNull();
    const truncated = wavWithWords(3, "x").subarray(0, 44 + 32000);
    expect(wavDurationSeconds(truncated)).toBeNull();
    const withList = new Uint8Array(valid.byteLength + 12);
    withList.set(valid);
    withList.set(new TextEncoder().encode("LIST"), valid.byteLength);
    new DataView(withList.buffer).setUint32(valid.byteLength + 4, 4, true);
    withList.set(new TextEncoder().encode("INFO"), valid.byteLength + 8);
    expect(wavDurationSeconds(withList)).toBe(3);
  });

  it("recognizes containers by their magic bytes", () => {
    expect(sniffContainer(wavWithWords(1, ""))).toBe("wav");
    expect(sniffContainer(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0]))).toBe("webm");
    expect(sniffContainer(new TextEncoder().encode("OggS\0\0"))).toBe("ogg");
    expect(sniffContainer(new TextEncoder().encode("\0\0\0\x20ftypM4A "))).toBe("mp4");
    expect(sniffContainer(new TextEncoder().encode("ID3\x04"))).toBe("mp3");
    expect(sniffContainer(new TextEncoder().encode("hello"))).toBeNull();
  });
});
