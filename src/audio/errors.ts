/**
 * Why a recording could not be turned into PCM.
 *
 * - `unsupported_format`: the bytes are not a container this library reads.
 * - `unsupported_codec`: the container is known, its audio codec is not.
 * - `corrupt`: the container or the codec data is damaged or truncated.
 * - `too_long`: the recording is longer than the caller's limit.
 * - `empty`: the recording holds no audio samples.
 */
export type AudioErrorCode =
  | "unsupported_format"
  | "unsupported_codec"
  | "corrupt"
  | "too_long"
  | "empty";

/** A recording that cannot be decoded. The message is safe to show to users. */
export class AudioDecodeError extends Error {
  readonly code: AudioErrorCode;

  constructor(code: AudioErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AudioDecodeError";
    this.code = code;
  }
}

export function corrupt(message: string, cause?: unknown): AudioDecodeError {
  return new AudioDecodeError("corrupt", message, cause === undefined ? undefined : { cause });
}

export function unsupportedCodec(message: string): AudioDecodeError {
  return new AudioDecodeError("unsupported_codec", message);
}
