import { moka } from "./moka.js";
import { beisen } from "./beisen.js";
import { feishuBase } from "./feishu-base.js";
import { feishuJobs } from "./feishu-jobs.js";
import { zhilian } from "./zhilian.js";
import { iguopin } from "./iguopin.js";
import { chnenergy } from "./chnenergy.js";
import { chng } from "./chng.js";
import { dayee } from "./dayee.js";
import { job51 } from "./job51.js";
import { kuaishou, xiaohongshu } from "./own-sites.js";
import { csv } from "./csv.js";
import { gaoxiaojob } from "./gaoxiaojob.js";
import { tupu360 } from "./tupu360.js";
import type { Source } from "../types.js";

/** A push source is registered for discovery/documentation; its listings arrive via a tool (listing.capture). */
export const capturePush: Source = { id: "capture", name: "任意页面抓取", mode: "push", describe: "任意招聘页/简章：书签一键捕获，或给 URL 由 daemon 抓取（公众号/就业网/官网），模型抽取岗位" };

/** The registry: a reader is in the system once it is in this list. */
export const sources: Record<string, Source> = Object.fromEntries([moka, beisen, feishuBase, feishuJobs, zhilian, iguopin, chnenergy, chng, dayee, job51, tupu360, kuaishou, xiaohongshu, gaoxiaojob, csv, capturePush].map((s) => [s.id, s]));

export function sourceFor(url: string): Source | undefined {
  return Object.values(sources).find((s) => s.detect?.(url));
}

/** "moka:voyah/146293" — the identity of a career site, whichever page of it a URL points at. */
export function siteKeyOf(url: string): string {
  const src = sourceFor(url);
  return src ? `${src.id}:${src.siteKey?.(url) ?? url}` : url;
}

/** The keys of the sites whose subscription reads what `url` points at: the site itself, then the whole of it where the link names one part. */
export function coverKeys(url: string): string[] {
  const src = sourceFor(url), whole = src?.wholeKey?.(url);
  return whole ? [siteKeyOf(url), `${src!.id}:${whole}`] : [siteKeyOf(url)];
}
/** Whether a subscription to `have` already reads what `url` points at. */
export const covers = (have: string, url: string): boolean => coverKeys(url).includes(siteKeyOf(have));
/**
 * Whether `have`, a subscription made for the company `name`, already reads what `url` does: both are links that stand
 * for that company in the same system. ponytail: the company is told by the subscription's name — a post a group's row
 * links from one of its units is read with that unit's subscription only; the reader's own company number is the upgrade.
 */
export function standsIn(have: { source: string; url?: string; name?: string; rootId?: unknown }, url: string, name: string): boolean {
  const src = sourceFor(url), a = src?.forCompany?.(url);
  if (!a || !name || have.source !== src!.id || have.name !== name || !have.url) return false;
  const b = companyNo(have);
  // a post's page goes with the subscription made for its company; the company's own page only with one known to be of
  // that number — under one name two numbers are two companies (a group and one of its units), each keeping its own
  return b !== null && (typeof a !== "string" || a === b);
}
/** The company a subscription's link stands for, by its number in that system: "" while not known yet, null where the link stands for no company. */
export function companyNo(c: { source: string; url?: string; rootId?: unknown }): string | null {
  const r = c.url ? sources[c.source]?.forCompany?.(c.url) : false;
  return r ? (typeof r === "string" ? r : String(c.rootId ?? "")) : null;
}

/** Readers whose rows are a transcription (a 汇总表). "sheet" is a source kind older rows may still carry. */
export const aggregateIds = (): string[] => [...Object.values(sources).filter((s) => s.aggregate).map((s) => s.id), "sheet"];
export const isAggregate = (sourceId: string): boolean => aggregateIds().includes(sourceId);
/** The same list as an SQL literal list, for `source_kind not in (…)`: the ids are constants of this code, not input. */
export const aggregateSql = (): string => aggregateIds().map((id) => `'${id}'`).join(",");
export const isNotices = (sourceId: string): boolean => !!sources[sourceId]?.notices;
export const readerName = (sourceId: string): string => sources[sourceId]?.name ?? sourceId;
