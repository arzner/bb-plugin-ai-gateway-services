// End to end: 5-minute recordings in every browser format, built in memory
// from the packets of the real fixtures on a known schedule of pauses, are
// decoded, split and wrapped as WAV. Prints the time each format takes.

import { afterAll, describe, expect, it } from "vitest";
import { demuxAudio, encodeWav, planTranscription, splitRecording, type SplitRecording } from "../../src/audio";
import {
  buildFragmentedMp4,
  buildOgg,
  buildWav,
  buildWebm,
  concat,
  fixture,
  packetData,
  packetPools,
  pausedSchedule,
  pausesOf,
  scheduledPackets,
  speechLike,
} from "./helpers";

const DURATION = 300;
const SPEECH = pausedSchedule(DURATION, 41, 0.5);
const PAUSES = pausesOf(SPEECH, DURATION);

interface Case {
  name: string;
  build: () => { bytes: Uint8Array; mimeType: string };
  /** The recording follows SPEECH, so every cut must fall in one of PAUSES. */
  scheduled: boolean;
  /** Seconds the content may sit late or early (packet granularity, priming). */
  tolerance: number;
  /** Decoded length, when it is not DURATION. */
  expectedSeconds?: number;
}

const opusTrack = () => demuxAudio(fixture("chrome-159-opus.webm"));

const CASES: Case[] = [
  {
    name: "WebM/Opus (Chrome, Edge, Android)",
    scheduled: true,
    tolerance: 0.07,
    build: () => {
      const track = opusTrack();
      const packets = scheduledPackets(packetPools(packetData(track), 0.06), 0.06, SPEECH, DURATION);
      const bytes = buildWebm({ codecId: "A_OPUS", codecPrivate: track.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: packets });
      return { bytes, mimeType: "audio/webm;codecs=opus" };
    },
  },
  {
    name: "fragmented MP4/AAC (Safari)",
    scheduled: true,
    tolerance: 0.05,
    build: () => {
      const track = demuxAudio(fixture("aac-lc-48k-mono.m4a"));
      const frame = 1024 / 48000;
      const packets = scheduledPackets(packetPools(packetData(track), frame, -frame), frame, SPEECH, DURATION);
      const bytes = buildFragmentedMp4({ audioSpecificConfig: track.codecPrivate as Uint8Array, sampleRate: 48000, channels: 1, frames: packets });
      return { bytes, mimeType: "audio/mp4" };
    },
  },
  {
    name: "Ogg/Opus (Firefox)",
    scheduled: true,
    tolerance: 0.07,
    build: () => {
      const track = opusTrack();
      const packets = scheduledPackets(packetPools(packetData(track), 0.06), 0.06, SPEECH, DURATION);
      const tags = new TextEncoder().encode("OpusTags\x05\0\0\0tests\0\0\0\0");
      const bytes = buildOgg([track.codecPrivate as Uint8Array, tags, ...packets], { finalGranule: packets.length * 2880 });
      return { bytes, mimeType: "audio/ogg;codecs=opus" };
    },
  },
  {
    name: "WAV 48 kHz stereo 16-bit (CLI)",
    scheduled: true,
    tolerance: 0.01,
    build: () => {
      const mono = speechLike(48000, DURATION, SPEECH, 42);
      return { bytes: buildWav([mono, mono], { sampleRate: 48000, bits: 16 }), mimeType: "audio/wav" };
    },
  },
  {
    name: "WAV 16 kHz mono 16-bit (CLI)",
    scheduled: true,
    tolerance: 0.01,
    build: () => {
      const mono = speechLike(16000, DURATION, SPEECH, 43);
      return { bytes: buildWav([mono], { sampleRate: 16000, bits: 16 }), mimeType: "audio/wav" };
    },
  },
  {
    name: "WAV 16 kHz mono 16-bit, 12 minutes (CLI)",
    scheduled: false,
    tolerance: 0,
    expectedSeconds: 720,
    build: () => {
      // A 22 MiB file: decoding is trivial, so analysis and wrapping dominate.
      const samples = Int16Array.from({ length: 16000 * 720 }, (_, i) => (i % 400000 < 380000 ? Math.round(6000 * Math.sin(i / 7)) : 0));
      return { bytes: encodeWav(samples), mimeType: "audio/wav" };
    },
  },
  {
    name: "MP3 44.1 kHz stereo (CLI)",
    scheduled: false,
    tolerance: 0,
    // Encoder delay and padding of every repetition stay in: 50 x 6.034 s.
    expectedSeconds: 301.7,
    build: () => {
      // The 6 s fixture's frames 50 times over (its LAME tag frame once, at the start).
      const track = demuxAudio(fixture("mp3-44k-stereo.mp3"));
      return { bytes: concat(Array.from({ length: 50 }, () => packetData(track)).flat()), mimeType: "audio/mpeg" };
    },
  },
  {
    name: "Ogg/Vorbis 22.05 kHz stereo (CLI)",
    scheduled: false,
    tolerance: 0,
    // Only the last page carries a granule, 1.8 s short of the audio: too large a cut to be
    // encoder padding, so the audio is kept.
    expectedSeconds: 301.8,
    build: () => {
      const track = demuxAudio(fixture("vorbis-22k-stereo.ogg"));
      const headers = xiphHeaders(track.codecPrivate as Uint8Array);
      const packets = Array.from({ length: 50 }, () => packetData(track)).flat();
      const finalGranule = 50 * Math.round((track.exactDurationSeconds as number) * 22050);
      return { bytes: buildOgg([...headers, ...packets], { headerPackets: 3, finalGranule }), mimeType: "audio/ogg" };
    },
  },
];

function xiphHeaders(data: Uint8Array): Uint8Array[] {
  const a = data[1]!;
  const b = data[2]!;
  return [data.subarray(3, 3 + a), data.subarray(3 + a, 3 + a + b), data.subarray(3 + a + b)];
}

const timings: string[] = [];

afterAll(() => {
  // Straight to stdout: the default reporter hides console output of passing tests.
  process.stdout.write(["", "5-minute recording -> 16 kHz PCM -> WAV chunks", ...timings, ""].join("\n") + "\n");
});

describe("5-minute recordings, end to end", () => {
  for (const c of CASES) {
    it(`decodes and splits ${c.name}`, { timeout: 60_000 }, async () => {
      const { bytes, mimeType } = c.build();

      // How long the event loop is held, from planning through the first timer tick after the last WAV chunk.
      let longestStall = 0;
      let last = performance.now();
      let onTick: (() => void) | null = null;
      const ticker = setInterval(() => {
        const now = performance.now();
        longestStall = Math.max(longestStall, now - last);
        last = now;
        onTick?.();
        onTick = null;
      }, 1);
      const started = performance.now();
      let result: SplitRecording;
      let plan: Awaited<ReturnType<typeof planTranscription>>;
      try {
        plan = await planTranscription(bytes, { mimeType });
        result = await splitRecording(bytes, { mimeType });
        await new Promise<void>((resolve) => (onTick = resolve));
      } finally {
        clearInterval(ticker);
      }
      const elapsed = performance.now() - started;
      timings.push(
        `  ${c.name.padEnd(36)} ${(bytes.length / 1024).toFixed(0).padStart(6)} KiB  ${elapsed.toFixed(0).padStart(5)} ms  ` +
          `${result.chunks.length} chunks  longest event-loop stall ${longestStall.toFixed(0)} ms (planning to last chunk)`,
      );

      expect(plan).toMatchObject({ path: "chunked", canSplit: true });
      // Without granules on every page the Vorbis stream's length is unknown; its size decides.
      expect(plan.reason).toBe(c.name.includes("Vorbis") ? "large-file" : "long");
      expect(result.durationSeconds).toBeCloseTo(c.expectedSeconds ?? DURATION, 0);
      expect(result.chunks.length).toBeGreaterThanOrEqual(3);
      let covered = 0;
      for (const chunk of result.chunks) {
        expect(chunk.durationSeconds).toBeLessThanOrEqual(110);
        expect(chunk.startSeconds).toBeCloseTo(covered, 6);
        expect(chunk.wav.length).toBe(44 + Math.round(chunk.durationSeconds * 16000) * 2);
        covered += chunk.durationSeconds;
      }
      expect(covered).toBeCloseTo(result.durationSeconds, 6);
      if (c.scheduled) {
        for (const chunk of result.chunks.slice(0, -1)) {
          const cut = chunk.startSeconds + chunk.durationSeconds;
          const inPause = PAUSES.some(([start, end]) => cut > start - c.tolerance && cut < end + c.tolerance);
          expect(inPause, `cut at ${cut.toFixed(2)} s`).toBe(true);
          expect(chunk.cut).toBe("silence");
        }
      }
      // Generous bounds for slow CI machines; the printed timings are the real measure.
      expect(elapsed).toBeLessThan(20_000);
      expect(longestStall).toBeLessThan(100);
    });
  }

  it("keeps a 16 kHz WAV recording sample-exact through decoding and splitting", async () => {
    const samples = Int16Array.from({ length: 16000 * 130 }, (_, i) => Math.round(9000 * Math.sin(i / 9) * Math.sin(i / 40000)));
    const result = await splitRecording(encodeWav(samples));
    const joined = concat(result.chunks.map((chunk) => chunk.wav.subarray(44)));
    expect(Buffer.from(joined).equals(Buffer.from(samples.buffer))).toBe(true);
  });
});
