import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db.js";
import { sources } from "./readers/index.js";
import { addSource, removeAlso } from "./subscriptions.js";
import { cohortsOf, tableToListings, type Table } from "./sheet.js";
import { mergeRows, noticeKey, settle, type Row } from "./merge-tables.js";
import { runSource } from "./sync.js";
import type { DataContext, Listing, Source } from "./types.js";

const row = (id: string, entered: string, cells: Row["cells"]): Row => ({ id, entered, cells: { cohort: "2027届", batch: "秋招", ...cells } });
const POSTS = "控制算法工程师、电机驱动工程师、嵌入式软件工程师";

describe("several tables as one", () => {
  it("the same recruitment is one row: the first table's cells stay, blanks and dates come from the others", () => {
    const a = row("a1", "2026-09-10", { company: "示例重工", positions: POSTS, major: "/", deadline: "招满为止", noticeUrl: "https://mp.weixin.qq.com/s/AbCdEfGhIjKlMnOpQrStUv?scene=1", cities: "南京" });
    const cited = row("b1", "2026-11-30", { company: "示例重工集团", positions: "管培生", major: "自动化", deadline: "2026-10-31", noticeUrl: "https://mp.weixin.qq.com/s/AbCdEfGhIjKlMnOpQrStUv#rd", cities: "上海" });
    const out = mergeRows([[a], [cited]]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "a1", cells: { company: "示例重工", positions: POSTS, major: "自动化", deadline: "2026-10-31", cities: "南京" } });
  });
  it("without a shared notice: company, kind, cohort, a fortnight and like posts must all agree", () => {
    const a = row("a1", "2026-09-10", { company: "示例重工有限公司", positions: POSTS });
    const same = (o: Partial<Row>, cells: Row["cells"] = {}) => mergeRows([[a], [{ ...row("b1", "2026-09-15", { company: "示例重工", positions: "嵌入式软件工程师，控制算法工程师", ...cells }), ...o }]]).length === 1;
    expect(same({})).toBe(true);
    expect(same({ entered: "2026-10-15" })).toBe(false);
    expect(same({}, { positions: "行政专员、会计" })).toBe(false);
    expect(same({}, { batch: "日常实习" })).toBe(false);
    expect(same({}, { cohort: "26届" })).toBe(false);
    expect(same({}, { cohort: "26届-29届" })).toBe(true);
    expect(same({}, { company: "另一家重工" })).toBe(false);
  });
  it("rows of one table are never merged with each other; what is not a job is not added", () => {
    const twice = [row("b1", "2026-09-10", { company: "示例重工", positions: POSTS }), row("b2", "2026-09-11", { company: "示例重工", positions: POSTS })];
    expect(mergeRows([[], twice])).toHaveLength(2);
    expect(mergeRows([[], [row("b3", "2026-09-10", { company: "示例重工", batch: "校园大使" }), row("b4", "2026-09-10", { company: "示例重工", batch: "校园大使、日常实习" })]]).map((r) => r.id)).toEqual(["b4"]);
  });
  it("one notice has one key however it was shared; a site's front page has none", () => {
    expect(noticeKey("https://jobs.example.com/campus/notice/12?utm_source=x&id=3")).toBe(noticeKey("https://www.jobs.example.com/campus/notice/12/?id=3&from=y"));
    expect(noticeKey("https://jobs.example.com/")).toBe("");
    expect(noticeKey("见附件")).toBe("");
  });
  it("cohort cells: years, short years, ranges; 不限 and nothing name none", () => {
    expect([cohortsOf("2025届、2026届"), cohortsOf("27届"), cohortsOf("26届-29届"), cohortsOf("27届－30届"), cohortsOf("2026、2027届"), cohortsOf("不限届"), cohortsOf("")])
      .toEqual([[2025, 2026], [2027], [2026, 2027, 2028, 2029], [2027, 2028, 2029, 2030], [2026, 2027], null, null]);
  });
  it("a sentence that fills the 专业 column is not a requirement; a short common one is", () => {
    const table = (major: string): Table => ({ headers: ["公司", "专业"], rows: Array.from({ length: 60 }, (_, i) => ({ id: `r${i}`, get: (h: string) => (h === "公司" ? `示例${i}` : i < 50 ? major : "自动化") })) });
    const majors = (m: string) => new Set(tableToListings(table(m), { company: "公司", major: "专业" }, {}).map((l) => l.majorReq));
    expect(majors("专业对应哪些岗位请看本文档开头的第八点说明")).toEqual(new Set(["", "自动化"]));
    expect(majors("专业不限")).toEqual(new Set(["专业不限", "自动化"]));
  });
  it("one post said twice is said once, so a second read changes nothing", () => {
    const l = (o: Partial<Listing>): Listing => ({ externalId: "1", url: "", title: "控制算法工程师", company: "示例重工", locations: [], publisher: "表", grade: "聚合", isOriginal: false, confidence: 0.7, ...o });
    const [a, b] = settle([l({ locations: ["南京"], companyType: "民企" }), l({ locations: ["上海"], degreeReq: "硕士", companyType: "央国企" })]);
    for (const x of [a, b]) expect(x).toMatchObject({ locations: ["南京", "上海"], degreeReq: "硕士", companyType: "民企" });
  });
});

describe("a subscription of several tables", () => {
  let tables: Record<string, () => string[]> = {};
  const T = (names: string[]): Table => ({ headers: ["公司", "岗位", "更新时间"], rows: names.map((n) => ({ id: n, get: (h) => (h === "公司" ? n : h === "岗位" ? "控制算法工程师" : "2026-09-10") })) });
  const sheet: Source = { id: "shared", name: "示例表", mode: "pull", describe: "测试用", aggregate: true, detect: (u) => u.startsWith("https://sheets.example/"), siteKey: (u) => new URL(u).pathname, table: async (c) => T(tables[c.url!]()), fetch: async () => { throw new Error("not used"); } };
  afterEach(() => { delete sources.shared; });
  const names = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}重工`);
  const A = "https://sheets.example/a", B = "https://sheets.example/b", columns = { company: "公司", positions: "岗位" };

  it("a table that fails or shrinks is read from its last good copy: nothing closes, and the run says so", async () => {
    sources.shared = sheet;
    const dir = mkdtempSync(join(tmpdir(), "zhiro-merge-")), db = openDb(join(dir, "t.db"));
    mkdirSync(join(dir, "config"));
    const ctx: DataContext = { db, vault: dir, sources: [] };
    const { id } = addSource(ctx, { url: A, name: "汇总", columns });
    expect(addSource(ctx, { url: B, name: "乙表", columns, into: id }).id).toBe(id);
    expect(addSource(ctx, { url: B, name: "乙表" }).id).toBe(id); // it is subscribed already
    const open = () => (db.prepare("select count(*) n from position where status = 'open'").get() as { n: number }).n;
    const last = () => (db.prepare("select error from scan_run order by started_at desc, rowid desc limit 1").get() as { error: string }).error;

    tables = { [A]: () => names("甲", 100), [B]: () => [...names("甲", 40), ...names("乙", 60)] };
    expect((await runSource(ctx, id)).ok).toBe(true);
    expect([open(), last()]).toEqual([160, ""]); // 40 of the second table's are the first's

    tables[B] = () => { throw new Error("TIMEOUT: 没有回应"); };
    await runSource(ctx, id);
    expect(open()).toBe(160);
    expect(last()).toMatch(/^TIMEOUT: 乙表没读到/);

    tables = { [A]: () => names("甲", 40), [B]: () => [...names("甲", 40), ...names("乙", 60)] };
    await runSource(ctx, id);
    expect(open()).toBe(160);
    expect(last()).toMatch(/^SHRUNK: 第 1 张表这次只有 40 行/);

    tables = { [A]: () => { throw new Error("TIMEOUT: 甲"); }, [B]: () => { throw new Error("TIMEOUT: 乙"); } };
    expect(await runSource(ctx, id)).toMatchObject({ ok: false });

    removeAlso(ctx, id, B);
    expect(ctx.sources[0].also).toBeUndefined();
  });
});
