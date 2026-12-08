import { extractImages, getDocumentProxy } from "unpdf";
import { encode } from "jpeg-js";

/**
 * Reading a PDF in this process: its text, its properties, and — for one without a text layer (a scan, a certificate)
 * — the pictures its pages are made of. It used to be poppler's pdftotext / pdftoppm / pdfinfo, which the installer
 * does not bring: on a computer without them a PDF resume could not be imported and the resume check found nothing.
 *
 * unpdf carries its own PDF.js and needs nothing else. Kept at 1.x: 2.0 and later ask for Node 24.
 * ponytail: a scanned page is taken as the largest picture on it, not drawn (drawing needs a native canvas) — a page
 * laid out sideways comes out sideways, and one made of vector shapes only gives nothing; a font that is not embedded
 * and names a predefined CJK character map reads as nothing too. Add PDF.js's cMaps / a canvas if either turns up.
 */
export interface Pdf {
  pages: number;
  /** The text in reading order, one line per line of the page, pages separated by a form feed. */
  text(maxPages?: number): Promise<string>;
  /** The first `pages` pages as pictures, where a page is one. */
  pictures(pages?: number): Promise<{ data: string; mimeType: string }[]>;
  /** Title, Author, Subject, Keywords, Creator, Producer and the custom entries, as the file states them. */
  props(): Promise<Record<string, string>>;
}

const MAX_SIDE = 1400, PAGE_AT_LEAST = 300_000; // pixels: smaller than that is a logo or a stamp, not a page

export async function openPdf(bytes: Uint8Array): Promise<Pdf> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes)); // a copy: PDF.js takes the buffer it is given
  return {
    pages: pdf.numPages,
    async text(maxPages = Infinity) {
      const out: string[] = [];
      for (let p = 1; p <= Math.min(maxPages, pdf.numPages); p++) out.push(lines((await (await pdf.getPage(p)).getTextContent()).items as Item[]));
      return out.join("\n\f");
    },
    async pictures(pages = 2) {
      const out: { data: string; mimeType: string }[] = [];
      for (let p = 1; p <= Math.min(pages, pdf.numPages); p++) {
        const all = await extractImages(pdf, p).catch(() => []);
        const big = all.sort((a, b) => b.width * b.height - a.width * a.height)[0];
        if (big && big.width * big.height >= PAGE_AT_LEAST) out.push({ data: jpeg(big).toString("base64"), mimeType: "image/jpeg" });
      }
      return out;
    },
    async props() {
      const info = ((await pdf.getMetadata().catch(() => null))?.info ?? {}) as Record<string, unknown>;
      const flat = { ...(info.Custom as Record<string, unknown> | undefined), ...info };
      return Object.fromEntries(Object.entries(flat).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k, (v as string).trim()]));
    },
  };
}

interface Item { str?: string; transform?: number[]; width?: number; height?: number; hasEOL?: boolean }

/**
 * Text pieces → lines. PDF.js gives the pieces in the order the file draws them, each with where it sits: a piece on
 * another line starts a new line, and a gap on the same line is a space — the cells of a table row would otherwise run
 * together (「生产人员12 15」 must not read 「生产人员1215」).
 */
export function lines(items: Item[]): string {
  let out = "", y: number | null = null, end = 0;
  for (const it of items) {
    if (typeof it.str !== "string" || !it.transform) continue;
    const x = it.transform[4], ty = it.transform[5], h = it.height || Math.abs(it.transform[3]) || 10;
    if (it.str) {
      if (y !== null && Math.abs(ty - y) > h * 0.5) { if (out && !out.endsWith("\n")) out += "\n"; }
      else if (y !== null && x - end > h * 0.25 && out && !/\s$/.test(out) && !/^\s/.test(it.str)) out += " ";
      out += it.str;
      y = ty; end = x + (it.width ?? 0);
    }
    if (it.hasEOL && out && !out.endsWith("\n")) out += "\n";
  }
  return out;
}

/** A page picture, shrunk by whole pixels to at most MAX_SIDE a side, as JPEG. Exported for tests. */
export function jpeg(img: { data: Uint8ClampedArray | Uint8Array; width: number; height: number; channels: number }): Buffer {
  const k = Math.max(1, Math.ceil(Math.max(img.width, img.height) / MAX_SIDE)), w = Math.floor(img.width / k), h = Math.floor(img.height / k), c = img.channels;
  const out = Buffer.alloc(w * h * 4, 255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sum = [0, 0, 0];
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
      const i = ((y * k + dy) * img.width + x * k + dx) * c;
      for (let ch = 0; ch < 3; ch++) sum[ch] += img.data[i + (c >= 3 ? ch : 0)]; // one channel is grey
    }
    const o = (y * w + x) * 4;
    for (let ch = 0; ch < 3; ch++) out[o + ch] = Math.round(sum[ch] / (k * k));
  }
  return Buffer.from(encode({ data: out, width: w, height: h }, 80).data);
}
