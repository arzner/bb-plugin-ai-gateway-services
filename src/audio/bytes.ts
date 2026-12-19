// Small big- and little-endian readers. Callers check bounds first.

export function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    text += String.fromCharCode(bytes[offset + i]!);
  }
  return text;
}

export function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

export function u32be(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1000000 +
    ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  );
}

export function i32be(bytes: Uint8Array, offset: number): number {
  return u32be(bytes, offset) | 0;
}

/** A 64-bit unsigned value; exact up to 2^53. */
export function u64be(bytes: Uint8Array, offset: number): number {
  return u32be(bytes, offset) * 0x100000000 + u32be(bytes, offset + 4);
}

/** A 64-bit signed value; exact for magnitudes up to 2^53. */
export function i64be(bytes: Uint8Array, offset: number): number {
  const high = i32be(bytes, offset);
  return high * 0x100000000 + u32be(bytes, offset + 4);
}

export function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

export function u32le(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset + 3]! * 0x1000000 +
    ((bytes[offset + 2]! << 16) | (bytes[offset + 1]! << 8) | bytes[offset]!)
  );
}

/** A 64-bit signed little-endian value; exact for magnitudes up to 2^53. */
export function i64le(bytes: Uint8Array, offset: number): number {
  const high = u32le(bytes, offset + 4) | 0;
  return high * 0x100000000 + u32le(bytes, offset);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Xiph lacing of codec headers, as Matroska's CodecPrivate stores Vorbis headers. */
export function xiphLace(packets: readonly Uint8Array[]): Uint8Array {
  const sizes: number[] = [];
  for (let i = 0; i < packets.length - 1; i++) {
    let size = packets[i]!.length;
    while (size >= 255) {
      sizes.push(255);
      size -= 255;
    }
    sizes.push(size);
  }
  return concatBytes([Uint8Array.of(packets.length - 1, ...sizes), ...packets]);
}

export function startsWith(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}
