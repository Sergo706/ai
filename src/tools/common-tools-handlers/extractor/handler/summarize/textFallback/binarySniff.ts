export const PAYLOAD_SNIFF_BYTES = 4096;

const BINARY_MAGIC_SIGNATURES: readonly (readonly number[])[] = [
  [0x25, 0x50, 0x44, 0x46], // %PDF
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0x50, 0x4b, 0x03, 0x04], // ZIP / OOXML
  [0x1f, 0x8b], // GZIP
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x49, 0x44, 0x33], // MP3 ID3
  [0x4f, 0x67, 0x67, 0x53], // OGG
];

function startsWithAt(
  bytes: Uint8Array,
  signature: readonly number[],
  offset: number,
): boolean {
  if (offset + signature.length > bytes.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function firstContentOffset(bytes: Uint8Array): number {
  let offset = 0;
  const limit = Math.min(64, bytes.length);
  while (offset < limit) {
    if (
      offset + 2 < bytes.length &&
      bytes[offset] === 0xef &&
      bytes[offset + 1] === 0xbb &&
      bytes[offset + 2] === 0xbf
    ) {
      offset += 3;
      continue;
    }
    const byte = bytes[offset];
    if (byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x20) {
      offset += 1;
      continue;
    }
    break;
  }
  return offset;
}

export function looksLikeBinaryBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;

  const start = firstContentOffset(bytes);
  for (const signature of BINARY_MAGIC_SIGNATURES) {
    if (startsWithAt(bytes, signature, start)) return true;
  }

  // ISO-BMFF (MP4 / MOV / M4A) carries "ftyp" at bytes 4..7.
  if (startsWithAt(bytes, [0x66, 0x74, 0x79, 0x70], start + 4)) return true;

  // WebP container: "RIFF" + 4-byte size + "WEBP".
  if (
    startsWithAt(bytes, [0x52, 0x49, 0x46, 0x46], start) &&
    startsWithAt(bytes, [0x57, 0x45, 0x42, 0x50], start + 8)
  ) {
    return true;
  }

  const sampleLength = Math.min(bytes.length, PAYLOAD_SNIFF_BYTES);
  let controlBytes = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const byte = bytes[i];
    if (byte === 0x00) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) {
      controlBytes += 1;
    }
  }
  return controlBytes / sampleLength > 0.1;
}
