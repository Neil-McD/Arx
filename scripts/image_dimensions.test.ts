import { describe, expect, it } from "vitest";
import { normalizeStoredImageDimensions, parseImageDimensions } from "../shared/imageDimensions";

function makePng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

function makeGif(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(10);
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  const view = new DataView(buf.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return buf;
}

function makeJpeg(width: number, height: number, options?: { app0Padding?: number; exifOrientation?: number }): Uint8Array {
  const chunks: number[] = [0xff, 0xd8];
  if (options?.app0Padding) {
    const segLen = 2 + options.app0Padding;
    chunks.push(0xff, 0xe0, (segLen >> 8) & 0xff, segLen & 0xff);
    for (let i = 0; i < options.app0Padding; i += 1) chunks.push(0x00);
  }
  if (options?.exifOrientation) {
    // Little-endian TIFF with 1 IFD0 entry (tag 0x0112 = Orientation)
    const exif = [
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // Exif\0\0
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, // II, 42, IFD0 offset 8
      0x01, 0x00, // 1 entry
      0x12, 0x01, // tag 0x0112
      0x03, 0x00, // type SHORT
      0x01, 0x00, 0x00, 0x00, // count 1
      options.exifOrientation & 0xff, 0x00, 0x00, 0x00, // value
      0x00, 0x00, 0x00, 0x00, // next IFD
    ];
    const segLen = 2 + exif.length;
    chunks.push(0xff, 0xe1, (segLen >> 8) & 0xff, segLen & 0xff, ...exif);
  }
  // SOF0
  chunks.push(
    0xff, 0xc0,
    0x00, 0x11, // length 17
    0x08, // 8-bit precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, // components
    0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  );
  return new Uint8Array(chunks);
}

function makeWebpVp8(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
  buf.set([0x9d, 0x01, 0x2a], 23);
  const view = new DataView(buf.buffer);
  view.setUint16(26, width & 0x3fff, true);
  view.setUint16(28, height & 0x3fff, true);
  return buf;
}

function makeWebpVp8l(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x4c], 12); // "VP8L"
  buf[20] = 0x2f;
  const w = width - 1;
  const h = height - 1;
  buf[21] = w & 0xff;
  buf[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
  buf[23] = (h >> 2) & 0xff;
  buf[24] = (h >> 10) & 0x0f;
  return buf;
}

function makeWebpVp8x(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // "VP8X"
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

describe("parseImageDimensions", () => {
  it("parses PNG dimensions", () => {
    expect(parseImageDimensions(makePng(1920, 1080))).toEqual({ width: 1920, height: 1080 });
  });

  it("parses GIF dimensions", () => {
    expect(parseImageDimensions(makeGif(480, 270))).toEqual({ width: 480, height: 270 });
  });

  it("parses JPEG dimensions past large APP0/EXIF headers and applies EXIF orientation", () => {
    expect(parseImageDimensions(makeJpeg(4032, 3024, { app0Padding: 4096 }))).toEqual({
      width: 4032,
      height: 3024,
    });
    // Orientation 6 (90 deg CW portrait phone photo) swaps width/height
    expect(parseImageDimensions(makeJpeg(4032, 3024, { exifOrientation: 6 }))).toEqual({
      width: 3024,
      height: 4032,
    });
    // Orientation 1 keeps normal dimensions
    expect(parseImageDimensions(makeJpeg(4032, 3024, { exifOrientation: 1 }))).toEqual({
      width: 4032,
      height: 3024,
    });
  });

  it("parses WebP VP8, VP8L, and VP8X dimensions", () => {
    expect(parseImageDimensions(makeWebpVp8(1200, 800))).toEqual({ width: 1200, height: 800 });
    expect(parseImageDimensions(makeWebpVp8l(640, 480))).toEqual({ width: 640, height: 480 });
    expect(parseImageDimensions(makeWebpVp8x(2560, 1440))).toEqual({ width: 2560, height: 1440 });
  });

  it("returns null on non-images, truncated buffers, and out-of-bounds dimensions", () => {
    expect(parseImageDimensions(new Uint8Array([]))).toBeNull();
    expect(parseImageDimensions(new TextEncoder().encode("hello world plain text file"))).toBeNull();
    expect(parseImageDimensions(makePng(0, 100))).toBeNull();
    expect(parseImageDimensions(makePng(50000, 100))).toBeNull();
    expect(parseImageDimensions(makeJpeg(800, 600).subarray(0, 8))).toBeNull();
    expect(normalizeStoredImageDimensions(800, 600)).toEqual({ width: 800, height: 600 });
    expect(normalizeStoredImageDimensions(0, 600)).toBeNull();
    expect(normalizeStoredImageDimensions(800.5, 600)).toBeNull();
  });
});
