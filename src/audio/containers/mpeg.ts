// Raw MPEG audio streams: MP3 files and ADTS AAC files.
//
// The @ts-audio frame readers handle ID3 tags, junk and the Xing/LAME tag,
// but return every frame at once; they only read the start of the file here,
// to learn the stream's format and where its first audio frame is. Frames are
// then walked lazily with the same header parsers, resynchronising on junk.

import { parseAdtsHeader, readAdtsFrames } from "@ts-audio/aac";
import { id3v2Length } from "@ts-audio/core";
import { mp3Trim, parseMp3Header, readMp3Frames } from "@ts-audio/mp3";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { AAC_SAMPLE_RATES, type DemuxedTrack, type PacketStep } from "../track";

/** Bytes after the ID3 tag that are enough to find the format and the first frames. */
const PROBE_BYTES = 64 * 1024;
/** Report progress to the consumer after scanning this many bytes of junk. */
const RESYNC_PROGRESS_BYTES = 64 * 1024;

function probe(bytes: Uint8Array): Uint8Array {
  let tag = 0;
  try {
    tag = id3v2Length(bytes, 0);
  } catch {
    tag = 0;
  }
  return bytes.subarray(0, Math.min(bytes.length, tag + PROBE_BYTES));
}

/**
 * Frames from `start` on: a frame counts when `frameAt` accepts it; after junk,
 * a candidate counts only when the frame after it is accepted too (or the file
 * ends with it).
 */
function* walkFrames(
  bytes: Uint8Array,
  start: number,
  frameAt: (pos: number) => number,
): Generator<{ pos: number; length: number } | null, void, undefined> {
  let pos = start;
  let scanned = 0;
  let synced = true;
  while (pos < bytes.length) {
    const length = frameAt(pos);
    if (length > 0 && pos + length <= bytes.length) {
      const next = pos + length;
      if (synced || next === bytes.length || frameAt(next) > 0) {
        synced = true;
        yield { pos, length };
        pos = next;
        continue;
      }
    }
    synced = false;
    pos++;
    if (++scanned % RESYNC_PROGRESS_BYTES === 0) yield null;
  }
}

export function demuxMp3(bytes: Uint8Array): DemuxedTrack {
  let read: ReturnType<typeof readMp3Frames>;
  try {
    read = readMp3Frames(probe(bytes));
  } catch (error) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a readable MP3 file.", { cause: error });
  }
  const { frames, header, info } = read;
  if (header.layer !== 3) throw unsupportedCodec(`MPEG audio layer ${header.layer} is not supported; use MP3.`);
  const first = frames[0];
  if (!first) throw corrupt("The MP3 file has no audio frames.");
  const start = first.byteOffset - bytes.byteOffset;
  const { sampleRate, version } = header;
  const skip = mp3Trim(info, Number.MAX_SAFE_INTEGER).skip;
  const frameAt = (pos: number) => {
    const h = parseMp3Header(bytes, pos);
    return h && h.layer === 3 && h.sampleRate === sampleRate && h.version === version ? h.frameLength : 0;
  };
  const track: DemuxedTrack = {
    container: "mp3",
    codec: "mp3",
    sampleRate,
    channels: header.channels,
    *packets() {
      let samples = 0;
      for (const frame of walkFrames(bytes, start, frameAt)) {
        if (frame === null) {
          yield null;
          continue;
        }
        const h = parseMp3Header(bytes, frame.pos)!;
        samples += h.samples;
        yield { data: bytes.subarray(frame.pos, frame.pos + frame.length), time: null, seconds: h.samples / sampleRate };
      }
      // The LAME tag's padding is only known to apply once the frame count is.
      if (info?.hasGapless) track.exactDurationSeconds = mp3Trim(info, samples).length / sampleRate;
    },
    trimStartSeconds: skip / sampleRate,
    leadSeconds: 0,
    headerDurationSeconds: null,
    exactIsPadding: true,
  };
  return track;
}

export function demuxAdts(bytes: Uint8Array): DemuxedTrack {
  let read: ReturnType<typeof readAdtsFrames>;
  try {
    read = readAdtsFrames(probe(bytes));
  } catch (error) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a readable AAC (ADTS) file.", {
      cause: error,
    });
  }
  const { frames, header } = read;
  const sampleRate = AAC_SAMPLE_RATES[header.samplingFrequencyIndex];
  if (!sampleRate) throw corrupt("The AAC stream has an invalid sample rate.");
  const first = frames[0];
  if (!first) throw corrupt("The AAC file has no audio frames.");
  const start = first.byteOffset - bytes.byteOffset;
  const objectType = header.profile + 1;
  const channels = header.channelConfiguration || 2;
  // AudioSpecificConfig: 5 bits object type, 4 bits rate index, 4 bits channel configuration.
  const config = Uint8Array.of(
    (objectType << 3) | (header.samplingFrequencyIndex >> 1),
    ((header.samplingFrequencyIndex & 1) << 7) | (header.channelConfiguration << 3),
  );
  const frameAt = (pos: number) => {
    const h = parseAdtsHeader(bytes, pos);
    return h && h.samplingFrequencyIndex === header.samplingFrequencyIndex && h.profile === header.profile && h.frameLength > 7
      ? h.frameLength
      : 0;
  };
  return {
    container: "adts",
    codec: "aac",
    sampleRate,
    channels,
    codecPrivate: config,
    *packets(): Generator<PacketStep, void, undefined> {
      for (const frame of walkFrames(bytes, start, frameAt)) {
        if (frame === null) {
          yield null;
          continue;
        }
        const h = parseAdtsHeader(bytes, frame.pos)!;
        yield {
          data: bytes.subarray(frame.pos, frame.pos + frame.length),
          time: null,
          seconds: (1024 * (h.numberOfRawDataBlocksInFrame + 1)) / sampleRate,
        };
      }
    },
    trimStartSeconds: 0,
    leadSeconds: 0,
    headerDurationSeconds: null,
  };
}
