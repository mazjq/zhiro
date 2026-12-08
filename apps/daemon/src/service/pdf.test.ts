/** PDFs are read in this process: text line by line, properties, and a scanned page as a picture. */
import { describe, it, expect } from "vitest";
import { decode } from "jpeg-js";
import { jpeg, lines, openPdf } from "./pdf.js";

/** A PDF file from its objects (1 = the catalog), with a correct cross-reference table. */
function file(objs: (string | Buffer)[], info?: number): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")], at: number[] = [];
  let pos = parts[0].length;
  objs.forEach((o, i) => { at.push(pos); const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.isBuffer(o) ? o : Buffer.from(o, "latin1"), Buffer.from("\nendobj\n")]); parts.push(b); pos += b.length; });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${info ? ` /Info ${info} 0 R` : ""} >>\nstartxref\n${pos}\n%%EOF\n`;
  return Buffer.concat([...parts, Buffer.from(xref)]);
}
const stream = (dict: string, body: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${body.length} >>\nstream\n`), body, Buffer.from("\nendstream")]);
const page = (resources: string) => ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents 5 0 R >>`];

describe("reading a PDF in process", () => {
  it("text comes line by line, the cells of a row apart; the properties as the file states them", async () => {
    // a row of three cells drawn one after another, then a second line
    const draw = "BT /F1 12 Tf 72 700 Td (Staff) Tj 120 0 Td (12) Tj 60 0 Td (15) Tj -180 -20 Td (Total 27) Tj ET";
    const pdf = await openPdf(file([...page("/Font << /F1 4 0 R >>"), "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", stream("", Buffer.from(draw)), "<< /Title (Resume v6) /Author (Someone) /Producer (reportlab) >>"], 6));
    expect(pdf.pages).toBe(1);
    expect((await pdf.text()).trim().split("\n")).toEqual(["Staff 12 15", "Total 27"]);
    expect(await pdf.props()).toMatchObject({ Title: "Resume v6", Author: "Someone", Producer: "reportlab" });
    expect(await pdf.pictures()).toEqual([]);
  });

  it("a page that is one picture (a scan) gives that picture, shrunk; a logo is not a page", async () => {
    const w = 1600, h = 1200, rgb = Buffer.alloc(w * h * 3, 200);
    for (let i = 0; i < w * 3; i++) rgb[i] = 10; // a dark first row, to see the picture is the one drawn
    const scan = await openPdf(file([...page("/XObject << /Im1 4 0 R >>"), stream(`/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8`, rgb), stream("", Buffer.from("q 595 0 0 446 0 396 cm /Im1 Do Q"))]));
    expect((await scan.text()).trim()).toBe("");
    const pics = await scan.pictures();
    expect(pics).toHaveLength(1);
    expect(pics[0].mimeType).toBe("image/jpeg");
    const img = decode(Buffer.from(pics[0].data, "base64"));
    expect([img.width, img.height]).toEqual([800, 600]); // halved: at most 1400 a side
    expect(img.data[0]).toBeLessThan(120); expect(img.data[4 * 800 * 300]).toBeGreaterThan(180);
    const logo = await openPdf(file([...page("/XObject << /Im1 4 0 R >>"), stream("/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8", Buffer.alloc(64 * 64 * 3, 90)), stream("", Buffer.from("q 64 0 0 64 0 0 cm /Im1 Do Q"))]));
    expect(await logo.pictures()).toEqual([]);
  });

  it("what is not a PDF is refused, not read as an empty one", async () => {
    await expect(openPdf(Buffer.from("this is not a pdf at all"))).rejects.toThrow();
  });

  it("pieces on one line are one line; a gap between two is a space, touching pieces are not split", () => {
    const at = (str: string, x: number, y: number, width: number) => ({ str, transform: [10, 0, 0, 10, x, y], width, height: 10 });
    expect(lines([at("生产人员", 70, 500, 40), at("12", 200, 500, 12), at("15", 300, 500, 12), at("员工总计", 70, 480, 40), at("204", 300, 480, 18)])).toBe("生产人员 12 15\n员工总计 204");
    expect(lines([at("控制", 70, 500, 20), at("算法", 90, 500, 20)])).toBe("控制算法");
  });

  it("a grey picture and a wide one come out as JPEG within the limit", () => {
    const wide = decode(jpeg({ data: new Uint8Array(2800 * 100).fill(128), width: 2800, height: 100, channels: 1 }));
    expect([wide.width, wide.height]).toEqual([1400, 50]);
    expect(Math.abs(wide.data[0] - 128)).toBeLessThan(6);
  });
});
