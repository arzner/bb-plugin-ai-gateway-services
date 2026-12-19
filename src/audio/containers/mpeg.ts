// Raw MPEG audio streams: MP3 files and ADTS AAC files. The frame scanners
// of @ts-audio handle ID3 tags, junk between frames, and the Xing/LAME tag.

import { readAdtsFrames } from "@ts-audio/aac";
import { mp3Trim, readMp3Frames } from "@ts-audio/mp3";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { AAC_SAMPLE_RATES, type DemuxedTrack } from "../track";

export function demuxMp3(bytes: Uint8Array): DemuxedTrack {
  let read: ReturnType<typeof readMp3Frames>;
  try {
    read = readMp3Frames(bytes);
  } catch (error) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a readable MP3 file.", { cause: error });
  }
  const { frames, header, info } = read;
  if (header.layer !== 3) throw unsupportedCodec(`MPEG audio layer ${header.layer} is not supported; use MP3.`);
  if (frames.length === 0) throw corrupt("The MP3 file has no audio frames.");
  const total = frames.length * header.samples;
  const trim = mp3Trim(info, total);
  return {
    container: "mp3",
    codec: "mp3",
    sampleRate: header.sampleRate,
    channels: header.channels,
    packets: frames,
    trimStartSeconds: trim.skip / header.sampleRate,
    durationSeconds: trim.length / header.sampleRate,
    exactDurationSeconds: info?.hasGapless ? trim.length / header.sampleRate : undefined,
  };
}

export function demuxAdts(bytes: Uint8Array): DemuxedTrack {
  let read: ReturnType<typeof readAdtsFrames>;
  try {
    read = readAdtsFrames(bytes);
  } catch (error) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a readable AAC (ADTS) file.", {
      cause: error,
    });
  }
  const { frames, header } = read;
  const sampleRate = AAC_SAMPLE_RATES[header.samplingFrequencyIndex];
  if (!sampleRate) throw corrupt("The AAC stream has an invalid sample rate.");
  if (frames.length === 0) throw corrupt("The AAC file has no audio frames.");
  const objectType = header.profile + 1;
  const channels = header.channelConfiguration || 2;
  // AudioSpecificConfig: 5 bits object type, 4 bits rate index, 4 bits channel configuration.
  const config = Uint8Array.of(
    (objectType << 3) | (header.samplingFrequencyIndex >> 1),
    ((header.samplingFrequencyIndex & 1) << 7) | (header.channelConfiguration << 3),
  );
  return {
    container: "adts",
    codec: "aac",
    sampleRate,
    channels,
    codecPrivate: config,
    packets: frames,
    trimStartSeconds: 0,
    durationSeconds: (frames.length * 1024) / sampleRate,
  };
}
