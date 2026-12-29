import { describe, it, expect } from "vitest";
import { PNG } from "pngjs";
import { decode, encode } from "jpeg-js";
import { cutTall, sizeOf } from "./pictures.js";

/** Every row its own grey, so a piece says where it was cut from. */
const rows = (width: number, height: number) => {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) data.fill(Math.floor(y / 8) % 256, y * width * 4, (y + 1) * width * 4);
  return { width, height, data };
};
const png = (width: number, height: number) => { const p = new PNG({ width, height }); rows(width, height).data.copy(p.data); return PNG.sync.write(p); };

describe("pictures", () => {
  it("cuts a tall poster top to bottom into pieces that share an edge and miss nothing", () => {
    const pieces = cutTall(png(100, 1000), "image/png"); // 200 high, 175 apart
    const sizes = pieces.map((p) => sizeOf(p.data, p.mimeType)!);
    expect(sizes.map((s) => s.height)).toEqual([200, 200, 200, 200, 200, 125]);
    expect(sizes.every((s) => s.width === 100)).toBe(true);
    const top = (i: number) => decode(pieces[i].data, { useTArray: true }).data[0];
    expect(Math.abs(top(1) - Math.floor(175 / 8))).toBeLessThanOrEqual(4);
    expect(Math.abs(top(5) - Math.floor(875 / 8))).toBeLessThanOrEqual(4);
    expect(cutTall(Buffer.from(encode(rows(100, 1000), 90).data), "image/jpeg")).toHaveLength(6);
  });
  it("leaves alone what is not tall, what it cannot decode and what is broken", () => {
    const flat = png(100, 300);
    expect(cutTall(flat, "image/png")).toEqual([{ data: flat, mimeType: "image/png" }]);
    for (const type of ["image/webp", "image/jpeg", "image/png"]) expect(cutTall(Buffer.from("not a picture, whatever it says it is"), type)).toHaveLength(1);
  });
});
