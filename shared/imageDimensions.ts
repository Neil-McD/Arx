export type ImageDimensions = {
  width: number;
  height: number;
};

/** Maximum header bytes buffered passively during streaming uploads to inspect image dimensions. */
export const IMAGE_DIMENSION_HEADER_BYTES = 65_536;

const MAX_IMAGE_DIMENSION = 32_768;

function isValidDimension(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_IMAGE_DIMENSION;
}

function validPair(width: number, height: number): ImageDimensions | null {
  return isValidDimension(width) && isValidDimension(height) ? { width, height } : null;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0;
}

function parsePngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  // IHDR chunk name at offset 12..15
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  return validPair(readU32BE(bytes, 16), readU32BE(bytes, 20));
}

function parseGifDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null;
  if (
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
    bytes[5] !== 0x61
  ) {
    return null;
  }
  return validPair(readU16LE(bytes, 6), readU16LE(bytes, 8));
}

function parseWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 30) return null;
  // RIFF....WEBP
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }
  // Chunk tag at 12..15: "VP8 ", "VP8L", or "VP8X"
  if (bytes[12] !== 0x56 || bytes[13] !== 0x50 || bytes[14] !== 0x38) return null;
  const variant = bytes[15];
  if (variant === 0x20) {
    // Lossy VP8 bitstream: keyframe start code 9D 01 2A at offset 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return validPair(readU16LE(bytes, 26) & 0x3fff, readU16LE(bytes, 28) & 0x3fff);
  }
  if (variant === 0x4c) {
    // Lossless VP8L: signature byte 0x2F at offset 20
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    const height = ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1;
    return validPair(width, height);
  }
  if (variant === 0x58) {
    // Extended VP8X: 24-bit width-1 at 24..26, height-1 at 27..29
    return validPair(readU24LE(bytes, 24) + 1, readU24LE(bytes, 27) + 1);
  }
  return null;
}

function parseExifOrientation(bytes: Uint8Array, segmentStart: number, segmentEnd: number): number | null {
  // Expect "Exif\0\0" followed by TIFF header ("II" or "MM")
  if (segmentEnd - segmentStart < 14) return null;
  if (
    bytes[segmentStart] !== 0x45 ||
    bytes[segmentStart + 1] !== 0x78 ||
    bytes[segmentStart + 2] !== 0x69 ||
    bytes[segmentStart + 3] !== 0x66 ||
    bytes[segmentStart + 4] !== 0x00 ||
    bytes[segmentStart + 5] !== 0x00
  ) {
    return null;
  }
  const tiff = segmentStart + 6;
  const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const bigEndian = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
  if (!littleEndian && !bigEndian) return null;
  const u16 = littleEndian ? readU16LE : readU16BE;
  const u32 = littleEndian ? readU32LE : readU32BE;
  if (u16(bytes, tiff + 2) !== 42) return null;
  const ifd0Offset = u32(bytes, tiff + 4);
  const ifd0 = tiff + ifd0Offset;
  if (ifd0 < tiff || ifd0 + 2 > segmentEnd) return null;
  const count = u16(bytes, ifd0);
  const maxEntries = Math.min(count, 64);
  for (let i = 0; i < maxEntries; i += 1) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > segmentEnd) break;
    if (u16(bytes, entry) === 0x0112) {
      const value = u16(bytes, entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let pos = 2;
  let orientation: number | null = null;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.length) return null;
    const marker = bytes[pos]!;
    pos += 1;
    if (marker === 0xd9 || marker === 0xda) return null; // EOI or SOS before SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // Standalone marker
    if (pos + 2 > bytes.length) return null;
    const segLen = readU16BE(bytes, pos);
    if (segLen < 2) return null;
    if (isJpegSofMarker(marker)) {
      if (pos + 7 > bytes.length) return null;
      const rawHeight = readU16BE(bytes, pos + 3);
      const rawWidth = readU16BE(bytes, pos + 5);
      const swapped = orientation !== null && orientation >= 5 && orientation <= 8;
      return validPair(swapped ? rawHeight : rawWidth, swapped ? rawWidth : rawHeight);
    }
    const segEnd = pos + segLen;
    if (marker === 0xe1 && orientation === null && segEnd <= bytes.length) {
      orientation = parseExifOrientation(bytes, pos + 2, segEnd);
    }
    if (segEnd > bytes.length) return null;
    pos = segEnd;
  }
  return null;
}

/**
 * Parses intrinsic pixel dimensions from PNG, JPEG (including EXIF orientation),
 * GIF, or WebP headers without external dependencies. Returns `null` for
 * non-images, unsupported formats, or truncated headers.
 */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (!bytes || bytes.length < 10) return null;
  return (
    parsePngDimensions(bytes) ??
    parseJpegDimensions(bytes) ??
    parseWebpDimensions(bytes) ??
    parseGifDimensions(bytes)
  );
}

export function normalizeStoredImageDimensions(
  width: unknown,
  height: unknown,
): ImageDimensions | null {
  const w = typeof width === "number" ? width : Number.NaN;
  const h = typeof height === "number" ? height : Number.NaN;
  return validPair(w, h);
}
