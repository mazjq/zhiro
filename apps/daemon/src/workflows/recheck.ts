import { createHash } from "node:crypto";
import { withPurpose } from "../service/usage.js";
import type { WorkflowDef } from "../service/workflow.js";
import type { Services } from "../services.js";
import { now } from "../db.js";
import { httpContext } from "../data/index.js";
import { fetchArticle, extractNotice, noticeToListings, loadImages, POSTER_TEXT } from "../service/extract.js";
import { ingest, recordFailedRun, failedOffline } from "../data/index.js";

/**
 * capture_recheck: campaigns that came from a captured notice (push source) have no scheduled pull.
 * Every `everyHours` (default 72) re-fetch the notice URL: unchanged → touch last_verified_at; changed → re-extract & ingest
 * (same campaign key, so positions/deadline update in place); unreachable twice → note it on the campaign, never delete.
 */
export function captureRecheck(s: Services): WorkflowDef {
  return {
    kind: "capture_recheck",
    order: ["check"],
    steps: {
      check: async ({ subjectId: campaignId, checkpoint }) => {
        const c = s.domain.db.prepare("select c.id, c.notice_url, c.apply_url, c.notes, co.name as company from campaign c join company co on co.id = c.company_id where c.id = ? and c.source_kind = 'capture'").get(campaignId) as any;
        if (!c) return { type: "done" };
        const url: string = c.notice_url || c.apply_url;
        if (!/^https?:\/\//.test(url)) return { type: "done" };
        const every = ((s.config as any).recheck?.everyHours ?? 72) * 3600_000;
        const next = () => new Date(Date.now() + every).toISOString();
        let text = "", title = "", images: string[] = [];
        try {
          const a = await fetchArticle(url, httpContext());
          text = a.text; title = a.title; images = a.images;
        } catch (e: any) {
          // this machine is off the network: the page is not 「不可达」, it was not asked. Again in an hour.
          if (await failedOffline(String(e?.message ?? e))) return { type: "sleep", until: new Date(Date.now() + 3600_000).toISOString(), checkpoint: { ...checkpoint } };
          const fails = (checkpoint?.fails ?? 0) + 1;
          recordFailedRun(s.domain, "capture", campaignId, `recheck: ${String(e?.message ?? e).slice(0, 200)}`);
          if (fails >= 2 && !/页面不可达/.test(c.notes)) {
            s.domain.db.prepare("update campaign set notes = trim(notes || ' ' || ?), updated_at = ? where id = ?").run(`[页面不可达 ${now().slice(0, 10)}]`, now(), campaignId);
          }
          return { type: "sleep", until: next(), checkpoint: { ...checkpoint, fails } };
        }
        const hash = createHash("sha256").update(text).digest("hex");
        if (checkpoint?.hash === hash) {
          s.domain.db.prepare("update campaign set last_verified_at = ? where id = ?").run(now(), campaignId);
          return { type: "sleep", until: next(), checkpoint: { hash, fails: 0 } };
        }
        if (checkpoint?.hash && s.llm) {
          try {
            // a notice on posters is read from them again, as it was the first time: from the text alone only its title is left
            const posters = text.trim().length < POSTER_TEXT && images.length > 0, pics = posters ? await loadImages(images, httpContext()) : [];
            if (posters && !pics.length && text.trim().length < 200) throw new Error("正文在图片上，图片没有取到");
            const ex = await withPurpose("capture.recheck", campaignId, () => extractNotice(s.llm!, text, url, title, pics));
            if (ex.isRecruitment && ex.company) ingest(s.domain, s.config.vault, "capture", campaignId, noticeToListings(ex, url, "capture"));
          } catch (e: any) {
            if (e?.code === "BUDGET_DEFERRED") throw e; // waits; the page is read again then (B18 / budget/)
            recordFailedRun(s.domain, "capture", campaignId, `recheck extract: ${String(e?.message ?? e).slice(0, 200)}`);
          }
        }
        s.domain.db.prepare("update campaign set last_verified_at = ? where id = ?").run(now(), campaignId);
        return { type: "sleep", until: next(), checkpoint: { hash, fails: 0 } };
      },
    },
  };
}

export function scheduleRechecks(s: Services): number {
  const rows = s.domain.db.prepare("select id from campaign where source_kind = 'capture' and (notice_url like 'http%' or apply_url like 'http%')").all() as any[];
  for (const r of rows) s.workflows.start("capture_recheck", r.id, `capture_recheck:${r.id}`);
  return rows.length;
}
