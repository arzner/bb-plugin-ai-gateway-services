// Recordings the live check sends through `bb voice transcribe`: the real
// MediaRecorder and encoder fixtures of tests/fixtures (short, about 6 s),
// and 5-minute recordings in every supported format, built in memory from
// the fixtures' packets on a known schedule of pauses (the same builders as
// tests/audio/pipeline.test.ts), so the report can check where cuts land.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { decodeAudio, demuxAudio } from "../../src/audio/index.js";
import {
  buildFragmentedMp4,
  buildOgg,
  buildProgressiveMp4,
  buildWav,
  buildWebm,
  concat,
  fixture,
  packetData,
  packetPools,
  pausedSchedule,
  pausesOf,
  referenceLevels,
  scheduledPackets,
  speechLike,
} from "../../tests/audio/helpers.js";

export interface Recording {
  id: string;
  label: string;
  /** File name on disk (the CLI uploads it under this name). */
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  long: boolean;
  /** Playable length the gateway should see, or `null` when the recording must be refused. */
  seconds: number | null;
  /** Long recordings that follow the pause schedule: every cut must fall in one of these. */
  pauses: Array<[number, number]> | null;
  /** Seconds a cut may sit outside a pause (packet granularity, priming). */
  tolerance: number;
  /** The plugin must refuse this recording with a message matching this. */
  refusal?: RegExp;
}

/** Length of the long recordings' pause schedule. */
const LONG_SECONDS = 300;

/** The ~6 s fixtures, as BB's clients label them. */
export function shortRecordings(): Recording[] {
  const levels = referenceLevels().files;
  const fromFixture = (id: string, label: string, name: string, mimeType: string): Recording => ({
    id,
    label,
    name,
    mimeType,
    bytes: fixture(name),
    long: false,
    seconds: levels[name]!.durationSeconds,
    pauses: null,
    tolerance: 0,
  });
  return [
    fromFixture("short-webm-opus", "WebM/Opus (Chrome, Edge, Android)", "chrome-159-opus.webm", "audio/webm;codecs=opus"),
    fromFixture("short-webm-pcm", "WebM/PCM (Chrome)", "chrome-159-pcm.webm", "audio/webm;codecs=pcm"),
    fromFixture("short-mp4-opus", "fragmented MP4/Opus (Chrome)", "chrome-159-opus-fragmented.mp4", "audio/mp4;codecs=opus"),
    fromFixture("short-ogg-opus", "Ogg/Opus (Firefox)", "opus-48k-mono.ogg", "audio/ogg;codecs=opus"),
    fromFixture("short-mp4-aac", "fragmented MP4/AAC (Safari)", "aac-lc-48k-mono-fragmented.mp4", "audio/mp4"),
    fromFixture("short-m4a-aac", "M4A/AAC", "aac-lc-48k-mono.m4a", "audio/x-m4a"),
    fromFixture("short-adts-aac", "ADTS AAC", "aac-lc-44k-mono.aac", "audio/aac"),
    fromFixture("short-mp3", "MP3", "mp3-44k-stereo.mp3", "audio/mpeg"),
    {
      id: "short-wav",
      label: "WAV 16 kHz mono (CLI)",
      name: "speech-like-16k.wav",
      mimeType: "audio/wav",
      bytes: buildWav([speechLike(16000, 6, [[0.4, 2.0], [2.6, 4.4], [5.0, 5.6]], 7)], { sampleRate: 16000, bits: 16 }),
      long: false,
      seconds: 6,
      pauses: null,
      tolerance: 0,
    },
    {
      id: "short-ogg-vorbis",
      label: "Ogg/Vorbis (not decodable: refused)",
      name: "vorbis-22k-stereo.ogg",
      mimeType: "audio/ogg",
      bytes: fixture("vorbis-22k-stereo.ogg"),
      long: false,
      seconds: null,
      pauses: null,
      tolerance: 0,
      refusal: /vorbis/iu,
    },
  ];
}

const SPEECH = pausedSchedule(LONG_SECONDS, 41, 0.5);
const PAUSES = pausesOf(SPEECH, LONG_SECONDS);

/** 5-minute recordings in every format the plugin splits. `only` limits them to these ids. */
export async function longRecordings(only?: ReadonlySet<string>): Promise<Recording[]> {
  const builders: Array<{ id: string; label: string; name: string; mimeType: string; scheduled: boolean; tolerance: number; build: () => Uint8Array }> = [
    {
      id: "long-webm-opus",
      label: "WebM/Opus (Chrome, Edge, Android)",
      name: "long-opus.webm",
      mimeType: "audio/webm;codecs=opus",
      scheduled: true,
      tolerance: 0.07,
      build: () => {
        const track = demuxAudio(fixture("chrome-159-opus.webm"));
        const packets = scheduledPackets(packetPools(packetData(track), 0.06), 0.06, SPEECH, LONG_SECONDS);
        return buildWebm({ codecId: "A_OPUS", codecPrivate: track.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: packets });
      },
    },
    {
      id: "long-ogg-opus",
      label: "Ogg/Opus (Firefox)",
      name: "long-opus.ogg",
      mimeType: "audio/ogg;codecs=opus",
      scheduled: true,
      tolerance: 0.07,
      build: () => {
        const track = demuxAudio(fixture("chrome-159-opus.webm"));
        const packets = scheduledPackets(packetPools(packetData(track), 0.06), 0.06, SPEECH, LONG_SECONDS);
        const tags = new TextEncoder().encode("OpusTags\x05\0\0\0tests\0\0\0\0");
        return buildOgg([track.codecPrivate as Uint8Array, tags, ...packets], { finalGranule: packets.length * 2880 });
      },
    },
    {
      id: "long-mp4-aac",
      label: "fragmented MP4/AAC (Safari)",
      name: "long-aac.mp4",
      mimeType: "audio/mp4",
      scheduled: true,
      tolerance: 0.05,
      build: () => {
        const track = demuxAudio(fixture("aac-lc-48k-mono.m4a"));
        const frame = 1024 / 48000;
        const packets = scheduledPackets(packetPools(packetData(track), frame, -frame), frame, SPEECH, LONG_SECONDS);
        return buildFragmentedMp4({ audioSpecificConfig: track.codecPrivate as Uint8Array, sampleRate: 48000, channels: 1, frames: packets });
      },
    },
    {
      id: "long-m4a-aac",
      label: "M4A/AAC (progressive)",
      name: "long-aac.m4a",
      mimeType: "audio/x-m4a",
      scheduled: true,
      tolerance: 0.05,
      build: () => {
        const track = demuxAudio(fixture("aac-lc-48k-mono.m4a"));
        const frame = 1024 / 48000;
        const packets = scheduledPackets(packetPools(packetData(track), frame, -frame), frame, SPEECH, LONG_SECONDS);
        return buildProgressiveMp4({ audioSpecificConfig: track.codecPrivate as Uint8Array, sampleRate: 48000, channels: 1, frames: packets });
      },
    },
    {
      id: "long-wav",
      label: "WAV 16 kHz mono (CLI)",
      name: "long-16k.wav",
      mimeType: "audio/wav",
      scheduled: true,
      tolerance: 0.01,
      build: () => buildWav([speechLike(16000, LONG_SECONDS, SPEECH, 43)], { sampleRate: 16000, bits: 16 }),
    },
    {
      id: "long-mp3",
      label: "MP3 (the fixture 50 times)",
      name: "long.mp3",
      mimeType: "audio/mpeg",
      scheduled: false,
      tolerance: 0,
      // Its LAME tag frame once, at the start; encoder delay and padding of every repetition stay in.
      build: () => concat(Array.from({ length: 50 }, () => packetData(demuxAudio(fixture("mp3-44k-stereo.mp3")))).flat()),
    },
    {
      id: "long-adts-aac",
      label: "ADTS AAC (the fixture 50 times)",
      name: "long.aac",
      mimeType: "audio/aac",
      scheduled: false,
      tolerance: 0,
      // ADTS frames carry their own headers, so the file repeated is a valid stream.
      build: () => concat(Array.from({ length: 50 }, () => fixture("aac-lc-44k-mono.aac"))),
    },
  ];
  const recordings: Recording[] = [];
  for (const builder of builders) {
    if (only !== undefined && !only.has(builder.id)) continue;
    const bytes = builder.build();
    // The playable length, as the gateway decodes it: Opus pre-skip and AAC priming shorten the
    // schedule by a few packets, repeated fixtures keep each repetition's priming and padding.
    const { durationSeconds: seconds } = await decodeAudio(bytes, { mimeType: builder.mimeType });
    recordings.push({
      id: builder.id,
      label: builder.label,
      name: builder.name,
      mimeType: builder.mimeType,
      bytes,
      long: true,
      seconds,
      pauses: builder.scheduled ? PAUSES : null,
      tolerance: builder.tolerance,
    });
  }
  return recordings;
}

/** Write a recording into `dir`; returns its path. */
export function writeRecording(dir: string, recording: Recording): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, recording.name);
  writeFileSync(path, recording.bytes);
  return path;
}

export interface TranscriptPart {
  name: string;
  seconds: number;
}

/** The mock gateway's replies in a transcript, in order: `[chunk-001.wav 94.80s] [chunk-002.wav 90.75s]`. */
export function parseTranscript(text: string): TranscriptPart[] | null {
  const parts: TranscriptPart[] = [];
  const rest = text.replace(/\[([^\]\s]+) (\d+(?:\.\d+)?)s\]/gu, (_, name: string, seconds: string) => {
    parts.push({ name, seconds: Number(seconds) });
    return "";
  });
  return rest.trim() === "" && parts.length > 0 ? parts : null;
}

export interface ChunkCheck {
  ok: boolean;
  problems: string[];
  /** Chunk lengths in order. */
  chunks: number[];
  /** Cut positions (seconds from the start). */
  cuts: number[];
}

/**
 * A transcript of a split recording must list `chunk-001.wav` ... in order,
 * each at most 110 s, together covering the recording, with every cut in a
 * pause when the schedule is known.
 */
export function checkChunks(recording: Recording, parts: TranscriptPart[]): ChunkCheck {
  const problems: string[] = [];
  const chunks = parts.map((part) => part.seconds);
  const cuts: number[] = [];
  let covered = 0;
  parts.forEach((part, index) => {
    const expected = `chunk-${String(index + 1).padStart(3, "0")}.wav`;
    if (part.name !== expected) problems.push(`part ${index + 1} is ${part.name}, expected ${expected}`);
    if (part.seconds > 110) problems.push(`${part.name} is ${part.seconds.toFixed(2)} s (over 110 s)`);
    covered += part.seconds;
    if (index < parts.length - 1) cuts.push(covered);
  });
  if (recording.seconds !== null && Math.abs(covered - recording.seconds) > 0.05) {
    problems.push(`chunks cover ${covered.toFixed(2)} s of ${recording.seconds.toFixed(2)} s`);
  }
  if (parts.length < 3) problems.push(`only ${parts.length} chunk(s) for ${recording.seconds?.toFixed(0)} s`);
  if (recording.pauses !== null) {
    for (const cut of cuts) {
      // Chunk lengths are rounded to 0.01 s in the transcript.
      const slack = recording.tolerance + 0.01 * cuts.length;
      if (!recording.pauses.some(([start, end]) => cut > start - slack && cut < end + slack)) {
        problems.push(`cut at ${cut.toFixed(2)} s is not in a pause`);
      }
    }
  }
  return { ok: problems.length === 0, problems, chunks, cuts };
}
