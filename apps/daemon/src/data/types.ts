/**
 * Data-source contract.
 *
 * Borrowed conventions, deliberately:
 *  - Field names follow schema.org/JobPosting (title, hiringOrganization→company, jobLocation→locations,
 *    datePosted, validThrough, employmentType, identifier→externalId, url) so listings from any site map 1:1
 *    onto the JSON-LD most career pages already emit.
 *  - Source shape follows career-ops' provider contract (`id`, optional `detect`, `fetch(config, ctx)`), so the
 *    ~90 vendored providers can be wrapped without adapters, and ctx carries the same http helpers.
 *  - Three kinds of data (ARCHITECTURE §6): sources produce *observations* (immutable snapshot files +
 *    source_listing rows); ingest normalizes them into *state* (campaign/position in SQLite); *knowledge*
 *    (研报/画像/简历) is file-canonical and never written by a source.
 */
import type { Static } from "@zhiro/contracts";
import { Grade } from "@zhiro/contracts";
import type { Db } from "../db.js";
import type { Table } from "./sheet.js";

export type GradeT = Static<typeof Grade>;

export interface Listing {
  /** provider-scoped stable id (schema.org identifier). Falls back to url when the source has none. */
  externalId: string;
  url: string;
  /** the announcement page when it differs from the apply link */
  noticeUrl?: string;
  title: string;
  company: string;
  companyType?: string;
  industry?: string;
  orgUnit?: string;
  locations: string[];
  description?: string;
  employmentType?: string;
  datePosted?: string;
  /** schema.org validThrough — the application deadline when the source states one */
  validThrough?: string;
  deadlineText?: string;
  degreeReq?: string;
  majorReq?: string;
  /** 校招 extensions */
  cohort?: string;
  batch?: string;
  kind?: string;
  publisher: string;
  grade: GradeT;
  isOriginal: boolean;
  confidence: number;
  raw?: unknown;
}

export interface SourceContext {
  fetchJson(url: string, opts?: any): Promise<unknown>;
  fetchText(url: string, opts?: any): Promise<string>;
  sleep(ms: number): Promise<void>;
  maxPages?: number;
  signal?: AbortSignal;
  log(msg: string): void;
  /**
   * The reader found out something about the subscription that later reads should use (智联's campus id, a 飞书 link
   * widened past an ended project). Kept on the subscription when the read succeeds (sync.ts).
   */
  learn?(patch: Partial<SourceConfig>): void;
  /**
   * The description the library already holds for a post of this reader, by the post's own id: a reader whose list
   * carries no description asks the site for one post at a time, and need not ask again for a post it has (sync.ts).
   */
  have?(externalId: string): string | undefined;
}

/** One configured instance of a source (a row under `sources:` in jobos.yaml). */
export interface SourceConfig {
  id: string;
  source: string;
  name?: string;
  url?: string;
  cohort?: string;
  batch?: string;
  kind?: string;
  keywords?: string[];
  maxPages?: number;
  /** hours between pulls; 0 = manual only */
  everyHours?: number;
  enabled?: boolean;
  /** a table subscription: which column is read as what (data/sheet.ts Columns); absent = the built-in 17-column layout */
  columns?: Record<string, string>;
  /** tables read together with this one and merged into it before anything is filed (merge-tables.ts) */
  also?: { url: string; name?: string; columns?: Record<string, string> }[];
  [k: string]: unknown;
}

/**
 * A read that stopped before the end of the list (a page cap, the site's own total not reached). Its posts are filed,
 * but nothing it did not see is closed: 2026-10-29, 中国核电 listed 1,126 posts, ten pages read 500 and the rest were
 * closed day after day. Kept on the array itself, so a pull shared through `pullOnce` carries it too.
 */
export function incomplete<T extends Listing[]>(listings: T, why: string): T {
  Object.defineProperty(listings, "incomplete", { value: why, enumerable: false });
  return listings;
}
export const incompleteWhy = (listings: Listing[]): string | undefined => (listings as Listing[] & { incomplete?: string }).incomplete;

/**
 * A group portal is subscribed once per unit that links it (中船: five institutes → one root, 1,262 posts each time).
 * Same key within six hours = the same answer, no second crawl. Listings carry no per-subscription data.
 */
const recentPulls = new Map<string, { at: number; listings: Listing[] }>();
export async function pullOnce(key: string, pull: () => Promise<Listing[]>): Promise<Listing[]> {
  const hit = recentPulls.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.listings;
  const listings = await pull();
  recentPulls.set(key, { at: Date.now(), listings });
  return listings;
}

export interface Source {
  id: string;
  /** what a person calls it */
  name: string;
  /** what a link to it looks like, for the person adding one */
  input?: string;
  /** the rows are someone's transcription of the postings (a 汇总表): never 官方, and a row carries no post id of its own */
  aggregate?: boolean;
  /** it reads a group's announcements and their station lists — there is no page per post to read a JD from */
  notices?: boolean;
  /** pull: daemon fetches on a schedule. push: something posts listings to us (bookmarklet, csv, webhook). */
  mode: "pull" | "push";
  describe: string;
  /** used by capture routing and by `detect`-style auto-config */
  detect?(url: string): boolean;
  /** A link that may be one of its own but need not be (a 飞书 /wiki/ page: a table, or a written notice): taken only when someone adds it. */
  accepts?(url: string): boolean;
  /** One site = one subscription: two URLs with the same key are the same career site (a job page vs the list page). */
  siteKey?(url: string): string;
  /** A link that names one part of a site: the key of the whole of it, whose subscription reads this part too (飞书招聘: the portal, for a link narrowed to one 招聘项目). */
  wholeKey?(url: string): string | undefined;
  /**
   * A link that stands for its company whichever page of the company it is (国聘: a post's page, the company's page):
   * subscribing to it reads the company's whole list. The company's number in that system where the link carries it,
   * else true (a post's page: the number is learned at the first read and kept as `rootId`).
   */
  forCompany?(url: string): string | boolean;
  /** A post's own page: the post's id, as its listing carries it (`externalId`). */
  postOf?(url: string): string | undefined;
  fetch?(config: SourceConfig, ctx: SourceContext): Promise<Listing[]>;
  /** what the library already knows that saves a request or gets past a blocked page (智联: a job's company number → its campus id) */
  hint?(config: SourceConfig, db: Db): Partial<SourceConfig> | null;
  /** a reader of tables hands the table over as it is: what a preview shows, and what `fetch` reads by the subscription's column mapping */
  table?(config: SourceConfig, ctx: SourceContext): Promise<Table>;
}

/**
 * What the data layer works with, and all it knows of the process around it: the database, the data directory, the
 * live list of subscriptions, and two things to call when something changed. No tools, no agent, no model.
 */
export interface DataContext {
  db: Db;
  vault: string;
  /** `sources:` of jobos.yaml, edited in place so every holder of the list sees the change */
  sources: SourceConfig[];
  /** schedules the daily pulls; absent in a one-shot run */
  workflows?: { ensure(kind: string, subjectId: string, idempotencyKey: string): string; end(idempotencyKey: string): void };
  /** a pull brought or closed posts: matching reruns */
  onDataChanged?(): void;
  /** a pull changed posts it had brought before (a date, a city, a post back up), and brought or closed none */
  onPostsEdited?(): void;
  /** a pull of this subscription has started (`running`), or is over (「更新情况」 shows it under way, then its result) */
  onPull?(configId: string, running: boolean): void;
  onSourcesChanged?(): void;
  /** a read failed because the address is wrong (sync.ts MOVED): someone should find the new one */
  onMoved?(configId: string, error: string): void;
  /** how far apart scheduled reads of one platform start (sync.ts; tests set 0) */
  platformGapMs?: number;
}
