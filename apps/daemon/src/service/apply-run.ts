import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Frame, Page } from "playwright-core";
import type { Services } from "../services.js";
import type { Db } from "../db.js";
import { DomainError, NotFound } from "./domain.js";
import { openBrowser, browserOpen, activePage, readForm, retireBoxes, mapFields, normLabel, reusableAnswer, SENSITIVE, peopleSection, type Mapped, type FormField } from "./apply.js";
import { pickResume, resumeByLabel } from "./resumes.js";
import { listFacts, upsertFact } from "./profile.js";
import { choose, optionsOf, popupAtFailure } from "./apply-widgets.js";
import { planBlocks, slotsOf, valueIn, addEntry, blockKind, partOf, planRecords, sameName, projectPart, isOngoingBox, studyEnd, visitEntries, leftOut } from "./apply-blocks.js";
import { readReference } from "./apply-reference.js";
const MAX_ENTRIES = 30;
/** How long the form is watched after an upload (ms): between readings, before a form nothing came to counts as quiet, in all. A test shortens them. */
export const PARSE_WAIT = { step: 2000, start: 20_000, most: 60_000 };
/** Fields whose answer was cut to the box's length limit this run, and that limit. */
const shortened = new Map<string, number>();
import { checkResume } from "./resume-check.js";
import { platformOf } from "./platforms.js";

/**
 * 开始网申 (ADR-024): one run takes one prepared application from "browser opened" to "submitted".
 * Nothing is asked of the user before the submit button except what only they can do (log in, walk to the form
 * until navigation is automated). So the run is conservative instead of confirmed: it writes only fields the profile
 * answers for sure, never overwrites a value that is already there, never touches sensitive fields or personal
 * choices, reads every value back after blur, and never clicks anything that submits. Whatever needs the user's eye
 * goes into a short report. Re-running is safe by construction: it reads the form again and fills what is still empty.
 */
export type RunState = "准备中" | "待你操作" | "填写中" | "待你提交" | "结果待核实" | "已投递" | "已停止";
export interface Attention { section: string; label: string; kind: "没填上" | "留给你" | "和画像不同" | "请上传简历" | "简历痕迹"; detail: string }
export interface Run {
  applicationId: string; positionId: string; title: string; url: string; resume: string;
  state: RunState; reason: string; paused: boolean; filled: number; attention: Attention[]; learned: string[]; startedAt: string; updatedAt: string;
  /** fields the site filled itself from the uploaded resume (Moka parses it), told apart from Zhiro's own */
  bySite: number;
  /** the recruiting platform the form is on (Moka, 北森, 企业自建站 …) */
  platform: string;
  /** whose form it is: an answer to a question about the company is kept for that company only */
  company: string;
  /** while filling: how far along, and the field being set now */
  progress: { done: number; total: number; current: string } | null;
}

let run: Run | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let busy = false;
/** what the form looked like the last time it was on screen: the submission snapshot, and where the user's own additions are found */
let lastForm: Mapped[] = [];
/** label → value for everything the run wrote itself, so the user's additions can be told apart */
let ours = new Map<string, string>();
let filledSignature = "";
/** The page text when we handed the form over: success words that were already there (a hint like 「提交成功后…」) do not count. */
let fillText = "";
let lastText = "";
let uploaded = false;
/** field values just before the resume went in: whatever changes after it is the site's parser at work */
let beforeUpload: FormField[] | null = null;
/** what the uploaded resume gives away (metadata, leftovers): reported with the rest */
let traces: Attention[] = [];
let gone = 0;
/** whether the run opened the job's own application page (true) or only the site's job list (false) */
let located = true;
/** on a list page: how many looks for the job so far, and the job's name as the site shows it once found */
let hunts = 0;
let foundAs = "";

const titleKey = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();

/**
 * The official page of exactly this job. A position that came from a summary sheet has only the site's list page;
 * the same company's official source (Moka / 北森, synced automatically) usually has the job itself. Matched on the
 * exact title only, and only when that is unambiguous: a wrong guess would file an application for another job.
 */
export function officialTarget(db: Db, positionId: string): { url: string; exact: boolean } | null {
  // a captured page counts when it is the job itself (Moka …#/job/<id>): a real list-page application, 2026-10-14
  const own = db.prepare("select provider, url from source_listing where position_id = ? and url != '' and (provider in ('moka', 'beisen') or url like '%#/job/%') order by provider in ('moka', 'beisen') desc").get(positionId) as any;
  const p = db.prepare("select p.title, c.company_id from position p join campaign c on c.id = p.campaign_id where p.id = ?").get(positionId) as any;
  if (!p) return null;
  const hits = own ? [own] : (db.prepare(`select sl.provider, sl.url, p.title from source_listing sl join position p on p.id = sl.position_id join campaign c on c.id = p.campaign_id
    where c.company_id = ? and sl.provider in ('moka', 'beisen') and sl.url != ''`).all(p.company_id) as any[]).filter((r) => titleKey(r.title) === titleKey(p.title));
  const urls = [...new Set(hits.map((h) => h.url as string))];
  if (urls.length !== 1) return null;
  const u = urls[0];
  // Moka: the job page is …#/job/<id>; its application form is …#/job/<id>/apply — reached by address, no button clicked
  return { url: /#\/job\/[^/?]+$/.test(u) ? u + "/apply" : u, exact: true };
}

const now = () => new Date().toISOString();

/**
 * The file input the résumé goes into: one named for it; else the only one not named for something else and not for
 * pictures only (北森's 「上传简历」 at the top of the form is a hidden input with no caption, beside 照片 and 附件 —
 * the run found none and clicked a title instead, 2026-11-17); else the only one there is.
 */
export function resumeInput<T extends { label: string; section: string; accept?: string }>(files: T[]): T | undefined {
  const other = (f: T) => /照片|头像|证件|身份证|附件|其他|作品|成绩|证书|证明/.test(f.label + f.section) || /^[\s,]*((image\/[\w*+.-]+|\.(jpe?g|png|gif|bmp|webp))[\s,]*)+$/i.test(f.accept ?? "");
  const spare = files.filter((f) => !other(f));
  return files.find((f) => /简历|resume|cv/i.test(f.label + f.section) && !/附件|其他|作品/.test(f.label)) ?? (spare.length === 1 ? spare[0] : files.length === 1 ? files[0] : undefined);
}
const keyOf = (f: { section: string; label: string; local: number }) => `${f.section}|${f.label}|${f.local}`;
const capOf = (f: { section: string; label: string }) => `${f.section}|${f.label}`;
/**
 * The form as now read, plus what earlier steps held and is no longer on screen. A caption still on screen is taken from
 * the new reading alone: an entry added above shifts every field below it, and each old position was kept as one more
 * field (a real form ended with the same captions learned five times over, 2026-11-17).
 */
const carry = (old: Mapped[], now: Mapped[]): Mapped[] => { const on = new Set(now.map(capOf)); return [...old.filter((o) => !on.has(capOf(o))), ...now]; };

/**
 * How many fields the site filled after the resume upload (D15): matched by 分组|标签 in order, not by element index —
 * an entry the site inserts at the top of a block shifts every index after it, so a field that already had a value
 * would have counted as "filled by the site".
 */
export function siteFilled(before: { section: string; label: string; type: string; value: string }[], now: { section: string; label: string; type: string; value: string }[]): number {
  const had = new Map<string, string[]>();
  for (const f of before) { const k = `${f.section}|${f.label}`; had.set(k, [...(had.get(k) ?? []), f.value]); }
  let n = 0;
  for (const f of now) {
    if (f.type === "file" || EMPTY.test(f.value.trim())) continue;
    const k = `${f.section}|${f.label}`, prev = had.get(k)?.shift();
    if (EMPTY.test((prev ?? "").trim())) n++;
  }
  return n;
}
const EMPTY = /^(请选择|请输入|请填写|选择|年|月|-+|select|choose|please)?$/i;
/** A heading that names a list of records Zhiro has no filler for (工作经历, 培训经历, 证书 …): what is typed there is one of them, not an answer about the person. */
const RECORDS = /经历|经验|证书|培训|社团|实践|成果|作品/;
const TEXTUAL = new Set(["text", "textarea", "email", "tel", "number", "url"]);
// 「提交成功后将无法修改」 is a hint or a confirm prompt, not the success itself (N14/N16)
// 「感谢您申请示例汽车」 is a welcome line at the top of many forms (N27/N28); the thanks that means success says 「感谢您的投递」
const SUCCESS = /(投递|申请|提交)成功(?!后)|已成功(投递|提交)|感谢(您|你)?的(投递|申请)|application (has been )?(submitted|received)/i;
/** The page is asking the user whether to submit, or to check before submitting: not submitted yet, whatever else it says. */
const CONFIRMING = /确定(要)?提交|确认提交|是否提交|提交吗|提交前请|提交成功后(将)?(无法|不可|不能)/;
/** A page that shows the answers for checking before the real submit (N19/N21): the form is gone, but nothing was sent. */
const CHECK_PAGE = /核对|预览|确认提交|确定提交|提交前|确认(以下|以上|您的|你的|所填|填写的?|个人)?信息|信息(无误|是否正确|确认)|检查(一下|以下|您的|你的)?(信息|填写)|最后确认|确认无误/;
/** Whole lines that were not on the earlier page (N18; whole lines, not substrings — 「提交成功」 is not part of 「提交成功后不可修改」, N20). */
const newLines = (text: string, earlier: string): string => { const had = new Set(earlier.split(/\n+/).map((l) => l.trim())); return text.split(/\n+/).map((l) => l.trim()).filter((l) => l && !had.has(l)).join("\n"); };
/**
 * The page says there is nothing here: the address is a not-found page, or a short page whose words say so. Without
 * this the run asked the user to 「点开这个职位」 on a page that has none (大易 sends a program-driven browser to
 * /notFound?prompt=500; a post taken down opens the same way). Exported for tests.
 */
export function deadPage(url: string, text: string): boolean {
  if (/\/(notFound|404)([/?#]|$)/i.test(url)) return true;
  return text.trim().length < 400 && /页面(不存在|走丢了|找不到了?)|找不到(该|此|这个)?页面|404\s*not\s*found|page not found|官网(不存在|已关闭)|(职位|岗位)(不存在|已下线|已关闭|已结束|已停止招聘)/i.test(text);
}
const LOGIN = /扫码登录|微信登录|验证码登录|密码登录|短信登录|请先登录|登录后|sign in|log in/i;
const JOB_PAGE = /职位(列表|名称|类别|搜索|详情)|岗位(列表|名称|详情)|查看详情|立即申请|我要应聘|投递简历|申请职位/;

/**
 * Did the user submit? A success message counts when (N7) the form is gone, or it appeared after we handed the form
 * over (a 「提交成功」 dialog over the form), or every field left is read-only (a success page echoing name / phone).
 * A success phrase that was on the page before the user clicked (a hint) never counts on its own.
 */
export function submittedNow(text: string, textAtFill: string, fields: { label: string; disabled?: boolean }[], known: Set<string>, textLastTick = textAtFill): boolean {
  if (!SUCCESS.test(text)) return false;
  const formStillThere = fields.filter((f) => known.has(normLabel(f.label))).length >= 3;
  // N27: the form is gone, but the success words must be new too — a page header that says thanks follows the user to a
  // thin second step or a check page
  if (!formStillThere) return SUCCESS.test(newLines(text, textAtFill));
  // the form is still on screen: only what appeared since the hand-over decides — a 「确定要提交吗」 dialog or a
  // 「提交成功后不可修改」 check page (N14) is not a submission, a success dialog is (N7), even over a form that always
  // carried such a hint (N16/N18). A success dialog that appears while the confirm dialog is still up (N22) is judged
  // by what is new since the last look.
  // N23: "since the last look" still excludes what the page had at hand-over — a welcome line that scrolls away and back is not news
  const fresh = newLines(text, textAtFill), sinceLast = newLines(newLines(text, textLastTick), textAtFill);
  if (SUCCESS.test(sinceLast) && !CONFIRMING.test(sinceLast)) return true;
  if (CONFIRMING.test(fresh)) return false;
  return SUCCESS.test(fresh);
}

export const currentRun = (): Run | null => run;
/** A run that still has the browser: being filled, or waiting for the person to submit. One that is over stays as a record only. */
export const runActive = (): boolean => !!run && !["已投递", "已停止", "结果待核实"].includes(run.state);

function set(s: Services, patch: Partial<Run>) {
  if (!run) return;
  Object.assign(run, patch, { updatedAt: now() });
  const dir = join(s.config.vault, "runs", "apply");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${run.applicationId}.json`), JSON.stringify({ ...run, form: lastForm.map(({ section, label, type, value, status }) => ({ section, label, type, value: SENSITIVE.test(label) ? "" : value, status })) }, null, 1), "utf8");
}

export async function startRun(s: Services, applicationId: string, opts: { tickMs?: number; headless?: boolean; url?: string } = {}): Promise<Run> {
  const x = s.domain.listApplications().items.find((i) => i.application.id === applicationId);
  if (!x) throw new NotFound(`application ${applicationId}`);
  if (x.application.state !== "draft") throw new DomainError("NOT_DRAFT", "只有「准备申请」里的岗位可以开始网申");
  const target = opts.url ? { url: opts.url, exact: true } : officialTarget(s.domain.db, x.application.positionId) ?? { url: [x.applyUrl, x.noticeUrl].find((u) => u && !u.includes("mp.weixin.qq.com")) ?? "", exact: false };
  const url = target.url;
  if (!url) throw new DomainError("NO_APPLY_URL", "这个岗位没有可用的投递链接");
  located = target.exact;
  // the resume was chosen by rule when the application was prepared; if the user never looked, choose it now
  let resume = x.application.resumeLabel ?? "";
  if (!resume) { resume = pickResume(s.domain.db, x.application.positionId).pick?.resume.name ?? ""; if (resume) s.domain.updateApplication({ id: applicationId, resumeLabel: resume }, "jobos:apply"); }
  stopRun();
  run = { applicationId, positionId: x.application.positionId, title: `${x.companyName} · ${x.title}`, url, resume, state: "准备中", reason: "正在打开专用浏览器", paused: false, filled: 0, attention: [], learned: [], startedAt: now(), updatedAt: now(), bySite: 0, progress: null, platform: platformOf(url)?.name ?? "", company: x.companyName };
  setLately.clear();
  lastForm = []; ours = new Map(); filledSignature = ""; fillText = ""; lastText = ""; uploaded = false; gone = 0; beforeUpload = null; traces = []; shortened.clear(); hunts = 0; foundAs = "";
  await openBrowser(s.config.vault, url, { headless: opts.headless });
  const every = opts.tickMs ?? 2000;
  const loop = () => { timer = setTimeout(async () => { if (!busy) { busy = true; try { await tick(s); } catch (e: any) { set(s, { state: "待你操作", reason: `出错了：${String(e?.message ?? e).split("\n")[0]}` }); } finally { busy = false; } } if (runActive()) loop(); }, every); };
  loop();
  return run;
}

export function stopRun(): void { if (timer) clearTimeout(timer); timer = null; if (run && !["已投递", "结果待核实"].includes(run.state)) run.state = "已停止"; }
/** Pausing promises one thing: no further write starts. */
export function pauseRun(s: Services, paused: boolean): Run | null { if (run) set(s, { paused, reason: paused ? "已暂停" : run.reason === "已暂停" ? "" : run.reason }); return run; }

async function tick(s: Services): Promise<void> {
  if (!run || run.paused) return;
  if (!browserOpen()) return run.state === "待你提交" ? finish(s, false, "浏览器关了，没看到投递成功的提示") : set(s, { state: "已停止", reason: "浏览器已关闭" });
  const page = await activePage();
  page.setDefaultTimeout(5000);
  const form = await readForm();
  const labelled = form.fields.filter((f) => f.label && f.type !== "file");
  const text = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? "").catch(() => "");

  // a multi-step form: "next" brought up a page of new questions — fill it too (the user clicked, never us)
  const known = new Set(lastForm.map((f) => normLabel(f.label)));
  const prevText = lastText; lastText = text;
  if (run.state === "待你提交" && submittedNow(text, fillText, labelled, known, prevText || fillText)) return finish(s, true, "页面显示投递成功");
  // N12/N13: a real next page has three new captions AND enough fields to be a form; a thin page (an applications list,
  // a small second step) is only watched, so the success page after it is still recognised
  const nextStep = run.state === "待你提交" && !SUCCESS.test(text) && labelled.length >= 5 && labelled.filter((f) => !known.has(normLabel(f.label))).length >= 3;
  if (run.state === "待你提交" && !nextStep) {
    // keep watching while the user finishes the form: the mapping stays as decided, only the values move.
    // N4: fields of earlier steps that are no longer on screen stay in lastForm, so what the user typed there is learned too
    if (labelled.length >= 3) {
      gone = 0;
      // with the person's document, as the pass maps: a box that shows up only now and that the document answers was
      // 「画像里没有」 here, and what the person typed into it was learned as a new card
      const fresh = await mapFields(s.domain.db, undefined, form.fields, readReference(s.config.apply?.referenceDoc), run.company);
      // a field that moved down keeps what was decided for its caption (a box Zhiro filled is not the user's typing)
      const merged = fresh.map((f) => { const old = lastForm.find((o) => keyOf(o) === keyOf(f)) ?? lastForm.find((o) => capOf(o) === capOf(f)); return old ? { ...old, ...f, factKey: old.factKey, proposed: old.proposed, source: old.source, status: old.status, how: old.how } : f; });
      lastForm = carry(lastForm, merged);
      return;
    }
    if (SUCCESS.test(text)) return finish(s, true, "页面显示投递成功");
    if (CONFIRMING.test(text) || CHECK_PAGE.test(text)) { gone = 0; return; } // N19/N21: a text-only 核对 page before the real submit — keep waiting
    if (++gone >= 5) return finish(s, false, "申请表不见了，但没看到投递成功的提示");
    return;
  }

  const where = platformOf(page.url());
  if (where) run.platform = where.name;
  if (where?.level === "不支持") return set(s, { state: "待你操作", reason: `${where.name}：${where.note}` });
  const hasPassword = form.fields.some((f) => f.type === "password" || /密码|验证码/.test(f.label + f.placeholder));
  if (labelled.length < 5) {
    if (deadPage(page.url(), text)) return set(s, { state: "待你操作", reason: "这个链接在专用浏览器里打开的是「页面不存在」：岗位可能已经下线，也可能这个网站不让由程序打开的浏览器进。请用你自己的浏览器打开岗位链接看一眼：能打开就在那边投，打不开就是岗位撤了" });
    // D13: a job listing whose header offers 「扫码登录」 is not a login wall — the user needs to open a position first
    if (hasPassword || (LOGIN.test(text) && !JOB_PAGE.test(text))) return set(s, { state: "待你操作", reason: "请在浏览器里登录（扫码）" });
    const job = run.title.split(" · ")[1] ?? run.title;
    if (!located && hunts++ < 4) {
      const shown = await findJob(page, job).catch(() => "");
      if (shown) { located = true; foundAs = shown; return; }
    }
    if (foundAs && !/#\/job\//.test(page.url())) {
      await banner(page, "Zhiro：已找到这个职位，请点「申请」进入申请表", "#d97706");
      return set(s, { state: "待你操作", reason: `已在官网找到「${foundAs}」，请点「申请」进入申请表` });
    }
    await banner(page, located ? "Zhiro：等申请表出现（如需登录请扫码）" : "Zhiro：请点开这个职位并进入申请表", "#d97706");
    return set(s, { state: "待你操作", reason: located ? "等申请表出现（如需登录请扫码）" : `没能在官网对上这个岗位，请在浏览器里点开「${job}」并进入申请表` });
  }
  const signature = labelled.map((f) => f.label).join("|");
  if (signature === filledSignature) return set(s, { state: "待你提交", reason: "" });

  set(s, { state: "填写中", reason: "" });
  // The resume goes in first, while the form is still empty: sites like Moka parse it into the fields ("上传简历后会自动解析、
  // 填充申请表信息"), and whatever they fill is left alone — we only fill what is still empty afterwards.
  const files = form.fields.filter((f) => f.type === "file");
  const file = resumeInput(files);
  const attention: Attention[] = [...traces];
  if (foundAs) attention.push({ section: "岗位", label: foundAs, kind: "和画像不同", detail: "Zhiro 按岗位名在官网列表里找到的这一个，提交前请核对是不是你要投的岗位" });
  if (!uploaded) {
    const r = resumeByLabel(s.domain.db, run.resume);
    const path = r?.file_path as string | undefined;
    let why = ""; // what the site's upload said when it refused, for the person to read
    const failed = (e: any) => { why = String(e?.message ?? e).split("\n")[0].slice(0, 120); };
    if (path && existsSync(path)) {
      // named 姓名+简历 — the library's own name ("通用 v6 Codex …") is nobody's business
      const owner = (s.domain.db.prepare("select data_json from fact where kind = 'basic'").all() as { data_json: string }[]).map((x) => JSON.parse(x.data_json)).find((d) => d.field === "姓名")?.value ?? "";
      const ext = (r.file_name ?? "").match(/\.[a-z0-9]+$/i)?.[0] ?? ".pdf";
      const upload = { name: `${owner}简历${ext}`, mimeType: /\.docx?$/i.test(r.file_name ?? "") ? "application/msword" : "application/pdf", buffer: readFileSync(path) };
      beforeUpload = form.fields;
      if (file) await locate(page, file).setInputFiles(upload).then(() => { uploaded = true; }).catch(failed);
      else {
        // no file input in the DOM yet: some sites create it when their upload button is clicked — the one click a run makes
        const button = page.getByText(/^\s*上传简历\s*$/).first();
        if (await button.isVisible().catch(() => false)) {
          const chooser = page.waitForEvent("filechooser", { timeout: 5000 });
          await button.click({ timeout: 3000 }).catch(() => {});
          await chooser.then((c) => c.setFiles(upload)).then(() => { uploaded = true; }).catch(failed);
        }
      }
      if (uploaded) {
        const id = r?.id as string | undefined;
        traces = id ? (await checkResume(s.domain.db, id).catch(() => ({ items: [] }))).items.map((t) => ({ section: "上传", label: t.where, kind: "简历痕迹" as const, detail: `「${t.found}」${t.advice}` })) : [];
      }
      if (uploaded) {
        // Moka parses for a while and fills fields one after another; filling alongside it raced it (and made its own
        // work look like ours). The form is quiet when three readings 2 s apart agree — counted only once something has
        // come, or after 20 s of nothing: the parse may not have started yet, and a form that has not changed since the
        // upload looked quiet at once (2026-11-16: a record was written into an entry the site was still filling).
        await banner(page, "Zhiro 已上传简历，等网站解析…", "#2563eb");
        const before = form.fields.map((f) => f.value).join("|");
        let last = before, same = 0, came = false;
        for (let t = Date.now(); Date.now() - t < PARSE_WAIT.most; ) {
          await page.waitForTimeout(PARSE_WAIT.step);
          const now = (await readForm().catch(() => form)).fields.map((f) => f.value).join("|");
          if (now !== before) came = true;
          same = now === last ? same + 1 : 0; last = now;
          if (same >= 3 && (came || Date.now() - t > PARSE_WAIT.start)) break;
        }
        return;
      }
    }
    if (file || files.length) attention.push({ section: (file ?? files[0]).section, label: (file ?? files[0]).label || "简历附件", kind: "请上传简历", detail: !run.resume ? "简历库里还没有简历" : !r ? `简历库里找不到「${run.resume}」：「用的简历」要写库里的名称或文件名` : !path || !existsSync(path) ? `「${run.resume}」的文件不在了，请重新导入这份简历` : `没能自动传上「${run.resume}」${why ? `：${why}` : ""}` });
  }

  const ref = readReference(s.config.apply?.referenceDoc);
  const mapped = await mapFields(s.domain.db, s.llm, form.fields, ref, run.company);
  const bySite = beforeUpload ? siteFilled(beforeUpload, form.fields) : 0;
  const todo = mapped.filter((f) => f.status === "可填" && f.proposed && EMPTY.test(f.value.trim()));
  let filled = 0, done = 0, wroteYear = "";
  for (const f of mapped) {
    if (run.paused) break;
    if (todo.includes(f)) { set(s, { progress: { done: done++, total: todo.length, current: f.label } }); await banner(page, `Zhiro 正在填写 ${done}/${todo.length}：${f.label}　请先别操作这个页面`, "#2563eb"); }
    if (f.status === "已有内容") { attention.push({ section: f.section, label: f.label, kind: "和画像不同", detail: `页面：${f.value}　画像：${f.proposed}` }); continue; }
    if (f.status === "由你填写" || (f.status === "画像里没有" && f.required)) { attention.push({ section: f.section, label: f.label, kind: "留给你", detail: f.status === "由你填写" ? f.source : f.source || "画像里没有" }); continue; }
    if (f.status !== "可填" || !f.proposed) continue;
    if (!EMPTY.test(f.value.trim())) continue; // already there (account-level fields, the site's own parse): not ours to count
    const cur = await current(page, f);
    // Moka puts 1 into the 月 box once its 年 is chosen (毕业时间 came out 2027年1月, 2026-10-14): that 1 is not the site's answer
    const autoMonth = f.placeholder === "月" && wroteYear === `${f.section}|${f.label}`;
    if (cur && (cur.disabled || (!EMPTY.test(cur.value) && !autoMonth))) continue; // filled or locked by the site meanwhile: not ours
    let why = await write(page, f).catch((e) => String(e?.message ?? e).split("\n")[0]);
    // 「最快可到岗时间」 on a calendar of days: the profile says the month, and its first day is what that means. The
    // only other date given a day is an award's (fillBlocks); a birthday never is.
    if (WANTS_DAY.test(why) && /到岗|入职/.test(f.label) && firstOf(f.proposed)) why = await write(page, { ...f, proposed: firstOf(f.proposed) }).catch((e) => String(e?.message ?? e).split("\n")[0]);
    wroteYear = !why && f.placeholder === "年" ? `${f.section}|${f.label}` : "";
    if (why) { attention.push({ section: f.section, label: f.label, kind: "没填上", detail: why }); await keepDom(s, page, f, why); } else { filled++; ours.set(keyOf(f), f.proposed); }
    if (!why && shortened.has(keyOf(f))) attention.push({ section: f.section, label: f.label, kind: "和画像不同", detail: `这一栏最多 ${shortened.get(keyOf(f))} 字，已按句截短，请看一眼` });
  }
  if (!run.paused) filled += await fillBlocks(s, page, attention);
  // keep what earlier steps of the form held (a multi-step form): the snapshot and what is learned from it
  lastForm = carry(lastForm, mapped);
  if (run.paused) { await banner(page, "Zhiro 已暂停，页面交给你", "#6b7280"); return set(s, { filled, attention, bySite, progress: null }); }
  // entries added above changed the form: remember its new shape, or the next tick would take it for a new form
  filledSignature = (await readForm().catch(() => form)).fields.filter((f) => f.label && f.type !== "file").map((f) => f.label).join("|");
  fillText = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? "").catch(() => text);
  set(s, { state: "待你提交", reason: "", filled, attention, bySite, progress: null });
  const left = attention.filter((a) => a.kind !== "和画像不同").length;
  await banner(page, `Zhiro 填完了：填了 ${filled} 项${bySite ? `，网站按简历填了 ${bySite} 项` : ""}${left ? `，还有 ${left} 项要你补（清单在 Zhiro 里）` : ""}。检查后请你自己点提交。`, "#16a34a");
}

/**
 * The markup around a control that could not be set, plus its pop-up: what is needed to fix its driver. Local only.
 * The pop-up is the one the driver had open when it gave up (popupAtFailure); by now the driver has closed it, and a
 * record made of what is still open never held the list or calendar that failed (every 北森 record up to 2026-12-09).
 * Where the driver kept none, whatever is open now.
 */
async function keepDom(s: Services, page: Page, f: Mapped, why: string): Promise<void> {
  const then = popupAtFailure();
  if (!run) return;
  const html = await locate(page, f).evaluate((e, then) => {
    const field = e.closest("[class*='apply-field'], .form-item, .ant-form-item, .el-form-item") ?? e.parentElement ?? e;
    const pops = then ? [then] : Array.from(document.querySelectorAll("body > div, body > section")).filter((d) => getComputedStyle(d).position !== "static" && (d as HTMLElement).offsetHeight > 0 && !d.contains(field)).map((p) => p.outerHTML);
    return [field.outerHTML, ...pops].join("\n<!-- pop-up -->\n").slice(0, 60_000);
  }, then).catch(() => "");
  if (!html) return;
  const file = join(s.config.vault, "runs", "apply", `${run.applicationId}.debug.html`);
  const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
  writeFileSync(file, (prev + `\n<!-- ${new Date().toISOString()} ${f.section} / ${f.label}: ${why} -->\n` + html).slice(-400_000), "utf8");
}

/**
 * The application link was the site's job list (a real Moka site, 2026-10-14): find the job by its name — on the page, or through
 * the list's search box — and open it. Only when exactly one job carries the name; a guess could file for another job.
 * Moka's job page then goes to its form by address (…#/job/<id>/apply). Returns the name as the site shows it, or "".
 */
async function findJob(page: Page, title: string): Promise<string> {
  const hit = async () => {
    const all = page.getByText(title).filter({ visible: true });
    const texts = [...new Set((await all.allInnerTexts()).map((t) => t.trim()))];
    return texts.length === 1 ? { el: all.first(), text: texts[0] } : null;
  };
  let h = await hit();
  if (!h) {
    const box = page.locator("input[placeholder*='关键'], input[placeholder*='搜索'], input[placeholder*='职位'], input[type=search]").filter({ visible: true }).last();
    if (!(await box.count())) return "";
    await box.fill(title); await box.press("Enter");
    await page.waitForTimeout(3000);
    h = await hit();
  }
  if (!h) return "";
  await h.el.click({ timeout: 3000 });
  await page.waitForTimeout(2500);
  const p = await activePage(); // some sites open the job in a new tab
  if (/#\/job\/[^/?]+$/.test(p.url())) await p.goto(p.url() + "/apply", { waitUntil: "domcontentloaded" }).catch(() => {});
  return h.text;
}

/**
 * A strip across the top of the page the run is working on, so the user can see from the browser itself whether Zhiro
 * is still typing or done. It takes no clicks (pointer-events: none) and never covers the form's own buttons for long.
 */
async function banner(page: Page, text: string, color: string): Promise<void> {
  await page.evaluate(([t, c]) => {
    let b = document.getElementById("jobos-banner");
    if (!b) { b = document.createElement("div"); b.id = "jobos-banner"; document.documentElement.appendChild(b); }
    b.setAttribute("style", `position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;background:${c};color:#fff;font:14px/1.4 system-ui,sans-serif;padding:6px 14px;border-radius:0 0 8px 8px;box-shadow:0 2px 8px rgba(0,0,0,.2);max-width:90vw`);
    b.textContent = t;
  }, [text, color] as const).catch(() => {});
}

/**
 * 教育背景 / 实习经历 / 项目经验 / 获奖经历, one record per entry (apply-blocks has the rules): fill the next empty entry,
 * or add one entry and read the form again; never two additions without the new block showing up in between.
 */
async function fillBlocks(s: Services, page: Page, attention: Attention[]): Promise<number> {
  let filled = 0;
  const done = new Set<string>(), gaveUp = new Set<string>(), adds = new Map<string, number>();
  // N15: the ceiling on additions per block is the number of records that needed one at the start — the plan shrinks
  // as records are placed, so comparing against the remaining plan gave up on the second addition every time
  const need = new Map<string, number>();
  const ref = readReference(s.config.apply?.referenceDoc);
  for (const p of planBlocks(s.domain.db, (await readForm()).fields, ref)) if (!p.slot) need.set(p.section, (need.get(p.section) ?? 0) + 1);
  // an entry the site made from the resume for a stay that gives no degree: not filled, not deleted for the person — said
  for (const v of visitEntries(s.domain.db, (await readForm()).fields)) attention.push({ section: v.section, label: v.name, kind: "留给你", detail: "这一条是联合培养 / 访学，不授学位：按你的要求不填进教育背景，请手动删掉这一条" });
  for (const o of leftOut(s.domain.db, (await readForm()).fields)) attention.push({ section: o.section, label: o.section, kind: "留给你", detail: o.detail });
  await repairProjects(s, page, attention, ref);
  for (let round = 0; round < MAX_ENTRIES * 3 && run && !run.paused; round++) {
    const form = await readForm();
    const plan = planBlocks(s.domain.db, form.fields, ref).filter((p) => !done.has(p.section + "|" + p.name) && !gaveUp.has(p.section));
    const next = plan.find((p) => p.slot) ?? plan[0];
    if (!next) break;
    if (!next.slot) {
      const count = async () => slotsOf((await readForm()).fields).filter((x) => x.section === next.section).length;
      const before = slotsOf(form.fields).filter((x) => x.section === next.section).length;
      await banner(page, `Zhiro 正在添加一条${next.section}：${next.name}`, "#2563eb");
      // never more additions than records to place: an entry that keeps looking taken must not make us add forever
      const n = (adds.get(next.section) ?? 0) + 1; adds.set(next.section, n);
      // the ceiling was 6 entries a block; a person with 18 awards hit it on the first real form (2026-10-14)
      if (before >= MAX_ENTRIES || n > (need.get(next.section) ?? 0) || !(await addEntry(page, next.section, before, count))) {
        gaveUp.add(next.section);
        for (const p of plan.filter((x) => x.section === next.section)) attention.push({ section: p.section, label: p.name, kind: "留给你", detail: "没能添加新的一条，请手动添加并填写" });
      }
      continue;
    }
    done.add(next.section + "|" + next.name);
    await banner(page, `Zhiro 正在填写${next.section}：${next.name}`, "#2563eb");
    const nth = new Map<string, number>();
    for (const f of next.slot.fields) {
      const k = normLabel(f.label), n = nth.get(k) ?? 0;
      if (f.type !== "checkbox") nth.set(k, n + 1);
      const v = f.type === "checkbox" ? (/至今/.test(next.record.period ?? "") && isOngoingBox(f) ? "至今" : "") : valueIn(next.kind, next.record, f, n, next.slot.fields, studyEnd(listFacts(s.domain.db).items));
      if (!v) continue;
      // N3: a control that already shows something else (a select's default 「本科」 in the PhD's entry) is left alone but reported
      if (!EMPTY.test(f.value.trim())) { if (f.value.trim().normalize("NFKC") !== v.normalize("NFKC")) attention.push({ section: f.section, label: `${next.name} · ${f.label}`, kind: "和画像不同", detail: `表单里是「${f.value.trim()}」，画像里是「${v}」` }); continue; }
      let why = await write(page, { ...f, proposed: v, factKey: "", source: "", status: "可填", how: "" }).catch((e) => String(e?.message ?? e).split("\n")[0]);
      // an award is kept to the month; a calendar of days gets its first day, and the report says so (fourteen awards
      // were left without a date on one form, 2026-12-09)
      if (next.kind === "award" && WANTS_DAY.test(why) && firstOf(v)) {
        why = await write(page, { ...f, proposed: firstOf(v), factKey: "", source: "", status: "可填", how: "" }).catch((e) => String(e?.message ?? e).split("\n")[0]);
        if (!why) attention.push({ section: f.section, label: `${next.name} · ${f.label}`, kind: "和画像不同", detail: `这里要选到日，画像里只到月（${v}），按当月 1 日填的，请核对` });
      }
      if (why) { attention.push({ section: f.section, label: `${next.name} · ${f.label}`, kind: "没填上", detail: why }); await keepDom(s, page, f as Mapped, why); } else filled++;
    }
  }
  return filled;
}

/**
 * A project entry the site filled from the uploaded résumé puts what the person did into 项目描述 and leaves 职责 empty.
 * For the projects the profile knows (by name) and has an introduction for: 项目描述 becomes the project itself and 职责
 * what the person did (the person asked for exactly this, 2026-10-14). Only when 职责 is still empty — an entry they
 * edited themselves is theirs — and each change is listed for them to look at.
 */
async function repairProjects(s: Services, page: Page, attention: Attention[], ref: ReturnType<typeof readReference>): Promise<void> {
  const form = await readForm();
  const records = planRecords(s.domain.db, "project", ref);
  for (const slot of slotsOf(form.fields).filter((x) => blockKind(x.section) === "project")) {
    const title = slot.fields.find((f) => partOf("project", f.label) === "title")?.value ?? "";
    const rec = records.find((r) => sameName(r.title ?? "", title));
    const desc = slot.fields.find((f) => partOf("project", f.label) === "description"), duty = slot.fields.find((f) => projectPart(f, slot.fields) === "duty");
    if (!rec?.description || !desc || !duty || !EMPTY.test(duty.value.trim()) || desc.value.trim() === rec.description.trim()) continue;
    const want = valueIn("project", rec, duty, 0, slot.fields);
    const a = await write(page, { ...desc, proposed: rec.description, factKey: "", source: "", status: "可填", how: "" }).catch((e) => String(e?.message ?? e));
    const b = want ? await write(page, { ...duty, proposed: want, factKey: "", source: "", status: "可填", how: "" }).catch((e) => String(e?.message ?? e)) : "";
    attention.push({ section: slot.section, label: `${title} · 项目描述`, kind: "和画像不同", detail: a || b ? `想把网站按简历解析的描述换成项目本身的介绍，没成：${a || b}` : "网站按简历解析出的描述已换成项目本身的介绍，你做的事放进了「项目中职责」，请看一眼" });
  }
}

/** What a field holds right now, and whether the site has locked it (Moka locks what it takes from the account or the parse). */
async function current(page: Page, f: Mapped): Promise<{ value: string; disabled: boolean } | null> {
  return locate(page, f).evaluate((e) => {
    const box = e.closest("[class*='Dropdown-container'], .phoenix-select") ?? e.parentElement;
    const shown = (box?.querySelector("[class*='display-value'], .phoenix-select__tipEle")?.textContent ?? "").trim();
    const value = (/^(请选择|年|月|请输入.*)?$/.test(shown) ? "" : shown) || ((e as HTMLInputElement).value ?? "").trim();
    return { value, disabled: !!(e as HTMLInputElement).disabled || !!e.closest("[class*='containerDisabled'], [class*='Input-disabled'], .is-disabled, .ant-select-disabled") };
  }, null, { timeout: 3000 }).catch(() => null);
}

const frameOf = (page: Page, f: Mapped | { frame: string }): Frame => (f.frame ? page.frames().find((x) => x.url() === f.frame) ?? page.mainFrame() : page.mainFrame());
const locate = (page: Page, f: { frame: string; local: number }) => frameOf(page, f).locator(`[data-jobos-i="${f.local}"]`).first();

/**
 * One box, set by the assistant after the run's own pass — the person asked that what is left be filled for them, not
 * listed for them (2026-12-09). The run's own writers, and the same boxes never touched: 证件号, other people's details,
 * a box the site has locked, a file. A text box is overwritten. The value is read back from the page; where a list has
 * no such option, the list is returned to choose from. Nothing is submitted. What goes in counts as the run's own
 * writing, so it is not learned later as something the person typed.
 */
/** How long the assistant's act on the form waits for the run's own pass, or for another such act (ms). A test shortens it. */
export const BUSY_WAIT = { ms: 30_000 };
/**
 * The assistant's acts on the form (apply.set, addEntry, removeEntry) happen one at a time, and never while the run's
 * own pass is at work on the page. One that has waited its time out answers that it did nothing: it used to go ahead
 * beside the pass — two drivers on one page, two pop-ups open — and, done, cleared the mark the pass was still working
 * under.
 */
async function alone<T>(act: () => Promise<T>): Promise<T> {
  for (const t = Date.now(); busy && Date.now() - t < BUSY_WAIT.ms; ) await new Promise((r) => setTimeout(r, 100));
  if (busy) throw new DomainError("APPLY_BUSY", `表单正被占着：自动填写这一轮（或上一次对表单的操作）过了 ${Math.round(BUSY_WAIT.ms / 1000)} 秒还没结束。这一次什么也没写、什么也没动；等 apply.status 的 state 不再是「填写中」再调`);
  busy = true;
  try { return await act(); } finally { busy = false; }
}

/** box → when the assistant set it, lately: the same box over and over is a loop, not filling */
const setLately = new Map<string, number[]>();

export async function setField(s: Services, local: number, value: string, frame = "", is: { label?: string; section?: string; entry?: number } = {}): Promise<{ ok: boolean; section: string; label: string; value: string; reason: string; options: string[] }> {
  if (!browserOpen()) throw new DomainError("BROWSER_NOT_OPEN", "专用浏览器没有开着");
  return alone(async () => {
    const page = await activePage();
    page.setDefaultTimeout(5000);
    // the same mapping apply.read gave the assistant: the person's document too
    const mapped = await mapFields(s.domain.db, undefined, (await readForm()).fields, readReference(s.config.apply?.referenceDoc), runActive() ? run?.company : undefined);
    const f = mapped.find((x) => x.local === local && (x.frame ?? "") === frame);
    if (!f) throw new NotFound(`表单里没有 local=${local} 这一栏（先用 apply.read 再读一次）`);
    const out = (ok: boolean, reason: string, now = f.value, options: string[] = []) => ({ ok, section: f.section, label: f.label, value: now, reason, options });
    // the numbers move when the form changes (an entry added on the page shifted every box after it, and a value went
    // into another box, 2026-12-09): the box must still be the one that was read
    if ((is.label !== undefined && normLabel(is.label) !== normLabel(f.label)) || (is.section !== undefined && is.section !== f.section) || (is.entry !== undefined && is.entry !== (f.entry ?? -1)))
      return out(false, `local=${local} 现在是「${f.section} / ${f.label}」${(f.entry ?? -1) >= 0 ? `第 ${f.entry} 段` : ""}，不是你要的那一栏：表单变过了，先 apply.read 再设。什么也没写`);
    if (f.type === "file") return out(false, "文件由本人上传");
    if (f.status === "不代填") return out(false, "这一栏不代填：证件号、家庭成员等他人的信息、网站锁定的栏，留给本人");
    // by the box itself (its number): keyed by caption, the 年 / 月 / 年 / 月 boxes under one 「就读时间」 were one box, and the fourth was refused
    const box = `${f.frame}|${f.local}`, t = Date.now(), lately = (setLately.get(box) ?? []).filter((x) => t - x < 120_000);
    if (lately.length >= 3) return out(false, "这一栏两分钟内已经写了 3 次，先停下：看页面上这一栏现在是什么，再决定要不要接着写");
    setLately.set(box, [...lately, t]);
    shortened.delete(keyOf(f));
    const why = await write(page, { ...f, proposed: value, status: "可填" }).catch((e) => String(e?.message ?? e).split("\n")[0]);
    const now = (await current(page, f).catch(() => null))?.value ?? "";
    // the same record the run's own pass keeps: what the assistant could not set is what a driver gets fixed from
    if (why) await keepDom(s, page, f, why);
    if (why) return out(false, why, now, ["dropdown", "select", "cascader"].includes(f.type) ? (f.options.length ? f.options : await optionsOf(page, locate(page, f)).catch(() => [])) : f.options);
    ours.set(keyOf(f), value);
    if (run) set(s, { attention: run.attention.filter((a) => !(a.section === f.section && a.label === f.label)) });
    // written, but not all of it: said, as the pass says it in its report
    return out(true, shortened.has(keyOf(f)) ? `这一栏最多 ${shortened.get(keyOf(f))} 字，写进去的是按句截短的 ${now.length} 字，请核对` : "", now);
  });
}

/** The entries a repeated section has now. */
const entryNos = (fields: FormField[], section: string) => [...new Set(fields.filter((f) => f.section === section && (f.entry ?? -1) >= 0).map((f) => f.entry!))];
const entriesIn = async (section: string) => entryNos((await readForm()).fields, section).length;

/**
 * One more entry in a repeated section (教育经历, 获奖情况 …), for the assistant to fill with apply.set.
 */
export async function addFormEntry(s: Services, section: string): Promise<{ ok: boolean; entries: number; reason: string }> {
  if (!browserOpen()) throw new DomainError("BROWSER_NOT_OPEN", "专用浏览器没有开着");
  return alone(async () => {
    const page = await activePage();
    const before = await entriesIn(section);
    if (before >= 40) return { ok: false, entries: before, reason: "这一栏目已经有 40 段了，先停下看一眼页面" }; // a loop, not a list
    const ok = await addEntry(page, section, before, () => entriesIn(section));
    const entries = await entriesIn(section);
    if (ok) filledSignature = ""; // the form has a new shape: the run looks at it again instead of taking it for a new page
    return { ok, entries, reason: ok ? "" : "没能添加新的一段（没找到这一段的「添加」，或点了没有出现新的一段）" };
  });
}

/**
 * Take one entry out of a repeated section: a record the site's résumé parser made up or doubled, an empty 工作经历 the
 * person does not have. The entry's own delete control is the one inside the smallest wrapper that holds all of this
 * entry's boxes and none of another's; a confirmation that follows is answered. Done only when the section then has one
 * entry fewer. Other people's sections (家庭成员) are the person's own to edit.
 * On 北森's 2022 form that control is a row after the entry's form — an icon and 「删除」 — and an entry that has
 * anything in it asks first (apply-platforms.test.ts, BEISEN22, has the structure as its script draws it).
 * It cannot be undone, so which entry is meant is checked where it can be: `shows` is a text one of the entry's boxes
 * must show now (the school, the company, as apply.read gave it) — entry numbers move when an entry is added or taken
 * out. The confirmation answered is one that came up because of this click: a dialog that was already on the page is
 * not this delete's, and its 「确定」 is not ours to press.
 */
export async function removeEntry(s: Services, section: string, entry: number, shows?: string): Promise<{ ok: boolean; left: number; reason: string }> {
  if (!browserOpen()) throw new DomainError("BROWSER_NOT_OPEN", "专用浏览器没有开着");
  if (peopleSection(section)) return { ok: false, left: -1, reason: "这一段是他人的信息，留给本人改" };
  // -1 is what apply.read gives a box outside any entry: "that entry" was then every such box of the section together,
  // and a 「删除」 found among them (an uploaded file's) was clicked
  if (!(entry >= 0)) return { ok: false, left: -1, reason: "段号从 0 起：-1 是不在任何一段里的栏，不是一段。什么也没删" };
  return alone(async () => {
    const page = await activePage();
    // any section that repeats, also one the run does not fill itself (工作经历, 培训经历)
    const fields = (await readForm()).fields;
    const slots = entryNos(fields, section);
    // every box of the entry, a file's too: left out, an entry with an attachment in it was "past this entry" at once
    const slot = { fields: fields.filter((f) => f.section === section && f.entry === entry) };
    if (!slot.fields.length) throw new NotFound(`「${section}」里没有第 ${entry} 段（先用 apply.read 再读一次；段号从 0 起）`);
    const flat = (v: string) => v.normalize("NFKC").replace(/\s+/g, "");
    if (shows?.trim() && !slot.fields.some((f) => flat(f.value).includes(flat(shows)))) {
      const has = slot.fields.map((f) => f.value.trim()).filter((v) => v && !EMPTY.test(v)).slice(0, 3);
      return { ok: false, left: slots.length, reason: `第 ${entry} 段里没有哪一栏显示「${shows}」，这一段现在是${has.length ? `「${has.join("、")}」` : "空的"}：段号可能变过了，先 apply.read 再删。什么也没删` };
    }
    const frame = frameOf(page, slot.fields[0]);
    // the answers of the dialogs showing now, before the click: only one that shows afterwards and is not among these
    // is this delete's confirmation. A dialog is a box of that kind holding none of the form's own boxes (北森 wraps
    // every select in .phoenix-unmodeled-layer; a 「是」 shown there is a value, not an answer)
    const answers = (after: boolean) => page.evaluate((after) => {
      const w = window as any;
      const showing = Array.from(document.querySelectorAll("[role='dialog'], [class*='modal'], [class*='Modal'], [class*='dialog'], [class*='Dialog'], [class*='confirm'], [class*='popover'], [class*='layer']"))
        .filter((d) => !d.querySelector("[data-jobos-i]")).flatMap((d) => Array.from(d.querySelectorAll("button, a, span, div")))
        .filter((e) => /^\s*(确定|确认|删除|是)\s*$/.test(e.textContent ?? "") && (e as HTMLElement).offsetHeight > 0 && getComputedStyle(e).visibility !== "hidden");
      document.querySelectorAll("[data-jobos-yes]").forEach((e) => e.removeAttribute("data-jobos-yes"));
      if (!after) { w.__jobosBefore = new WeakSet(showing); return 0; }
      const mine = showing.filter((e) => !w.__jobosBefore?.has(e));
      mine[mine.length - 1]?.setAttribute("data-jobos-yes", "1"); // the innermost of the last: what takes the click
      return mine.length;
    }, after).catch(() => 0);
    const found = await frame.locator("body").evaluate((_b, locals) => {
      const mine = new Set(locals.map(String));
      const txt = (e: Element) => (e.textContent ?? "").replace(/\s+/g, "");
      const first = document.querySelector(`[data-jobos-i="${locals[0]}"]`);
      for (let a = first?.parentElement ?? null; a && a !== document.body; a = a.parentElement) {
        const stamped = Array.from(a.querySelectorAll("[data-jobos-i]")).map((e) => e.getAttribute("data-jobos-i")!);
        if (stamped.some((i) => !mine.has(i))) return { ok: false, html: "" }; // past this entry: nothing inside it deletes it
        if (stamped.length < mine.size) continue;
        const del = Array.from(a.querySelectorAll("*")).find((e) => (e as HTMLElement).offsetHeight > 0 && ((!e.children.length && /^(删除|移除|删除本段|删除此段)$/.test(txt(e))) || /删除|移除|delete|remove/i.test(`${e.getAttribute("title") ?? ""}${e.getAttribute("aria-label") ?? ""}`)));
        if (del) { del.setAttribute("data-jobos-del", "1"); return { ok: true, html: "" }; }
        if (a.parentElement && Array.from(a.parentElement.querySelectorAll("[data-jobos-i]")).some((e) => !mine.has(e.getAttribute("data-jobos-i")!))) return { ok: false, html: a.outerHTML.slice(0, 30_000) };
      }
      return { ok: false, html: "" };
    }, slot.fields.map((f) => f.local));
    if (!found.ok) {
      // kept for whoever teaches the tool this site's delete control (local only)
      if (found.html && run) { const file = join(s.config.vault, "runs", "apply", `${run.applicationId}.debug.html`); writeFileSync(file, ((existsSync(file) ? readFileSync(file, "utf8") : "") + `\n<!-- ${now()} ${section} / entry ${entry}: no delete control found -->\n` + found.html).slice(-400_000), "utf8"); }
      // 北森 draws an entry's delete only while its section has more than one entry (its script, 2026-12-18): there is
      // then none on the page for the person either
      return { ok: false, left: slots.length, reason: slots.length === 1 ? "没找到这一段的删除按钮：这一栏目只有这一段，有的网站只剩一段时不让删" : "没找到这一段的删除按钮，请在页面上删" };
    }
    await answers(false);
    await frame.locator("[data-jobos-del]").first().click({ timeout: 3000 });
    await frame.locator("[data-jobos-del]").evaluateAll((els) => els.forEach((e) => e.removeAttribute("data-jobos-del"))).catch(() => {});
    const gone = async () => (await entriesIn(section)) < slots.length;
    const until = async (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) { if (await gone().catch(() => false)) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };
    // 「确定删除吗？」: the confirming button of the dialog this click brought up — its whole text is the word. Showing:
    // 北森 asks 「是否要删除该组信息？」 (「否」 「是」) in a popover that stays in the page, hidden, once answered 「否」,
    // and another entry's, made later, was taken for this one's (its script, 2026-12-18)
    const asked = !(await until(1200)) && (await answers(true)) > 0;
    if (asked) await page.locator("[data-jobos-yes]").first().click({ timeout: 3000 }).catch(() => {});
    const ok = await until(4000);
    // still there: whatever the click brought up (a question in words this does not know) is not left over the form.
    // Escape, then a click that lands on nothing — a popover closes on the one or the other
    if (!ok) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.evaluate(() => { for (const t of ["mousedown", "mouseup", "click"]) document.body.dispatchEvent(new MouseEvent(t, { bubbles: true })); }).catch(() => {});
    }
    // the numbers read before are no guide to this section any more: what is left of it is numbered afresh
    if (ok) { filledSignature = ""; await retireBoxes((await readForm()).fields.filter((f) => f.section === section)); }
    return { ok, left: await entriesIn(section), reason: ok ? "" : asked ? "点了删除并答了确认，但这一段还在，请在页面上看一眼" : "点了删除，但这一段还在（没有认得的确认框；弹出来的已关掉），请在页面上看一眼" };
  });
}

/** What a control answers when it wants a day and the value stops at the month; and that month's first day. */
const WANTS_DAY = /具体到日|具体哪一天/;
const firstOf = (v: string) => { const m = /^(\d{4})\D{1,2}(\d{1,2})\D?$/.exec(v.trim()); return m ? `${m[1]}-${m[2].padStart(2, "0")}-01` : ""; };

/** Write one field and read it back after blur. Returns "" on success, otherwise why it did not take. */
async function write(page: Page, f: Mapped): Promise<string> {
  const el = locate(page, f);
  if (!(await el.count())) return "页面变了，没找到这个字段";
  if (f.type === "radio" || f.type === "checkbox") {
    // the option whose whole text is the value: "是" must not find the question "是否服从调剂"
    const exact = new RegExp(`^\\s*${f.proposed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
    const byLabel = el.locator("label", { hasText: exact }).first();
    const byFor = el.locator("[for]", { hasText: exact }).first(); // 问卷星: div.label[for=q1_2] beside a hidden radio
    const option = (await byLabel.count()) ? byLabel : byFor;
    if (!(await option.count())) return `没有「${f.proposed}」这个选项`;
    await option.click({ timeout: 3000 });
    const id = await option.getAttribute("for").catch(() => null);
    const input = id ? el.locator(`[id="${id}"]`) : option.locator("input").first();
    return (await input.isChecked().catch(() => false)) ? "" : "点了但没选中";
  }
  if (f.type === "select") { await el.selectOption({ label: f.proposed }, { timeout: 3000 }); return (await el.evaluate((e) => (e as HTMLSelectElement).selectedOptions[0]?.text.trim())) === f.proposed ? "" : "没选中"; }
  if (["dropdown", "cascader", "date", "month"].includes(f.type)) return choose(page, el, f.proposed, { monthBox: f.placeholder === "月" });
  if (!TEXTUAL.has(f.type)) return "这种控件还不会自动操作";
  if (!(await el.isEditable().catch(() => false))) return "只读";
  // a one-line box keeps no line breaks: items go on one line, without their numbers (the page dropped the breaks and
  // the read-back never matched — 「个人特长」, 2026-10-14)
  if (f.type !== "textarea" && /\n/.test(f.proposed)) f = { ...f, proposed: f.proposed.replace(/^\s*\d+[.、．]\s*/gm, "").split(/\n+/).map((x) => x.trim()).filter(Boolean).join("；") };
  // a box with a length limit (Moka: 255): cut at the last sentence or item that fits, and say so
  const max = Number(await el.getAttribute("maxlength").catch(() => null)) || 0;
  if (max > 0 && f.proposed.length > max) {
    const flat = f.proposed.replace(/^\s*\d+[.、．]\s*/gm, "").split(/\n+/).map((x) => x.trim()).filter(Boolean).join("；");
    const cut = flat.length <= max ? flat : flat.slice(0, max);
    const end = Math.max(cut.lastIndexOf("；"), cut.lastIndexOf("。"));
    f = { ...f, proposed: flat.length <= max ? flat : cut.slice(0, end > max * 0.5 ? end + 1 : max) };
    shortened.set(keyOf(f), max);
  }
  await el.fill(f.proposed, { timeout: 3000 });
  await el.blur();
  let now = "";
  for (let i = 0; i < 8; i++) { await page.waitForTimeout(150); now = (await el.inputValue().catch(() => "")).trim(); if (now === f.proposed.trim()) return ""; }
  return now ? `页面改成了「${now}」` : "填了但页面没有接受";
}

/**
 * The form is gone. With a success message the application is marked submitted; without one the user is asked once.
 * Either way what the user typed themselves — fields the profile could not answer — goes back into the profile, so the
 * next form needs less of them. Sensitive fields never do.
 */
function finish(s: Services, ok: boolean, why: string): void {
  if (!run) return;
  const learned: string[] = [];
  // a caption that repeats is a row of a list (技能, 论文, a second 项目 on a form whose headings were not read): a record,
  // never 基本信息 — as a card it would be copied into every box of that name on the next form
  const times = new Map<string, number>();
  for (const f of lastForm) times.set(capOf(f), (times.get(capOf(f)) ?? 0) + 1);
  for (const f of lastForm) {
    if ((times.get(capOf(f)) ?? 0) > 1) continue;
    const v = f.value.trim();
    if (!f.label || f.type === "file" || f.type === "password" || SENSITIVE.test(f.label) || peopleSection(f.section) || EMPTY.test(v) || ours.has(keyOf(f))) continue;
    if (f.status !== "画像里没有" && f.status !== "由你填写") continue;
    if (f.factKey && !/^(basic|pref)\./.test(f.factKey)) continue; // an entry of a multi-row kind or a part of an education record
    if (blockKind(f.section) || RECORDS.test(f.section)) continue; // 教育 / 实习 / 项目 / 技能 … entries are records, not 基本信息 — also a list of one row
    if (!f.factKey && (f.type === "checkbox" || f.type === "radio" || v.length > 200)) continue;
    if (/^[+\-\d\s]*$/.test(normLabel(f.label)) || /发送|获取|重新/.test(f.label)) continue; // 「+86」, a button's text: not a question
    const kind = f.factKey.startsWith("pref.") ? "preference" : "basic";
    const field = f.factKey ? f.factKey.slice(f.factKey.indexOf(".") + 1) : normLabel(f.label);
    // an answer under the form's own label to a question about the company carries the company: copied there only (mapFields)
    const data: Record<string, string> = { field, value: v };
    if (!f.factKey && !reusableAnswer(field, undefined, undefined)) data.company = run.company;
    try { upsertFact(s.domain.db, { kind, data }, "本人确认"); learned.push(f.label); } catch { /* not a fact the profile can hold */ }
  }
  if (ok) s.domain.updateApplication({ id: run.applicationId, state: "submitted", resumeLabel: run.resume || undefined, note: `网申：${why}` }, "jobos:apply");
  if (learned.length) s.onDataChanged?.();
  set(s, { state: ok ? "已投递" : "结果待核实", reason: ok ? "" : why, learned });
}
