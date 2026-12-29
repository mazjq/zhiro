import { updateConfig } from "../config.js";
import { sourceFor, covers, companyNo } from "./readers/index.js";
import type { DataContext, SourceConfig } from "./types.js";
import type { Columns } from "./sheet.js";
import { alsoOf } from "./merge-tables.js";

/**
 * Subscriptions: the user's configuration of a reader — `sources:` in <vault>/config/jobos.yaml. The file stays the
 * authority; this module is the only code that writes that key.
 */
function write(vault: string, list: SourceConfig[]): void {
  updateConfig(vault, (doc) => { doc.sources = list; }); // a crash mid-write leaves the old file, not half of a new one
}

/** Replace the whole list (in the file and in memory). */
export function saveSources(ctx: DataContext, list: SourceConfig[]): void {
  write(ctx.vault, list);
  // a subscription that is gone stops being scheduled now — left sleeping until its next turn, it would be found
  // "already scheduled" if the same table came back today, and that table would not be read until tomorrow
  const kept = new Set(list.map((c) => c.id));
  for (const c of ctx.sources) if (!kept.has(c.id)) ctx.workflows?.end(`source_scan:${c.id}`);
  ctx.sources.splice(0, ctx.sources.length, ...list);
  ctx.onSourcesChanged?.();
}

/**
 * The subscription that already reads the company a link stands for (国聘: a post's page, the company's page — either
 * reads the company's whole list). Told from what is known, not from names: the company's number where the link
 * carries it, else the post itself being on the list of a subscription that reads a company. A post nobody lists yet
 * is subscribed by its link; the start-up tidy then keeps one subscription per company number.
 */
export function readsPostOf(ctx: DataContext, url: string): SourceConfig | undefined {
  const src = sourceFor(url), no = src?.forCompany?.(url);
  if (!no) return undefined;
  const live = ctx.sources.filter((c) => c.source === src!.id && c.enabled !== false && companyNo(c) !== null);
  if (typeof no === "string") return live.find((c) => companyNo(c) === no);
  const post = src!.postOf?.(url);
  if (!post) return undefined;
  const by = new Set((ctx.db.prepare("select s.config_id id from source_listing l join position_seen s on s.position_id = l.position_id where l.provider = ? and l.external_id = ?").all(src!.id, post) as { id: string }[]).map((r) => r.id));
  return live.find((c) => by.has(c.id));
}

/** Subscribe to the site a URL points at. One subscription per site: a second link into the same site, into one part of a site read whole, or to a company whose list a subscription already reads, returns the existing one (was 155 duplicates). */
export function addSource(ctx: DataContext, p: { url: string; name: string; cohort?: string; batch?: string; everyHours?: number; auto?: boolean; columns?: Columns; into?: string }): { id: string; source: string } {
  p = { ...p, url: p.url.trim() };
  const src = sourceFor(p.url, true);
  if (!src) throw Object.assign(new Error(`UNSUPPORTED_URL: no pull source detects ${p.url}`), { code: "UNSUPPORTED_URL" });
  const same = ctx.sources.find((c) => (c.url && covers(c.url, p.url)) || alsoOf(c).some((t) => covers(t.url, p.url))) ?? readsPostOf(ctx, p.url);
  if (same) return { id: same.id, source: same.source };
  if (p.into) { // another table of the same kind: read with that one, and merged into it
    const main = ctx.sources.find((c) => c.id === p.into);
    if (!main) throw Object.assign(new Error(`NOT_FOUND: 没有这个订阅：${p.into}`), { code: "NOT_FOUND" });
    if (!src.table || main.source !== src.id) throw Object.assign(new Error("BAD_TABLE: 只有同一种表格才能并到一个订阅里"), { code: "BAD_TABLE" });
    saveSources(ctx, ctx.sources.map((c) => (c === main ? { ...c, also: [...alsoOf(c), { url: p.url, name: p.name, ...(p.columns ? { columns: p.columns } : {}) }] } : c)));
    return { id: main.id, source: main.source };
  }
  const base = `${src.id}-${p.name.replace(/[^\w一-鿿]+/g, "").slice(0, 20) || "src"}`;
  let id = base;
  for (let i = 2; ctx.sources.some((c) => c.id === id); i++) id = `${base}-${i}`;
  const entry: SourceConfig = { id, source: src.id, name: p.name, url: p.url, cohort: p.cohort, batch: p.batch, everyHours: p.everyHours ?? 24, enabled: true, ...(p.auto ? { auto: true } : {}), ...(p.columns && src.table ? { columns: p.columns } : {}) };
  write(ctx.vault, [...ctx.sources, entry]);
  ctx.sources.push(entry);
  ctx.onSourcesChanged?.();
  return { id, source: src.id };
}

/** Stop reading one of the tables merged into a subscription; what only it brought closes at the next read. */
export function removeAlso(ctx: DataContext, id: string, url: string): SourceConfig {
  const cfg = ctx.sources.find((c) => c.id === id), left = cfg && alsoOf(cfg).filter((t) => !covers(t.url, url));
  if (!cfg || left!.length === alsoOf(cfg).length) throw Object.assign(new Error(`NOT_FOUND: 订阅 ${id} 里没有并入这张表`), { code: "NOT_FOUND" });
  saveSources(ctx, ctx.sources.map((c) => (c === cfg ? { ...c, also: left!.length ? left : undefined } : c)));
  return cfg;
}

/** Unsubscribe. What the subscription had brought in is the caller's to clear (the posts a person holds must stay). */
export function removeSource(ctx: DataContext, id: string): SourceConfig {
  const cfg = ctx.sources.find((c) => c.id === id);
  if (!cfg) throw Object.assign(new Error(`NOT_FOUND: 没有这个订阅：${id}`), { code: "NOT_FOUND" });
  saveSources(ctx, ctx.sources.filter((c) => c.id !== id));
  return cfg;
}
