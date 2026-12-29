import { PNG } from "pngjs";
import { decode as decodeJpeg, encode as encodeJpeg } from "jpeg-js";

/**
 * A recruiting poster is often one picture ten or fifteen times as tall as it is wide (measured 2026-12-29: 527 of 704
 * notices whose text is on pictures). A model shrinks what it is given to a fixed size, and the words go with it — so
 * such a picture is handed over in pieces, each twice as tall as wide, a quarter of the width shared between neighbours: a line of text or a QR code on a cut is
 * whole in one of them.
 */
const TALL = 3, PIECE = 2, SHARED = 0.25;

export function cutTall(buf: Buffer, mimeType: string): { data: Buffer; mimeType: string }[] {
  const whole = [{ data: buf, mimeType }];
  let im: { width: number; height: number; data: Uint8Array };
  // ponytail: decoded and encoded here on the main thread, about 1 s for a poster of 1080×11000 (a WebP or a GIF stays
  // whole: no decoder); a worker thread if reading many of them ever holds the pages up
  try {
    const size = sizeOf(buf, mimeType);
    if (!size || size.height <= size.width * TALL || size.width * size.height > 60_000_000) return whole;
    im = /png/.test(mimeType) ? PNG.sync.read(buf) : decodeJpeg(buf, { useTArray: true, maxMemoryUsageInMB: 512 });
  } catch { return whole; }
  const { width, height } = im, piece = Math.round(width * PIECE), step = piece - Math.round(width * SHARED), row = width * 4;
  const out: { data: Buffer; mimeType: string }[] = [];
  for (let y = 0; y === 0 || y + (piece - step) < height; y += step) {
    const h = Math.min(piece, height - y);
    out.push({ data: Buffer.from(encodeJpeg({ data: im.data.subarray(y * row, (y + h) * row), width, height: h }, 85).data), mimeType: "image/jpeg" });
  }
  return out;
}

/** Width and height from the header alone: most pictures are not tall and need no decoding. */
export function sizeOf(buf: Buffer, mimeType: string): { width: number; height: number } | null {
  if (/png/.test(mimeType)) return buf.length > 24 ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null;
  if (!/jpe?g/.test(mimeType)) return null;
  for (let i = 2; i + 9 < buf.length;) {
    if (buf[i] !== 0xff) return null;
    const m = buf[i + 1];
    if (m === 0xff) { i++; continue; } // padding between segments
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}
