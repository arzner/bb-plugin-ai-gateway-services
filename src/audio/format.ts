import { isAdts } from "@ts-audio/aac";
import { isMp3 } from "@ts-audio/mp3";
import { startsWith } from "./bytes";
import type { AudioContainer } from "./track";

/** `audio/webm;codecs=opus` -> `audio/webm`; null for an empty or missing type. */
export function normalizeMimeType(mimeType: string | null | undefined): string | null {
  if (!mimeType) return null;
  const base = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  return base.length > 0 ? base : null;
}

const MIME_CONTAINERS: Record<string, AudioContainer> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/x-matroska": "webm",
  "video/x-matroska": "webm",
  "audio/mp4": "mp4",
  "video/mp4": "mp4",
  "audio/x-m4a": "mp4",
  "audio/m4a": "mp4",
  "audio/aac": "adts",
  "audio/x-aac": "adts",
  "audio/aacp": "adts",
  "audio/ogg": "ogg",
  "application/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/vnd.wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mpeg3": "mp3",
  "audio/x-mpeg": "mp3",
};

/** The container a MIME type names, or null for a type this library does not know. */
export function containerForMimeType(mimeType: string | null | undefined): AudioContainer | null {
  const base = normalizeMimeType(mimeType);
  return base ? (MIME_CONTAINERS[base] ?? null) : null;
}

const MP4_BOX_TYPES = new Set(["ftyp", "styp", "moov", "moof", "mdat", "free", "skip", "wide", "pnot"]);

/**
 * The container of a recording, from its leading bytes. Browsers sometimes
 * label recordings loosely (`video/webm` for audio, `audio/mp4` for M4A), so
 * the bytes decide and the MIME type is never trusted over them.
 */
export function sniffContainer(bytes: Uint8Array): AudioContainer | null {
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "webm";
  }
  if (startsWith(bytes, 0, "OggS")) return "ogg";
  if (
    (startsWith(bytes, 0, "RIFF") || startsWith(bytes, 0, "RF64") || startsWith(bytes, 0, "BW64")) &&
    startsWith(bytes, 8, "WAVE")
  ) {
    return "wav";
  }
  if (bytes.length >= 8 && MP4_BOX_TYPES.has(String.fromCharCode(...bytes.subarray(4, 8)))) {
    return "mp4";
  }
  if (isAdts(bytes)) return "adts";
  if (isMp3(bytes)) return "mp3";
  return null;
}
