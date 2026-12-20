import { describe, expect, it } from "vitest";
import { perfLimit } from "../helpers/perf";
import {
  AudioDecodeError,
  decodeAudio,
  encodeWav,
  parseWavHeader,
  planTranscription,
  splitRecording,
  wavDurationSeconds,
  WAV_HEADER_BYTES,
} from "../../src/audio";
import { buildWav, concat, snrDb, speechLike, toInt16 } from "./helpers";

const SPEECH: Array<[number, number]> = [[0.2, 1.4]];

describe("parseWavHeader", () => {
  it("reads the duration of every supported sample format from the header", () => {
    const mono = speechLike(16000, 1.5, SPEECH, 2);
    for (const spec of [
      { bits: 8 },
      { bits: 16 },
      { bits: 24 },
      { bits: 32 },
      { bits: 32, float: true },
      { bits: 64, float: true },
      { bits: 24, extensible: true },
      { bits: 32, float: true, extensible: true },
    ] as const) {
      const wav = buildWav([mono, mono], { sampleRate: 16000, ...spec });
      const info = parseWavHeader(wav);
      expect(info.channels).toBe(2);
      expect(info.sampleRate).toBe(16000);
      expect(info.bitsPerSample).toBe(spec.bits);
      expect(info.formatTag).toBe("float" in spec ? 3 : 1);
      expect(info.frames).toBe(mono.length);
      expect(info.durationSeconds).toBeCloseTo(1.5, 6);
    }
  });

  it("walks past odd-sized chunks before the data", () => {
    const mono = speechLike(8000, 1, SPEECH);
    const wav = buildWav([mono], {
      sampleRate: 8000,
      bits: 16,
      extraChunks: [
        { id: "LIST", body: new Uint8Array(13) },
        { id: "fact", body: new Uint8Array(4) },
      ],
    });
    expect(wavDurationSeconds(wav)).toBeCloseTo(1, 6);
  });

  it("reads RF64 files through their ds64 chunk", () => {
    const mono = speechLike(16000, 2, SPEECH);
    const info = parseWavHeader(buildWav([mono], { sampleRate: 16000, bits: 16, rf64: true }));
    expect(info.frames).toBe(32000);
  });

  it("takes the bytes present when a streaming writer left a placeholder size", async () => {
    const mono = speechLike(16000, 1, SPEECH);
    for (const declaredDataBytes of [0, 0xffffffff, 10_000_000]) {
      const wav = buildWav([mono], { sampleRate: 16000, bits: 16, declaredDataBytes });
      expect(parseWavHeader(wav)).toMatchObject({ frames: 16000, sizeRecovered: true });
      // A reader that trusts the header would hear another length: never sent as it is.
      expect(await planTranscription(wav)).toMatchObject({ path: "chunked", reason: "inconsistent-header", durationSeconds: 1 });
    }
    const intact = buildWav([mono], { sampleRate: 16000, bits: 16 });
    expect(parseWavHeader(intact).sizeRecovered).toBe(false);
    expect(await planTranscription(intact)).toMatchObject({ path: "fast", reason: "short" });
  });

  it("drops a trailing partial frame", () => {
    const wav = buildWav([speechLike(16000, 1, SPEECH)], { sampleRate: 16000, bits: 16 });
    expect(parseWavHeader(wav.subarray(0, wav.length - 1)).frames).toBe(15999);
  });

  it("costs the same for a large file as for a small one", () => {
    // A 100 MB data chunk: only the header is read, so this is instant.
    const big = new Uint8Array(WAV_HEADER_BYTES + 100_000_000);
    big.set(encodeWav(new Int16Array(0), 16000).subarray(0, WAV_HEADER_BYTES));
    new DataView(big.buffer).setUint32(40, 100_000_000, true);
    const started = performance.now();
    expect(wavDurationSeconds(big)).toBeCloseTo(3125, 6);
    expect(performance.now() - started).toBeLessThan(perfLimit(50, 5000));
  });

  it("refuses layouts readers disagree on: a second data or format chunk", async () => {
    const chunk = (id: string, body: Uint8Array) => {
      const header = new Uint8Array(8);
      for (let i = 0; i < 4; i++) header[i] = id.charCodeAt(i);
      new DataView(header.buffer).setUint32(4, body.length, true);
      return concat([header, body, new Uint8Array(body.length & 1)]);
    };
    // 150 s in the first data chunk, 1 s in a second one.
    const first = buildWav([new Float32Array(8000 * 150)], { sampleRate: 8000, bits: 16 });
    const twoData = concat([first, chunk("data", new Uint8Array(16000))]);
    const fmt = first.subarray(12, 12 + 24);
    const twoFmt = concat([first, chunk("fmt ", fmt.subarray(8))]);
    for (const [name, file] of [["two data chunks", twoData], ["two format chunks", twoFmt]] as const) {
      expect(() => parseWavHeader(file), name).toThrow(expect.objectContaining({ code: "unsupported_format" }));
      await expect(decodeAudio(file), name).rejects.toMatchObject({ code: "unsupported_format" });
      expect(await planTranscription(file), name).toMatchObject({ path: "unsupported", canSplit: false });
    }
    // Metadata after the data is fine.
    const tagged = concat([first, chunk("LIST", new Uint8Array(33)), chunk("id3 ", new Uint8Array(10))]);
    expect(parseWavHeader(tagged).durationSeconds).toBeCloseTo(150, 6);
  });

  it("reads to the end of the file when a writer died before updating a too-small data size", async () => {
    // 200 s of audio whose header still claims the first 60 s.
    const samples = Int16Array.from({ length: 16000 * 200 }, (_, i) => Math.round(9000 * Math.sin(i / 9) * Math.sin(i / 40000)));
    const wav = encodeWav(samples);
    new DataView(wav.buffer).setUint32(40, 16000 * 60 * 2, true);
    expect(parseWavHeader(wav)).toMatchObject({ durationSeconds: 200, sizeRecovered: true });
    expect(await planTranscription(wav)).toMatchObject({ path: "chunked", reason: "inconsistent-header", durationSeconds: 200 });
    const result = await splitRecording(wav);
    const joined = concat(result.chunks.map((chunk) => chunk.wav.subarray(WAV_HEADER_BYTES)));
    expect(Buffer.from(joined).equals(Buffer.from(samples.buffer))).toBe(true);

    // An odd stale size (its pad byte would land inside the samples) and a stale RF64 ds64 size.
    new DataView(wav.buffer).setUint32(40, 16000 * 60 * 2 + 1, true);
    expect(parseWavHeader(wav).durationSeconds).toBeCloseTo(200, 6);
    const rf64 = buildWav([speechLike(16000, 3, SPEECH)], { sampleRate: 16000, bits: 16, rf64: true });
    new DataView(rf64.buffer).setUint32(28, 16000 * 2, true);
    expect(parseWavHeader(rf64).durationSeconds).toBeCloseTo(3, 6);

    // Short enough for the fast path, but a gateway that trusts the header would hear 20 s of 90.
    const short = encodeWav(samples.subarray(0, 16000 * 90));
    new DataView(short.buffer).setUint32(40, 16000 * 20 * 2, true);
    expect(await planTranscription(short)).toMatchObject({ path: "chunked", reason: "inconsistent-header", durationSeconds: 90 });
  });

  it("trusts the data size when metadata follows it", () => {
    const chunk = (id: string, size: number, pad = true) => {
      const header = new Uint8Array(8);
      for (let i = 0; i < 4; i++) header[i] = id.charCodeAt(i);
      new DataView(header.buffer).setUint32(4, size, true);
      return concat([header, new Uint8Array(size + (pad ? size & 1 : 0)).fill(0x89)]);
    };
    const audio = buildWav([speechLike(8000, 2, SPEECH)], { sampleRate: 8000, bits: 16 });
    const info = (...tail: Uint8Array[]) => parseWavHeader(concat([audio, ...tail]));
    const declared = { durationSeconds: 2, sizeRecovered: false };
    expect(info(chunk("LIST", 33), chunk("id3 ", 10))).toMatchObject(declared);
    expect(info(chunk("cue ", 28), chunk("LIST", 33, false)), "last chunk without its pad byte").toMatchObject(declared);
    expect(info(chunk("LIST", 26), new Uint8Array(7)), "a few bytes of padding").toMatchObject(declared);
    expect(info(chunk("XYZW", 26)), "an unknown chunk that fits the file").toMatchObject(declared);
    // A known tag cut short by the end of the file (a cover image missing its last byte), or followed by junk.
    const cover = chunk("id3 ", 300_000);
    expect(info(cover.subarray(0, cover.length - 1))).toMatchObject(declared);
    expect(info(chunk("bext", 602).subarray(0, 100))).toMatchObject(declared);
    expect(info(chunk("LIST", 33), new Uint8Array(8))).toMatchObject(declared);
    // ...also behind complete chunks: a character-set chunk, then the cut-short cover tag.
    expect(info(chunk("CSET", 8), cover.subarray(0, cover.length - 1))).toMatchObject(declared);
    expect(info(chunk("XYZW", 26), chunk("LIST", 33), chunk("id3 ", 100).subarray(0, 50))).toMatchObject(declared);

    // Bytes that are not metadata are samples the header does not count.
    const samples = (bytes: number) => ({ durationSeconds: 2 + bytes / 2 / 8000, sizeRecovered: true });
    expect(info(new Uint8Array(1000))).toMatchObject(samples(1000));
    expect(info(chunk("XYZW", 26).subarray(0, 30))).toMatchObject(samples(30));
    expect(info(chunk("XYZW", 26), new Uint8Array(8))).toMatchObject(samples(34 + 8));
  });

  it("calls a zero-length data chunk followed by metadata empty, not samples", async () => {
    const info = new TextEncoder().encode("INFOINAM\x0c\0\0\0Voice memo\0\0");
    const list = concat([new TextEncoder().encode("LIST"), new Uint8Array(Uint32Array.of(info.length).buffer), info]);
    const header = buildWav([new Float32Array(0)], { sampleRate: 16000, bits: 16 });
    for (const file of [header, concat([header, list])]) {
      expect(() => parseWavHeader(file)).toThrow(expect.objectContaining({ code: "empty" }));
      await expect(decodeAudio(file)).rejects.toMatchObject({ code: "empty" });
      expect(await planTranscription(file)).toMatchObject({ path: "unsupported", error: { code: "empty" } });
    }
  });

  it("rejects what is not a supported WAV file", () => {
    const pcm = buildWav([speechLike(8000, 0.2, SPEECH)], { sampleRate: 8000, bits: 16 });
    const alaw = pcm.slice();
    new DataView(alaw.buffer).setUint16(20, 6, true);
    expect(() => parseWavHeader(alaw)).toThrow(expect.objectContaining({ code: "unsupported_codec" }));
    expect(() => parseWavHeader(new TextEncoder().encode("RIFF....AVI LIST"))).toThrow(AudioDecodeError);
    expect(() => parseWavHeader(pcm.subarray(0, 36))).toThrow(expect.objectContaining({ code: "corrupt" }));
  });
});

describe("encodeWav", () => {
  it("writes a canonical 44-byte header followed by the samples", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    const wav = encodeWav(samples, 16000);
    expect(wav.length).toBe(WAV_HEADER_BYTES + 10);
    const text = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
    const view = new DataView(wav.buffer);
    expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint32(4, true)).toBe(36 + 10);
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(10);
    expect(Array.from({ length: 5 }, (_, i) => view.getInt16(44 + i * 2, true))).toEqual([0, 1, -1, 32767, -32768]);
    expect(parseWavHeader(wav).durationSeconds).toBeCloseTo(5 / 16000, 9);
  });

  it("copies a view without touching the samples around it", () => {
    const all = Int16Array.from({ length: 100 }, (_, i) => i);
    const wav = encodeWav(all.subarray(10, 20));
    expect(new Int16Array(wav.buffer.slice(44))).toEqual(all.subarray(10, 20));
  });
});

describe("decoding WAV", () => {
  it("returns 16 kHz 16-bit input sample for sample", async () => {
    const samples = toInt16(speechLike(16000, 2, SPEECH, 4));
    const decoded = await decodeAudio(encodeWav(samples));
    expect(decoded.samples).toEqual(samples);
    expect(decoded.source).toEqual({ container: "wav", codec: "pcm", sampleRate: 16000, channels: 1 });
  });

  it("keeps every integer and float format at 16 kHz within 16-bit quantisation", async () => {
    const mono = speechLike(16000, 1, SPEECH, 5);
    for (const spec of [
      { bits: 8, minSnr: 30 },
      { bits: 24, minSnr: 80 },
      { bits: 32, minSnr: 80 },
      { bits: 32, float: true, minSnr: 80 },
      { bits: 64, float: true, minSnr: 80 },
    ] as const) {
      const decoded = await decodeAudio(buildWav([mono], { sampleRate: 16000, ...spec }));
      expect(decoded.samples.length).toBe(mono.length);
      const asFloat = Float32Array.from(decoded.samples, (v) => v / 32768);
      expect(snrDb(mono, asFloat), `${spec.bits}-bit`).toBeGreaterThan(spec.minSnr);
    }
  });

  it("mixes stereo down and resamples 8, 22.05, 44.1 and 48 kHz to 16 kHz", async () => {
    // Without room noise the signal is the same at every rate: harmonics below 3.4 kHz.
    const reference = speechLike(16000, 2, SPEECH, 6, false);
    for (const rate of [8000, 22050, 44100, 48000]) {
      const left = speechLike(rate, 2, SPEECH, 6, false);
      const silent = new Float32Array(left.length);
      const decoded = await decodeAudio(buildWav([left, silent], { sampleRate: rate, bits: 16 }));
      expect(decoded.sampleRate).toBe(16000);
      expect(decoded.samples.length).toBe(32000);
      expect(decoded.source).toMatchObject({ sampleRate: rate, channels: 2 });
      // Half of the left channel (an 8 kHz source lacks the harmonics above 3 kHz).
      const halved = reference.map((v) => v / 2);
      const asFloat = Float32Array.from(decoded.samples, (v) => v / 32768);
      expect(snrDb(halved, asFloat), `${rate} Hz`).toBeGreaterThan(rate === 8000 ? 35 : 45);
    }
  });
});
