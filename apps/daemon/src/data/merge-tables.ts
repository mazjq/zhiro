import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Listing, Source, SourceConfig, SourceContext } from "./types.js";
import { FIELDS, applyTo, cohortsOf, columnsOf, listingsFromTable, parseDeadline, type Columns, type Field, type Table } from "./sheet.js";
import { companyKey } from "./catalog.js";

/**
 * Several tables read as one (2026-12-29). Sheets of the same season repeat each other: subscribed one by one, three of
 * them made 24,891 batches of which about 12,000 posts were there twice; merged before they are filed, 16,072. The first
 * table's rows stay as they are; a later table fills the cells they left blank and adds the recruitments they lack.
 * Nothing downstream knows: what comes out is one table.
 *
 * Two rows are the same recruitment when they cite the same announcement, or when the company, the kind (校招 / 实习) and
 * the cohort agree, they were entered within a fortnight and their posts read alike (200 merged pairs judged blind: 1
 * wrong). Rows of one table are never merged with each other, and a match is not passed on (a~b, b~c does not make a~c).
 */
const DAYS_APART = 14, POSTS_ALIKE = 0.6;
const ENTERED = /^(更新时间|录入日期|更新日期|发布时间|发布日期|录入时间)$/;
/** Not a job: a campus ambassador, a contest, a training camp. */
const NOT_A_JOB = /大使|商赛|训练营/, A_JOB = /实习|秋|春|校招/;

/** A row by what its cells mean; what is kept on disk as the table's last good copy. */
export interface Row { id: string; entered: string; cells: Partial<Record<Field, string>> }

export function rowsOf(table: Table, columns: Columns): Row[] {
  const dated = table.headers.find((h) => ENTERED.test(h));
  return table.rows.map((r) => {
    const cells: Row["cells"] = {};
    for (const f of Object.keys(columns) as Field[]) {
      const text = r.get(columns[f]!), v = f === "applyUrl" ? applyTo(text, r.get(columns[f]!, "link")) : f === "noticeUrl" ? r.get(columns[f]!, "link") || text : text;
      if (v) cells[f] = v;
    }
    const d = /(\d{4})\D(\d{1,2})\D(\d{1,2})/.exec(dated ? r.get(dated) : "");
    return { id: r.id, entered: d ? `${d[1]}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}` : "", cells };
  });
}

/** One announcement, however its link was shared: the address without what sharing adds. "" for a site's front page. */
export function noticeKey(s: string): string {
  let u: URL;
  try { u = new URL(/https?:\/\/[^\s，,）)]+/.exec(s)?.[0] ?? ""); } catch { return ""; }
  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  if (host === "mp.weixin.qq.com") {
    if (/^\/s\/[\w-]{16,}/.test(u.pathname)) return host + u.pathname.slice(0, 25);
    const q = ["__biz", "mid", "idx", "sn"].map((k) => u.searchParams.get(k) ?? "");
    return q[0] && q[1] ? `${host}/s?${q.join("|")}` : "";
  }
  const shared = /^(utm_|spread|from|scene|chksm|locale|_|sharer|nwr|poc|sessionid|click|mpshare|srcid|xsec|share|token)/;
  const q = [...u.searchParams].filter(([k]) => !shared.test(k)).map(([k, v]) => `${k}=${v}`).sort().join("&"), path = u.pathname.replace(/\/$/, "");
  return path.length < 12 && !q ? "" : host + path + (q ? `?${q}` : "") + (/job|position|detail/.test(u.hash) ? u.hash : "");
}

const flat = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** the pairs of neighbouring characters in a text */
const pairs = (s: string) => { const f = flat(s), out = new Set<string>(f.length === 1 ? [f] : []); for (let i = 0; i < f.length - 1; i++) out.add(f.slice(i, i + 2)); return out; };
const alike = (a: Set<string>, b: Set<string>) => { const [s, l] = a.size < b.size ? [a, b] : [b, a]; let n = 0; for (const x of s) if (l.has(x)) n++; return s.size ? n / s.size : 0; };
const apart = (a: string, b: string) => (a && b ? Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000 : Infinity);
const kindsOf = (batch: string) => { const k = [/实习/, /秋|提前批/, /春/, /社招/].flatMap((re, i) => (re.test(batch) ? [i] : [])); return k.length ? k : [-1]; };
/** Nothing said: punctuation, or 「无」. */
const blank = (s: string | undefined) => !(s ?? "").replace(/[\s/\\\-—_.。、无]/g, "");
const bare = (name: string) => flat(name).replace(/(股份)?有限(责任)?公司|集团|控股|股份|科技|技术|中国/g, "");

interface Seen { row: Row; also: Row[]; company: string; name: string; link: string; posts: Set<string>; kinds: number[]; years: number[] | null }

export function mergeRows(tables: Row[][], companyOf: (name: string) => string = companyKey): Row[] {
  const seen = (row: Row): Seen => {
    const c = row.cells, company = (c.company ?? "").trim();
    return { row, also: [], company: companyOf(company), name: bare(company), link: noticeKey(c.noticeUrl ?? ""), posts: pairs(c.positions ?? ""), kinds: kindsOf(c.batch ?? ""), years: cohortsOf(c.cohort ?? "") };
  };
  const out: Seen[] = [], byLink = new Map<string, Seen[]>(), byCompany = new Map<string, Seen[]>();
  const put = (m: Map<string, Seen[]>, k: string, x: Seen) => { const l = m.get(k); if (l) l.push(x); else m.set(k, [x]); };
  const add = (x: Seen) => { out.push(x); if (x.link) put(byLink, x.link, x); if (x.company) put(byCompany, x.company, x); };
  // the company's own name first, then one name inside the other (a short name, a subsidiary), then the likest posts
  const near = (a: Seen, b: Seen) => (a.company === b.company ? 2 : a.name.length > 1 && b.name.length > 1 && (a.name.includes(b.name) || b.name.includes(a.name)) ? 1 : 0);
  const best = (from: Seen[], r: Seen) => from.map((x) => ({ x, near: near(x, r), alike: alike(x.posts, r.posts), days: apart(x.row.entered, r.row.entered) }))
    .sort((a, b) => b.near - a.near || b.alike - a.alike || (a.days === b.days ? 0 : a.days - b.days) || (a.x.row.id < b.x.row.id ? -1 : 1))[0];
  const match = (r: Seen): Seen | undefined => {
    const cited = r.link ? best(byLink.get(r.link) ?? [], r) : undefined;
    if (cited) return cited.x;
    const same = best((byCompany.get(r.company) ?? []).filter((x) => x.kinds.some((k) => r.kinds.includes(k)) && apart(x.row.entered, r.row.entered) <= DAYS_APART && (!x.years || !r.years || x.years.some((y) => r.years!.includes(y)))), r);
    return same && same.alike >= POSTS_ALIKE ? same.x : undefined;
  };
  tables.forEach((rows, n) => {
    if (!n) { rows.map(seen).forEach(add); return; }
    const fresh: Seen[] = [];
    // by id, so that the order a table happens to be sorted in changes nothing
    for (const r of rows.filter((r) => r.cells.company?.trim() && !(NOT_A_JOB.test(r.cells.batch ?? "") && !A_JOB.test(r.cells.batch ?? ""))).sort((a, b) => (a.id < b.id ? -1 : 1)).map(seen)) {
      const x = match(r);
      if (x) x.also.push(r.row); else fresh.push(r);
    }
    fresh.forEach(add);
  });
  return out.map(({ row, also }) => {
    if (!also.length) return row;
    const cells = { ...row.cells };
    for (const f of Object.keys(FIELDS) as Field[]) if (blank(cells[f])) { const v = also.find((r) => !blank(r.cells[f]))?.cells[f]; if (v) cells[f] = v; }
    // 「招满为止」 in one and a date in another: the date
    if (!parseDeadline(cells.deadline ?? "").closesAt) { const d = also.find((r) => parseDeadline(r.cells.deadline ?? "").closesAt); if (d) cells.deadline = d.cells.deadline; }
    return { ...row, cells };
  });
}

/** Rows as the one table a reader hands on, its columns named by what they mean. */
export const tableOf = (rows: Row[]): { table: Table; columns: Columns } => {
  const fields = Object.keys(FIELDS) as Field[];
  return { table: { headers: fields, rows: rows.map((r) => ({ id: r.id, get: (h: string) => r.cells[h as Field] ?? "" })) }, columns: Object.fromEntries(fields.map((f) => [f, f])) as Columns };
};

/** Tables read together with the subscription's own: `also` in the subscription. */
export interface AlsoTable { url: string; name?: string; columns?: Columns }
export const alsoOf = (cfg: SourceConfig): AlsoTable[] => (Array.isArray(cfg.also) ? (cfg.also as AlsoTable[]) : []);

/** The last good copy of one table, and the smaller size it has shown since, if it has. */
interface Kept { at: string; rows: Row[]; less?: { rows: number; at: string } }
const LESS = 0.7, FROM = 50, BELIEVE_AFTER_MS = 12 * 3600_000;

/**
 * Every table of the subscription, merged. Each is judged alone: one that cannot be read, lost a column, or came back
 * with less than 70% of its rows is taken from its last good copy — its posts must not close, and in the merged total
 * the loss would not show. `note` says so. A smaller size still there half a day later is the new size.
 */
export async function readMerged(src: Source, cfg: SourceConfig, ctx: SourceContext, dir: string, companyOf?: (name: string) => string, now = Date.now()): Promise<{ listings: Listing[]; note: string }> {
  mkdirSync(dir, { recursive: true });
  const parts: AlsoTable[] = [{ url: cfg.url ?? "", columns: cfg.columns as Columns | undefined }, ...alsoOf(cfg)], tables: Row[][] = [], notes: string[] = [], failed: unknown[] = [];
  for (const [i, p] of parts.entries()) {
    const file = join(dir, `${cfg.id}-${src.siteKey?.(p.url).replace(/\W+/g, "-") ?? i}.json.gz`), name = p.name || (i ? `第 ${i + 1} 张表` : "第 1 张表");
    const kept: Kept | null = existsSync(file) ? JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) : null;
    const save = (k: Kept) => { writeFileSync(`${file}.tmp`, gzipSync(JSON.stringify(k))); renameSync(`${file}.tmp`, file); };
    try {
      const table = await src.table!({ ...cfg, url: p.url }, ctx), rows = rowsOf(table, columnsOf(table, p.columns));
      const at = new Date(now).toISOString(), less = kept && kept.rows.length >= FROM && rows.length < kept.rows.length * LESS ? kept.less : undefined;
      if (!rows.length) throw new Error("EMPTY_TABLE: 表格读到了，但一行都没有");
      if (kept && kept.rows.length >= FROM && rows.length < kept.rows.length * LESS && !(less && Math.abs(less.rows - rows.length) <= less.rows * 0.1 && now - Date.parse(less.at) >= BELIEVE_AFTER_MS)) {
        save({ ...kept, less: less && Math.abs(less.rows - rows.length) <= less.rows * 0.1 ? less : { rows: rows.length, at } });
        notes.push(`SHRUNK: ${name}这次只有 ${rows.length} 行（上次 ${kept.rows.length}），先用 ${kept.at.slice(0, 10)} 的`);
        tables.push(kept.rows);
      } else { save({ at, rows }); tables.push(rows); }
    } catch (e: any) {
      if (!kept) throw e; // never read before: merged without it, its posts would be missing and nobody would know
      failed.push(e);
      const why = String(e?.message ?? e), code = /^[A-Z_]{4,}: /.exec(why)?.[0] ?? "";
      notes.push(`${code}${name}没读到（${why.slice(code.length, code.length + 120)}），先用 ${kept.at.slice(0, 10)} 的`);
      tables.push(kept.rows);
    }
  }
  if (failed.length === parts.length) throw failed[0]; // nothing was read: a failure, tried again soon
  const { table, columns } = tableOf(mergeRows(tables, companyOf));
  return { listings: listingsFromTable(table, { ...cfg, columns: columns as Record<string, string> }, "汇总表"), note: notes.sort((a, b) => Number(/^[A-Z_]{4,}: /.test(b)) - Number(/^[A-Z_]{4,}: /.test(a))).join("；") };
}

/**
 * What a table says twice about one thing is said once. Rows of one batch often repeat a post with another city, and a
 * company's 性质 or 行业 differs from row to row: whichever row came last won, so every read rewrote about 3,600 posts
 * back and forth. One post: all its cities, the first 学历 and 专业 stated. One company: the first 性质 and 行业.
 */
export function settle(listings: Listing[], companyOf: (name: string) => string = companyKey): Listing[] {
  const each = (key: (l: Listing) => string, f: (same: Listing[]) => void) => {
    const m = new Map<string, Listing[]>();
    for (const l of listings) { const k = key(l), g = m.get(k); if (g) g.push(l); else m.set(k, [l]); }
    for (const g of m.values()) if (g.length > 1) f(g);
  };
  each((l) => companyOf(l.company), (g) => { const companyType = g.find((l) => l.companyType)?.companyType, industry = g.find((l) => l.industry)?.industry; for (const l of g) Object.assign(l, { companyType, industry }); });
  each((l) => [l.company, l.cohort, l.batch, l.title].join("|"), (g) => {
    const locations = [...new Set(g.flatMap((l) => l.locations))], degreeReq = g.find((l) => l.degreeReq)?.degreeReq, majorReq = g.find((l) => l.majorReq)?.majorReq;
    for (const l of g) Object.assign(l, { locations, degreeReq, majorReq });
  });
  return listings;
}
