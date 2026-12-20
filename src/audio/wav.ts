import { ascii, startsWith, u16le, u32le } from "./bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "./errors";
import type { DemuxedTrack, PcmFormat } from "./track";

/** What a WAV header says, read without touching the sample data. */
export interface WavInfo {
  /** 1 = integer PCM, 3 = IEEE float (WAVE_FORMAT_EXTENSIBLE resolved to its sub-format). */
  formatTag: 1 | 3;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  /** Byte offset of the first sample. */
  dataOffset: number;
  /** Bytes of sample data present in the file (a streaming writer's placeholder size is clamped). */
  dataBytes: number;
  frames: number;
  durationSeconds: number;
  /**
   * The declared data size was a placeholder or stale and the data was taken to
   * the end of the file: a reader that trusts the header hears another length.
   */
  sizeRecovered: boolean;
}

type FmtInfo = Omit<WavInfo, "dataOffset" | "dataBytes" | "frames" | "durationSeconds" | "sizeRecovered">;

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/** The 44-byte canonical header is all this library writes. */
export const WAV_HEADER_BYTES = 44;

/** Chunk headers beyond this are not a recording. */
const MAX_CHUNKS = 1024;

/**
 * Parses a RIFF/WAVE (or RF64/BW64) header without reading samples: it walks
 * the chunk headers only, so a 25 MiB file costs the same as a 1 KiB one.
 * Readers disagree on files with a second `data` or `fmt ` chunk (some play
 * only the first data chunk, some all of them), so such layouts are refused:
 * the duration returned is the one every reader agrees on.
 *
 * The declared data size is trusted only when what follows it is metadata:
 * a chain of chunks that ends with the file, or one that starts with a known
 * metadata chunk (a tag cut short by the end of the file is still a tag). A
 * writer that crashed or was killed before it updated the header leaves a
 * size that is too small, followed by the rest of its samples; then, as for a
 * streaming placeholder size (and as FFmpeg does with `-ignore_length`), the
 * data runs to the end of the file, so no audio is dropped, and `sizeRecovered`
 * says that the header misstates the length.
 */
export function parseWavHeader(bytes: Uint8Array): WavInfo {
  const isRf64 = startsWith(bytes, 0, "RF64") || startsWith(bytes, 0, "BW64");
  if (!(startsWith(bytes, 0, "RIFF") || isRf64) || !startsWith(bytes, 8, "WAVE")) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a WAV file.");
  }
  let ds64DataBytes: number | null = null;
  let fmt: FmtInfo | null = null;
  let offset = 12;
  let chunks = 0;
  while (offset + 8 <= bytes.length) {
    if (++chunks > MAX_CHUNKS) throw corrupt("The WAV file has too many chunks.");
    const id = ascii(bytes, offset, 4);
    const size = u32le(bytes, offset + 4);
    const body = offset + 8;
    if (id === "ds64" && size >= 16) {
      ds64DataBytes = u32le(bytes, body + 8) + u32le(bytes, body + 12) * 0x100000000;
    } else if (id === "fmt ") {
      if (fmt) throw ambiguousLayout();
      fmt = readFmt(bytes, body, size);
    } else if (id === "data") {
      if (!fmt) throw corrupt("The WAV file has no format chunk before its data.");
      const available = bytes.length - body;
      const declared = isRf64 && size === 0xffffffff && ds64DataBytes !== null ? ds64DataBytes : size;
      let dataBytes = declared;
      if (dataBytes > available) {
        // Streaming writers leave 0xFFFFFFFF (or 0, below) until they finish; take what is
        // there, unless what follows is really more chunks: then readers disagree.
        if (walkChunks(bytes, body, chunks) === "hidden") throw ambiguousLayout();
        dataBytes = available;
      } else {
        // Metadata (LIST, id3, cue) may follow the data. Anything else is samples the header
        // does not count: a placeholder 0 or a stale size from a writer that never finished.
        const rest = walkChunks(bytes, body + dataBytes + (dataBytes & 1), chunks);
        if (rest === "hidden") throw ambiguousLayout();
        if (rest === "samples") dataBytes = available;
        else if (dataBytes === 0) throw new AudioDecodeError("empty", "The recording contains no audio.");
      }
      const frames = Math.floor(dataBytes / fmt.blockAlign);
      return {
        ...fmt,
        dataOffset: body,
        dataBytes: frames * fmt.blockAlign,
        frames,
        durationSeconds: frames / fmt.sampleRate,
        sizeRecovered: dataBytes !== declared,
      };
    }
    offset = body + size + (size & 1);
  }
  throw corrupt("The WAV file has no data chunk.");
}

function ambiguousLayout(): AudioDecodeError {
  return new AudioDecodeError("unsupported_format", "WAV files with several data or format chunks are not supported.");
}

function isChunkId(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i++) {
    const c = bytes[offset + i]!;
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

/**
 * Chunks that hold metadata, not samples: tags (LIST, id3, bext, iXML, ...),
 * cue points, sampler and loop data, peak envelopes and padding.
 */
const METADATA_CHUNK_IDS = new Set([
  "LIST", "id3 ", "ID3 ", "ID32", "cue ", "bext", "iXML", "axml", "cart", "umid", "chna", "dbmd", "fact", "smpl", "inst",
  "acid", "plst", "levl", "PEAK", "DISP", "_PMX", "JUNK", "junk", "PAD ", "FLLR", "MD5 ",
]);

/**
 * What the bytes from `from` to the end of the file are:
 * - `hidden`: a chain of chunks that reaches another data or format chunk;
 * - `metadata`: a chain of chunks with printable IDs and sizes that fit the file,
 *   or one that starts with a known metadata chunk (whatever follows it, even if
 *   the end of the file cuts it short: a leftover of samples does not spell `LIST`);
 * - `samples`: anything else.
 * Fewer than 8 bytes left over count as padding, and the last chunk may lack its pad byte.
 */
function walkChunks(bytes: Uint8Array, from: number, chunks: number): "metadata" | "hidden" | "samples" {
  let offset = from;
  let tagged = false;
  while (offset + 8 <= bytes.length) {
    if (++chunks > MAX_CHUNKS) throw corrupt("The WAV file has too many chunks.");
    if (!isChunkId(bytes, offset)) return tagged ? "metadata" : "samples";
    const id = ascii(bytes, offset, 4);
    if (id === "data" || id === "fmt ") return "hidden";
    if (offset === from) tagged = METADATA_CHUNK_IDS.has(id);
    const size = u32le(bytes, offset + 4);
    const end = offset + 8 + size;
    if (end > bytes.length) return tagged ? "metadata" : "samples";
    offset = end + (size & 1);
  }
  return "metadata";
}

function readFmt(
  bytes: Uint8Array,
  body: number,
  size: number,
): FmtInfo {
  if (size < 16 || body + 16 > bytes.length) throw corrupt("The WAV format chunk is truncated.");
  let tag = u16le(bytes, body);
  const channels = u16le(bytes, body + 2);
  const sampleRate = u32le(bytes, body + 4);
  const bitsPerSample = u16le(bytes, body + 14);
  // Some writers get nBlockAlign wrong; for PCM it follows from the other fields.
  const blockAlign = (bitsPerSample / 8) * channels;
  if (tag === WAVE_FORMAT_EXTENSIBLE) {
    if (size < 40 || body + 26 > bytes.length) throw corrupt("The WAV extensible format chunk is truncated.");
    // The sub-format GUID starts with the plain format tag.
    tag = u16le(bytes, body + 24);
  }
  if (tag !== WAVE_FORMAT_PCM && tag !== WAVE_FORMAT_IEEE_FLOAT) {
    throw unsupportedCodec(`WAV format 0x${tag.toString(16)} is not supported; use PCM or IEEE float.`);
  }
  const validBits =
    tag === WAVE_FORMAT_PCM ? [8, 16, 24, 32].includes(bitsPerSample) : [32, 64].includes(bitsPerSample);
  if (!validBits) throw unsupportedCodec(`${bitsPerSample}-bit WAV samples are not supported.`);
  if (channels < 1 || channels > 64 || sampleRate < 1000 || sampleRate > 768000) {
    throw corrupt("The WAV format chunk is inconsistent.");
  }
  return { formatTag: tag, channels, sampleRate, bitsPerSample, blockAlign };
}

/** Duration of a WAV recording from its header alone. */
export function wavDurationSeconds(bytes: Uint8Array): number {
  return parseWavHeader(bytes).durationSeconds;
}

/** About one second of frames per block keeps decoding interruptible without per-sample calls. */
const WAV_BLOCK_FRAMES = 16384;

/** A WAV file as a PCM track: its sample data in blocks of whole frames, produced lazily. */
export function demuxWav(bytes: Uint8Array): DemuxedTrack {
  const info = parseWavHeader(bytes);
  const pcm: PcmFormat = {
    bitsPerSample: info.bitsPerSample as PcmFormat["bitsPerSample"],
    float: info.formatTag === WAVE_FORMAT_IEEE_FLOAT,
    littleEndian: true,
    unsigned8: true,
  };
  const blockBytes = WAV_BLOCK_FRAMES * info.blockAlign;
  const end = info.dataOffset + info.dataBytes;
  return {
    container: "wav",
    codec: "pcm",
    sampleRate: info.sampleRate,
    channels: info.channels,
    pcm,
    *packets() {
      for (let offset = info.dataOffset; offset < end; offset += blockBytes) {
        const data = bytes.subarray(offset, Math.min(end, offset + blockBytes));
        yield { data, time: null, seconds: data.length / info.blockAlign / info.sampleRate };
      }
    },
    trimStartSeconds: 0,
    leadSeconds: 0,
    headerDurationSeconds: info.durationSeconds,
    headerMisstatesLength: info.sizeRecovered,
  };
}

const HOST_IS_LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

/**
 * A canonical 44-byte RIFF/WAVE file of 16-bit PCM. The samples are copied
 * after the header; the input is not modified.
 */
export function encodeWav(samples: Int16Array, sampleRate = 16000, channels = 1): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, WAVE_FORMAT_PCM, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  if (HOST_IS_LITTLE_ENDIAN) {
    out.set(new Uint8Array(samples.buffer, samples.byteOffset, dataBytes), WAV_HEADER_BYTES);
  } else {
    for (let i = 0; i < samples.length; i++) view.setInt16(WAV_HEADER_BYTES + i * 2, samples[i]!, true);
  }
  return out;
}
