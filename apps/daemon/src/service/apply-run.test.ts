import { describe, it, expect, afterAll } from "vitest";
import { createServices, testConfig } from "../services.js";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb } from "../db.js";
import { Domain } from "./domain.js";
import { ingest } from "../data/index.js";
import { upsertFact, listFacts } from "./profile.js";
import { openBrowser, closeBrowser, activePage, readForm } from "./apply.js";
import { planBlocks } from "./apply-blocks.js";
import { startRun, currentRun, runActive, setField, addFormEntry, removeEntry, stopRun, submittedNow, PARSE_WAIT, BUSY_WAIT } from "./apply-run.js";
Object.assign(PARSE_WAIT, { step: 150, start: 0, most: 3000 }); // the test page parses nothing
import type { Services } from "../services.js";
import { callTool } from "../registry.js";
import { zipWrite } from "./zip.js";

const CHROME = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].some(existsSync);

// Moka's shape: hashed CSS-module classes, a caption div per field, a block title per section
const FORM = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="blockTitle-x1">基本信息</div>
<div class="apply-field-a1"><div class="title-b1">姓名<span class="required-asterisk-c1">*</span></div><input></div>
<div class="apply-field-a1"><div class="title-b1">邮箱</div><input value="old@example.com"></div>
<div class="apply-field-a1"><div class="title-b1">手机号码</div><input></div>
<div class="apply-field-a1"><div class="title-b1">政治面貌</div><input></div>
<div class="apply-field-a1"><div class="title-b1">身份证号</div><input></div>
<div class="apply-field-a1"><div class="title-b1">为什么选择我司</div><input></div>
<div class="apply-field-a1"><div class="title-b1">最高学历</div><select><option>请选择</option><option>本科</option><option>博士研究生</option></select></div>
<div class="blockTitle-x1">上传</div>
<div class="apply-field-a1"><div class="title-b1">上传简历</div><div class="upload-btn">上传简历<input type="file" style="display:none"></div></div>
<div class="apply-field-a1"><div class="title-b1">上传附件</div><div class="upload-btn">上传<input type="file" style="display:none"></div></div>
<button onclick="document.body.innerHTML='<h1>投递成功</h1><p>感谢你的申请</p>'">提交</button>`;

const until = async (ok: () => boolean, ms = 20_000) => { const t = Date.now(); while (!ok()) { if (Date.now() - t > ms) throw new Error(`timed out in state ${currentRun()?.state} / ${currentRun()?.reason}`); await new Promise((r) => setTimeout(r, 100)); } };

describe.skipIf(!CHROME)("开始网申 (ADR-024)", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });

  it("fills what it is sure of, overwrites nothing, uploads the chosen resume, never submits; then sees the submission and learns what the user added", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-run-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    for (const [field, value] of [["姓名", "李示例"], ["邮箱", "li@example.com"], ["电话", "13800000000"]]) upsertFact(db, { kind: "basic", data: { field, value } }, "本人确认");
    upsertFact(db, { kind: "education", data: { school: "示例大学", degree: "博士", major: "控制科学与工程" } }, "本人确认");
    const pdf = join(vault, "cv.pdf"); writeFileSync(pdf, "%PDF-1.4 test");
    db.prepare("insert into resume(id, name, file_name, file_path, is_default, created_at) values ('r1', '通用版', 'cv.pdf', ?, 1, '2026-01-01')").run(pdf);
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "控制算法工程师", company: "示例汽车", locations: ["南京"], publisher: "示例汽车", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const positionId = (db.prepare("select id from position").get() as any).id;
    const app = domain.createApplication(positionId);
    const html = join(vault, "form.html"); writeFileSync(html, FORM, "utf8");

    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交");
    const page = await activePage();
    const values = await page.evaluate(() => ({ inputs: Array.from(document.querySelectorAll("input:not([type=file])")).map((i) => (i as HTMLInputElement).value), degree: (document.querySelector("select") as HTMLSelectElement).selectedOptions[0].text, files: Array.from(document.querySelectorAll("input[type=file]")).map((i) => (i as HTMLInputElement).files?.length ?? 0) }));
    expect(values).toEqual({ inputs: ["李示例", "old@example.com", "13800000000", "", "", ""], degree: "博士研究生", files: [1, 0] });
    const run = currentRun()!;
    expect(run.filled).toBe(3);
    expect(runActive()).toBe(true); // waiting for the person: the browser is theirs
    // the assistant may set a box afterwards, but never one the run itself leaves to the person
    const idBox = (await readForm()).fields.find((f) => /身份证/.test(f.label))!;
    expect(await setField(s, idBox.local, "110101199001010000", "", { label: idBox.label })).toMatchObject({ ok: false, value: "", reason: expect.stringContaining("不代填") });
    expect(run.resume).toBe("通用版");
    expect(run.attention).toEqual([expect.objectContaining({ label: "邮箱", kind: "和画像不同" })]);

    // the user completes the form and submits
    await page.locator("input").nth(3).fill("中共党员");
    await page.locator("input").nth(4).fill("110101199001010000");
    await page.locator("input").nth(5).fill("看好示例汽车的方向");
    await new Promise((r) => setTimeout(r, 500));
    await page.locator("button").click();
    await until(() => currentRun()?.state === "已投递");
    expect(domain.getApplication(app.id)).toMatchObject({ state: "submitted", resumeLabel: "通用版" });
    expect(runActive()).toBe(false); // over: kept as a record, and page.read may use the browser again
    expect(currentRun()!.learned).toEqual(["政治面貌", "为什么选择我司"]);
    const basics = listFacts(db).items.filter((f) => f.kind === "basic").map((f) => `${f.data.field}=${f.data.value}${f.data.company ? `@${f.data.company}` : ""}`);
    expect(basics).toContain("政治面貌=中共党员");
    expect(basics).toContain("为什么选择我司=看好示例汽车的方向@示例汽车"); // a question about the company: kept for that company
    expect(basics.join()).not.toContain("4201");
    // the run is over and stays as a record: a form opened afterwards is not read as 示例汽车's, so the answer kept for
    // that company is not offered there
    await page.goto(pathToFileURL(html).href);
    const read = await callTool("apply.read", {}, { kind: "human", via: "desktop" }, s) as { fields: { label: string; proposed: string; status: string }[] };
    expect(read.fields.find((f) => f.label === "为什么选择我司")).toMatchObject({ proposed: "", status: "由你填写" });
  }, 60_000);
});

describe.skipIf(!CHROME)("助手动表单：一次一个，不和自动填写的这一轮同时", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); Object.assign(PARSE_WAIT, { start: 0, most: 3000 }); BUSY_WAIT.ms = 30_000; });
  it("an act that has waited its time out during the run's pass says so, having written nothing and leaving the pass its mark; after the pass it goes through", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-busy-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    upsertFact(db, { kind: "basic", data: { field: "姓名", value: "李示例" } }, "本人确认");
    const pdf = join(vault, "cv.pdf"); writeFileSync(pdf, "%PDF-1.4 test");
    db.prepare("insert into resume(id, name, file_name, file_path, is_default, created_at) values ('r1', '通用版', 'cv.pdf', ?, 1, '2026-01-01')").run(pdf);
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "工程师", company: "示例", locations: [], publisher: "示例", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, FORM, "utf8");
    // the pass uploads the résumé and then watches the form for the site's parser: here for 4 s, with nothing coming
    Object.assign(PARSE_WAIT, { start: 4000, most: 4000 }); BUSY_WAIT.ms = 300;
    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    const page = await activePage();
    await until(() => currentRun()?.state === "填写中");
    await page.waitForFunction(() => (document.querySelector("input[type=file]") as HTMLInputElement).files!.length > 0);
    const party = (await readForm()).fields.find((f) => f.label === "政治面貌")!;
    const set = () => setField(s, party.local, "群众", "", { label: "政治面貌" });
    await expect(set()).rejects.toMatchObject({ code: "APPLY_BUSY" });
    await expect(set()).rejects.toMatchObject({ code: "APPLY_BUSY" }); // the first did not clear the mark the pass works under
    await expect(addFormEntry(s, "基本信息")).rejects.toMatchObject({ code: "APPLY_BUSY" });
    await expect(removeEntry(s, "基本信息", 0)).rejects.toMatchObject({ code: "APPLY_BUSY" });
    expect(currentRun()!.state).toBe("填写中");
    expect(await page.locator("input").nth(3).inputValue()).toBe("");
    // given the time, two at once wait for the pass and then for each other
    BUSY_WAIT.ms = 30_000;
    expect(await Promise.all([set(), set()])).toEqual([expect.objectContaining({ ok: true, value: "群众" }), expect.objectContaining({ ok: true, value: "群众" })]);
    await until(() => currentRun()?.state === "待你提交");
    stopRun();
  }, 60_000);
});

// Moka's repeated blocks: apply-block-* > blockTitle-* (with 添加) + one apply-fields-* per entry; 添加 appends an empty entry
const ENTRY = (school = "") => `<div class="apply-fields-1 multi-1">
  <div class="apply-field-a"><div class="title-b">学校名称</div><input value="${school}"></div>
  <div class="apply-field-a"><div class="title-b">专业名称</div><input></div>
  <div class="apply-field-a"><div class="title-b">学历</div><select><option>请选择</option><option>本科</option><option>博士</option></select></div>
  <div class="apply-field-a"><div class="title-b">就读时间</div><input placeholder="年"><input placeholder="月"><input placeholder="年"><input placeholder="月"></div>
  <span class="del" onclick="const e = this.closest('.apply-fields-1'); const d = document.createElement('div'); d.className = 'modal'; d.style.cssText = 'position:fixed;top:10px;left:10px;background:#fff'; d.innerHTML = '确定删除吗？<button>取消</button><button>确定</button>'; d.lastChild.onclick = () => { e.remove(); d.remove(); }; document.body.appendChild(d);">删除</span></div>`;
const BLOCKS = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="blockTitle-x1">个人信息</div>
${["姓名", "邮箱", "手机号码", "政治面貌", "民族"].map((l) => `<div class="apply-field-a"><div class="title-b">${l}</div><input></div>`).join("")}
<div class="apply-block-1" id="edu"><div class="blockTitle-1">教育背景 <span class="add"><span>添加</span></span></div>${ENTRY("示例学院")}</div>
<div class="apply-block-1" id="intern"><div class="blockTitle-1">实习经历 <span class="add"><span>添加</span></span></div><div class="apply-fields-1 multi-1">
  <div class="apply-field-a"><div class="title-b">公司名称</div><input></div><div class="apply-field-a"><div class="title-b">职位名称</div><input></div>
  <div class="apply-field-a"><div class="title-b">起止时间</div><input placeholder="年"><input placeholder="月"><input placeholder="年"><input placeholder="月"></div>
  <div class="apply-field-a"><div class="title-b">工作职责</div><textarea></textarea></div></div></div>
<div class="apply-block-1" id="train"><div class="blockTitle-1">培训经历</div><div class="apply-fields-1 multi-1">
  <div class="apply-field-a"><div class="title-b">培训机构</div><input></div><span class="del" onclick="this.closest('.apply-fields-1').remove()">删除</span></div></div>
<div class="apply-block-1" id="award"><div class="blockTitle-1">获奖情况 <span class="add"><span>添加</span></span></div><div class="apply-fields-1 multi-1">
  <div class="apply-field-a"><div class="title-b">奖项名称</div><input></div><div class="apply-field-a"><div class="title-b">获奖时间</div><input type="date"></div></div></div>
<script>
document.querySelector("#edu .add").onclick = () => { const d = document.createElement("div"); d.innerHTML = ${JSON.stringify(ENTRY())}; document.querySelector("#edu").appendChild(d.firstElementChild); };
document.querySelector("#intern .add").onclick = () => { throw new Error("nothing to add here"); };
</script>`;

describe.skipIf(!CHROME)("多段经历 (milestone c)", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });

  it("leaves the entry the site already filled, adds exactly one entry for the missing record, fills it, and adds nothing on the next pass", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-blocks-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    upsertFact(db, { kind: "basic", data: { field: "姓名", value: "李示例" } }, "本人确认");
    upsertFact(db, { kind: "education", data: { school: "示例大学", degree: "博士", major: "控制科学与工程", period: "2021.09—2027.06" } }, "本人确认");
    upsertFact(db, { kind: "education", data: { school: "示例学院", degree: "本科", major: "自动化", period: "2017.09—2021.06" } }, "本人确认");
    upsertFact(db, { kind: "experience", data: { org: "示例科技", role: "算法实习生", period: "2024.07-2024.09", summary: "控制算法实习" } }, "本人确认");
    upsertFact(db, { kind: "experience", data: { org: "校团委", role: "助管", period: "2020.9-2022.6" } }, "本人确认"); // not an internship
    upsertFact(db, { kind: "award", data: { title: "示例杯控制竞赛一等奖", year: "2019", period: "2019.08—2019.08" } }, "本人确认");
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "控制算法工程师", company: "示例汽车", locations: [], publisher: "示例汽车", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, BLOCKS, "utf8");

    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交", 30_000);
    const page = await activePage();
    const entries = await page.evaluate(() => Array.from(document.querySelectorAll("#edu .apply-fields-1")).map((e) => Array.from(e.querySelectorAll("input, select")).map((i) => (i as HTMLInputElement).value || "").join("|")));
    expect(entries).toEqual(["示例学院||请选择||||", "示例大学|控制科学与工程|博士|2021|09|2027|06"]);
    const intern = await page.evaluate(() => Array.from(document.querySelectorAll("#intern input, #intern textarea")).map((i) => (i as HTMLInputElement).value));
    expect(intern).toEqual(["示例科技", "算法实习生", "2024", "07", "2024", "09", "控制算法实习"]);
    // what the run left, the assistant sets box by box: text is written and read back; a list answers with its options
    // when the value is not one of them
    const boxes = (await readForm()).fields;
    const nation = boxes.find((f) => f.label === "民族")!;
    expect(await setField(s, nation.local, "汉族", "", { label: "民族" })).toMatchObject({ ok: true, section: "个人信息", label: "民族", value: "汉族" });
    // the number of another box (the form changed since it was read): nothing is written there
    expect(await setField(s, nation.local, "13800000000", "", { label: "手机号码" })).toMatchObject({ ok: false, value: "汉族", reason: expect.stringContaining("不是你要的那一栏") });
    // the same box again and again is a loop: the fourth write within two minutes is refused
    expect((await setField(s, nation.local, "回族", "", { label: "民族" })).ok).toBe(true);
    expect((await setField(s, nation.local, "汉族", "", { label: "民族" })).ok).toBe(true);
    expect(await setField(s, nation.local, "回族", "", { label: "民族" })).toMatchObject({ ok: false, value: "汉族", reason: expect.stringContaining("已经写了 3 次") });
    const degree = boxes.find((f) => f.label === "学历" && f.value === "请选择")!;
    expect(await setField(s, degree.local, "硕士")).toMatchObject({ ok: false, options: ["请选择", "本科", "博士"] });
    expect(await setField(s, degree.local, "本科")).toMatchObject({ ok: true, value: "本科" });
    // the 年 / 月 / 年 / 月 boxes under one 「就读时间」 are four boxes, each set once — not one box written four times
    const period = boxes.filter((f) => f.label === "就读时间" && f.entry === 0);
    for (const [i, v] of ["2017", "09", "2021", "06"].entries()) expect(await setField(s, period[i].local, v, "", { label: "就读时间", section: "教育背景", entry: 0 })).toMatchObject({ ok: true, value: v });
    await expect(setField(s, 99999, "x")).rejects.toThrow(/没有 local=99999/);
    // an award kept to the month, on a calendar of days: its first day, and the report says so
    expect(await page.evaluate(() => Array.from(document.querySelectorAll("#award input")).map((i) => (i as HTMLInputElement).value))).toEqual(["示例杯控制竞赛一等奖", "2019-08-01"]);
    expect(currentRun()!.attention).toContainEqual(expect.objectContaining({ section: "获奖情况", kind: "和画像不同", detail: expect.stringContaining("按当月 1 日填的") }));
    const form = await readForm();
    expect(planBlocks(db, form.fields)).toEqual([]); // nothing left: a second pass adds nothing
    // a section's entries, added and taken out by the assistant: the delete control inside that entry, its confirmation answered
    expect(await addFormEntry(s, "教育背景")).toMatchObject({ ok: true, entries: 3 });
    expect(await removeEntry(s, "教育背景", 2)).toMatchObject({ ok: true, left: 2 });
    expect(await removeEntry(s, "培训经历", 0)).toMatchObject({ ok: true, left: 0 }); // a section the run itself does not fill
    expect(await removeEntry(s, "实习经历", 0)).toMatchObject({ ok: false, reason: expect.stringContaining("没找到") }); // no delete control there: said, nothing clicked
    await expect(removeEntry(s, "教育背景", 7)).rejects.toThrow(/没有第 7 段/);
    stopRun();
  }, 60_000);
});

// N1: the page after submitting has a few labelled inputs (a job filter) and a success message: that is success, not a next step
const LANDED = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="blockTitle-x1">个人信息</div>
${["姓名", "邮箱", "手机号码", "政治面貌", "民族"].map((l) => `<div class="apply-field-a"><div class="title-b">${l}</div><input></div>`).join("")}
<button onclick="document.body.innerHTML = '<h1>投递成功</h1>' + ['关键词', '城市', '职位类别'].map((l) => '<div class=apply-field-a><div class=title-b>' + l + '</div><input></div>').join('')">提交</button>`;

describe.skipIf(!CHROME)("提交之后 (N1)", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });
  it("a success page that also has a few inputs is recognised as success", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-landed-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    upsertFact(db, { kind: "basic", data: { field: "姓名", value: "李示例" } }, "本人确认");
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "工程师", company: "示例", locations: [], publisher: "示例", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, LANDED, "utf8");
    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交");
    await (await activePage()).locator("button").click();
    await until(() => currentRun()?.state === "已投递");
    expect(domain.getApplication(app.id).state).toBe("submitted");
  }, 60_000);
});

// a section of three entries and a box after it. 「添加」 puts the new entry first; 「删除」 takes the entry's own
// elements out of the page
const SCHOOL = (name: string, more = "", del = "this.closest('.apply-fields-1').remove()") => `<div class="apply-fields-1"><div class="apply-field-a"><div class="title-b">学校名称</div><input value="${name}"></div><div class="apply-field-a"><div class="title-b">专业名称</div><input></div>${more}<span class="del" onclick="${del}">删除</span></div>`;
const ENTRIES = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="apply-block-1" id="edu"><div class="blockTitle-1">教育背景 <span class="add"><span>添加</span></span></div>${["示例大学甲", "示例大学乙", "示例大学丙"].map((n) => SCHOOL(n)).join("")}</div>
<div class="blockTitle-x1">其他</div><div class="apply-field-a"><div class="title-b">特长</div><input maxlength="12"></div>
<script>document.querySelector("#edu .add").onclick = () => document.querySelector("#edu .blockTitle-1").insertAdjacentHTML("afterend", ${JSON.stringify(SCHOOL(""))});</script>`;

// the same section where taking an entry out is asked about first: 乙 with 「确定」, 丙 in other words; 甲 holds a file
// input. A notice with a 「确定」 of its own is on the page all along, and beside 特长 a 「删除」 that is no entry's
const ASKING = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="modal" id="notice" style="position:fixed;top:10px;right:10px">公告<button onclick="window.noticed = 1">确定</button></div>
<div class="apply-block-1" id="edu"><div class="blockTitle-1">教育背景</div>${SCHOOL("示例大学甲", '<div class="apply-field-a"><div class="title-b">学位证书</div><input type="file" style="display:none"></div>')}${SCHOOL("示例大学乙", "", "ask(this, '确定')")}${SCHOOL("示例大学丙", "", "ask(this, '好的')")}</div>
<div class="blockTitle-x1">其他</div><div class="apply-field-a"><div class="title-b">特长</div><input><a onclick="window.cleared = 1">删除</a></div>
<script>
function ask(x, word) { const e = x.closest(".apply-fields-1"), d = document.createElement("div"); d.className = "modal"; d.style.cssText = "position:fixed;top:10px;left:10px;background:#fff";
  d.innerHTML = "确定删除吗？<button>取消</button><button>" + word + "</button>"; d.firstElementChild.onclick = () => d.remove(); d.lastElementChild.onclick = () => { e.remove(); d.remove(); }; document.body.appendChild(d); }
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") document.querySelectorAll(".modal:not(#notice)").forEach((m) => m.remove()); });
</script>`;

describe.skipIf(!CHROME)("一栏的编号跟着这一栏，不跟着位置", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });
  const setup = async (form = ENTRIES) => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-ids-"));
    const db = openDb(join(vault, "t.db"));
    const s: Services = createServices({ db: db, domain: new Domain(db), config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    const html = join(vault, "form.html"); writeFileSync(html, form, "utf8");
    await openBrowser(vault, pathToFileURL(html).href, { headless: true });
    const page = await activePage();
    await page.goto(pathToFileURL(html).href);
    const schools = () => page.evaluate(() => Array.from(document.querySelectorAll("#edu .apply-fields-1")).map((e) => (e.querySelector("input") as HTMLInputElement).value));
    const box = async (label: string, value = "") => (await readForm()).fields.find((f) => f.label === label && f.value === value)!;
    return { s, page, schools, box };
  };

  it("a box keeps its number when an entry is added before it; a number read before an entry was taken out is refused, not sent to the next entry's box", async () => {
    const { s, schools, box } = await setup();
    const [skill, first] = [await box("特长"), await box("学校名称", "示例大学甲")];
    expect(await addFormEntry(s, "教育背景")).toMatchObject({ ok: true, entries: 4 });
    expect(await schools()).toEqual(["", "示例大学甲", "示例大学乙", "示例大学丙"]);
    expect(await box("特长")).toMatchObject({ local: skill.local });
    expect(await box("学校名称", "示例大学甲")).toMatchObject({ local: first.local, entry: 1 });
    // what was read of 乙, then 甲 is taken out: by position that number, caption, section and entry are now 丙's
    const second = await box("学校名称", "示例大学乙");
    expect(second.entry).toBe(2);
    expect(await removeEntry(s, "教育背景", 1)).toMatchObject({ ok: true, left: 3 });
    await expect(setField(s, second.local, "不该写进去", "", { label: "学校名称", section: "教育背景", entry: 2 })).rejects.toThrow(/没有 local=/);
    expect(await schools()).toEqual(["", "示例大学乙", "示例大学丙"]);
    // read again, the box is found and set
    const again = await box("学校名称", "示例大学乙");
    expect(await setField(s, again.local, "示例大学丁", "", { label: "学校名称", section: "教育背景", entry: 1 })).toMatchObject({ ok: true, value: "示例大学丁" });
    expect(await schools()).toEqual(["", "示例大学丁", "示例大学丙"]);
  }, 60_000);

  it("a text longer than its box takes is set cut at a sentence, and the answer says so", async () => {
    const { s, box } = await setup();
    expect(await setField(s, (await box("特长")).local, "控制算法设计与仿真；实时控制与工程部署", "", { label: "特长" })).toMatchObject({ ok: true, value: "控制算法设计与仿真；", reason: expect.stringContaining("最多 12 字") });
  }, 60_000);

  it("taking an entry out: not a box outside any entry, not an entry that does not show what was meant, not with another dialog's 「确定」; an entry holding a file goes", async () => {
    const { s, page, schools } = await setup(ASKING);
    const seen = () => page.evaluate(() => [(window as any).cleared ?? 0, (window as any).noticed ?? 0, document.querySelectorAll(".modal:not(#notice)").length]);
    // entry -1 is every box of the section that is in no entry: the 「删除」 beside 特长 clears an upload, it is no entry's
    expect(await removeEntry(s, "其他", -1)).toMatchObject({ ok: false, reason: expect.stringContaining("段号从 0 起") });
    await expect(callTool("apply.removeEntry", { section: "其他", entry: -1 }, { kind: "human", via: "desktop" }, s)).rejects.toMatchObject({ code: "BAD_INPUT" });
    // 丙 asks in words this does not know: the notice's 「确定」, on the page all along, is not pressed for it, and the question is not left open
    expect(await removeEntry(s, "教育背景", 2, "示例大学丙")).toMatchObject({ ok: false, left: 3, reason: expect.stringContaining("这一段还在") });
    expect(await seen()).toEqual([0, 0, 0]);
    // the entry meant is told by what it shows: entry 1 is 乙, not 甲
    expect(await removeEntry(s, "教育背景", 1, "示例大学甲")).toMatchObject({ ok: false, left: 3, reason: expect.stringContaining("这一段现在是「示例大学乙」") });
    expect(await schools()).toEqual(["示例大学甲", "示例大学乙", "示例大学丙"]);
    expect(await removeEntry(s, "教育背景", 1, "示例大学乙")).toEqual({ ok: true, left: 2, reason: "" }); // its own 「确定」, beside the notice's
    expect(await schools()).toEqual(["示例大学甲", "示例大学丙"]);
    expect(await removeEntry(s, "教育背景", 0, "示例大学甲")).toEqual({ ok: true, left: 1, reason: "" }); // the one with 学位证书, a file
    expect(await schools()).toEqual(["示例大学丙"]);
    expect(await seen()).toEqual([0, 0, 0]);
  }, 60_000);
});

describe.skipIf(!CHROME)("本人的「系统填写」文档：读到的和填进去的是同一份", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });
  it("apply.read maps a box as the run did: the document's answer before the profile's, and what only the document answers", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-doc-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    // a .docx is a zip whose word/document.xml holds the paragraphs
    const docx = join(vault, "系统填写.docx");
    writeFileSync(docx, zipWrite([{ name: "word/document.xml", data: Buffer.from(`<w:document><w:body>${["网申常见栏目", "政治面貌：中共党员", "民族：汉族", "身高/cm：178"].map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`, "utf8") }]));
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [], apply: { referenceDoc: docx } }) });
    for (const [field, value] of [["姓名", "李示例"], ["政治面貌", "群众"]]) upsertFact(db, { kind: "basic", data: { field, value } }, "本人确认");
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "工程师", company: "示例", locations: [], publisher: "示例", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, LANDED, "utf8");
    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交");
    expect(await (await activePage()).evaluate(() => Array.from(document.querySelectorAll("input")).map((i) => i.value))).toEqual(["李示例", "", "", "中共党员", "汉族"]);
    // read without the document, 政治面貌 came back 「已有内容」 with the profile's 群众 proposed, and 民族 as 「画像里没有」
    const read = await callTool("apply.read", {}, { kind: "human", via: "desktop" }, s) as { fields: { label: string; value: string; proposed: string; status: string; how: string }[] };
    expect(read.fields.filter((f) => /政治面貌|民族/.test(f.label)).map((f) => [f.label, f.value, f.proposed, f.status, f.how])).toEqual([["政治面貌", "中共党员", "中共党员", "可填", "文档"], ["民族", "汉族", "汉族", "可填", "文档"]]);
    // a box the form shows only now, which the document answers too: what the person types there is not news to learn
    const page = await activePage();
    await page.evaluate(() => document.querySelector("button")!.insertAdjacentHTML("beforebegin", '<div class="apply-field-a"><div class="title-b">身高</div><input></div>'));
    await page.locator("input").nth(5).fill("178");
    await new Promise((r) => setTimeout(r, 500));
    await page.locator("button").click();
    await until(() => currentRun()?.state === "已投递");
    expect(currentRun()!.learned).toEqual([]);
  }, 60_000);
});

// rows of a list outside the blocks Zhiro fills (技能, 论文 …): 添加 puts a row in and shifts every field below it
const ROWS = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="blockTitle-x1">个人信息</div>
${["姓名", "邮箱", "手机号码"].map((l) => `<div class="apply-field-a"><div class="title-b">${l}</div><input></div>`).join("")}
<div class="blockTitle-x1">专业技能</div>
<div id="skills"><div class="apply-field-a"><div class="title-b">技能名称</div><input></div></div><a id="more">再加一条</a>
<div class="blockTitle-x1">其他</div>
<div class="apply-field-a"><div class="title-b">信息来源</div><input id="from"></div>
<button onclick="document.body.innerHTML='<h1>投递成功</h1>'">提交</button>
<script>document.querySelector("#more").onclick = () => document.querySelector("#skills").insertAdjacentHTML("beforeend", '<div class="apply-field-a"><div class="title-b">技能名称</div><input></div>');</script>`;

describe.skipIf(!CHROME)("提交之后：只记一次，列表里的行不记", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });
  it("a caption that repeats is a row of a list, not 基本信息; a field that moved down is learned once", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-rows-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    upsertFact(db, { kind: "basic", data: { field: "姓名", value: "李示例" } }, "本人确认");
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "工程师", company: "示例", locations: [], publisher: "示例", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, ROWS, "utf8");
    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交");
    const page = await activePage();
    await page.locator("#skills input").nth(0).fill("示例技能甲");
    await page.locator("#from").fill("校园宣讲");
    await new Promise((r) => setTimeout(r, 500));
    await page.locator("#more").click();
    await page.locator("#skills input").nth(1).fill("示例技能乙");
    await new Promise((r) => setTimeout(r, 500));
    await page.locator("button").click();
    await until(() => currentRun()?.state === "已投递");
    expect(currentRun()!.learned).toEqual(["信息来源"]);
    expect(listFacts(db).items.filter((f) => f.kind === "basic").map((f) => f.data.field).sort()).toEqual(["信息来源", "姓名"]);
  }, 60_000);
});

// 技能: a list Zhiro fills an entry a skill; 培训经历: a list it has no filler for, here with its one row
const SKILL = `<div class="apply-fields-1 multi-1"><div class="apply-field-a"><div class="title-b">技能名称</div><input></div>
  <div class="apply-field-a"><div class="title-b">掌握程度</div><select><option>请选择</option><option>一般</option><option>熟练</option><option>精通</option></select></div></div>`;
const LISTS = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<div class="blockTitle-x1">个人信息</div>
${["姓名", "邮箱", "手机号码", "政治面貌"].map((l) => `<div class="apply-field-a"><div class="title-b">${l}</div><input></div>`).join("")}
<div class="apply-block-1" id="skill"><div class="blockTitle-1">专业技能 <span class="add"><span>添加</span></span></div>${SKILL}</div>
<div class="apply-block-1" id="train"><div class="blockTitle-1">培训经历</div><div class="apply-fields-1 multi-1"><div class="apply-field-a"><div class="title-b">培训名称</div><input></div></div></div>
<button onclick="document.body.innerHTML='<h1>投递成功</h1>'">提交</button>
<script>document.querySelector("#skill .add").onclick = () => document.querySelector("#skill").insertAdjacentHTML("beforeend", ${JSON.stringify(SKILL)});</script>`;

describe.skipIf(!CHROME)("技能逐条填；列表里的一行不记成基本信息", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });
  it("one entry a skill with a stated level, the others said; a row typed into a list is not learned, an answer is", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-skill-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    upsertFact(db, { kind: "basic", data: { field: "姓名", value: "李示例" } }, "本人确认");
    upsertFact(db, { kind: "skill", data: { name: "示例语言甲", level: "精通" } }, "本人确认");
    upsertFact(db, { kind: "skill", data: { name: "示例工具乙", level: "熟练" } }, "本人确认");
    upsertFact(db, { kind: "skill", data: { name: "示例软件丁" } }, "本人确认");
    ingest(domain, vault, "moka", "demo", [{ externalId: "1", url: "https://example.com/j", title: "工程师", company: "示例", locations: [], publisher: "示例", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, LISTS, "utf8");
    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交", 30_000);
    const page = await activePage();
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll("#skill .apply-fields-1")).map((e) => Array.from(e.querySelectorAll("input, select")).map((i) => (i as HTMLInputElement).value).join("|")));
    expect(rows.sort()).toEqual(["示例工具乙|熟练", "示例语言甲|精通"]); // in the profile's order; two cards made in one millisecond have none
    expect(currentRun()!.attention).toContainEqual(expect.objectContaining({ section: expect.stringContaining("专业技能"), kind: "留给你", detail: expect.stringContaining("示例软件丁") }));

    await page.locator("#train input").fill("示例培训");
    await page.locator("input").nth(3).fill("群众");
    await new Promise((r) => setTimeout(r, 500));
    await page.locator("button").click();
    await until(() => currentRun()?.state === "已投递");
    expect(currentRun()!.learned).toEqual(["政治面貌"]);
    expect(listFacts(db).items.filter((f) => f.kind === "basic").map((f) => f.data.field).sort()).toEqual(["姓名", "政治面貌"]);
  }, 90_000);
});

// 北森's shape: a select's list is a layer at the end of <body>, and it is gone once the driver has pressed Escape
const LAYERED = `<!doctype html><meta charset="utf-8"><title>申请职位</title>
<h3>个人信息</h3>
${["姓名", "邮箱", "手机号码", "微信"].map((l) => `<div class="form-item"><div class="form-item__title"><label class="form-item__text">${l}</label></div><div class="form-item__control"><div class="phoenix-input"><input class="phoenix-input__input"></div></div></div>`).join("")}
<div class="form-item"><div class="form-item__title"><label class="form-item__text">政治面貌</label></div><div class="form-item__control"><div class="phoenix-select" id="party"><input readonly placeholder="请选择"><span class="phoenix-select__tipEle"></span></div></div></div>
<script>
document.querySelector("#party").onclick = () => { document.querySelector(".common-unmodeled-layer")?.remove(); const l = document.createElement("div"); l.className = "common-unmodeled-layer";
  l.innerHTML = '<div class="phoenix-selectList">' + ["群众", "共青团员"].map((t) => '<div class="phoenix-selectList__listItem">' + t + "</div>").join("") + "</div>"; document.body.appendChild(l); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.querySelector(".common-unmodeled-layer")?.remove(); });
</script>`;

describe.skipIf(!CHROME)("没填上的控件：记录里有当时的弹层", () => {
  afterAll(async () => { stopRun(); await closeBrowser(); });
  it("the record of a control that could not be set holds the list the driver had open, from the run's pass and from apply.set alike", async () => {
    const vault = mkdtempSync(join(tmpdir(), "jobos-kept-"));
    const db = openDb(join(vault, "t.db"));
    const domain = new Domain(db);
    const s: Services = createServices({ db: db, domain, config: testConfig(vault, { reminders: { daysBefore: [] }, sources: [] }) });
    for (const [field, value] of [["姓名", "李示例"], ["政治面貌", "中共党员"]]) upsertFact(db, { kind: "basic", data: { field, value } }, "本人确认");
    ingest(domain, vault, "beisen", "demo", [{ externalId: "1", url: "https://example.com/j", title: "工程师", company: "示例", locations: [], publisher: "示例", grade: "官方", isOriginal: true, confidence: 1 } as any]);
    const app = domain.createApplication((db.prepare("select id from position").get() as any).id);
    const html = join(vault, "form.html"); writeFileSync(html, LAYERED, "utf8");
    await startRun(s, app.id, { tickMs: 100, headless: true, url: pathToFileURL(html).href });
    await until(() => currentRun()?.state === "待你提交");
    expect(currentRun()!.attention).toEqual([expect.objectContaining({ label: "政治面貌", kind: "没填上", detail: "没有「中共党员」这个选项" })]);
    const record = () => readFileSync(join(vault, "runs", "apply", `${app.id}.debug.html`), "utf8");
    const lists = () => record().match(/<div class="common-unmodeled-layer"><div class="phoenix-selectList">.*?共青团员/g)?.length ?? 0;
    expect(record()).toContain("个人信息 / 政治面貌: 没有「中共党员」这个选项");
    expect(lists()).toBe(1); // the list itself, closed before the record was written
    const party = (await readForm()).fields.find((f) => f.label === "政治面貌")!;
    expect(await setField(s, party.local, "无党派人士", "", { label: "政治面貌" })).toMatchObject({ ok: false, reason: "没有「无党派人士」这个选项", options: ["群众", "共青团员"] });
    expect(record()).toContain("个人信息 / 政治面貌: 没有「无党派人士」这个选项");
    expect(lists()).toBe(2);
    stopRun();
  }, 60_000);
});

describe("打开的是「页面不存在」", () => {
  it("a not-found address or a short page that says so is a dead page; a list of posts or a long page that mentions it is not", async () => {
    const { deadPage } = await import("./apply-run.js");
    expect(deadPage("https://wecruit.hotjob.cn/SU66cdaa3d1c240e39b5dccc8f/mc/notFound?prompt=500", "")).toBe(true);
    expect(deadPage("https://jobs.example.cn/campus/detail?id=1", "抱歉，您访问的页面不存在\n返回首页")).toBe(true);
    expect(deadPage("https://jobs.example.cn/campus/detail?id=1", "该职位已下线")).toBe(true);
    expect(deadPage("https://jobs.example.cn/campus/list", "职位列表\n控制算法工程师\n立即申请")).toBe(false);
    expect(deadPage("https://jobs.example.cn/campus/help", "常见问题：提示「页面不存在」怎么办？".padEnd(500, "。"))).toBe(false);
    expect(deadPage("https://jobs.example.cn/campus/notFoundation", "")).toBe(false);
  });
});

describe("提交之后 (N7): success beside a form that is still there", () => {
  const f = (label: string, disabled = false) => ({ label, disabled });
  const known = new Set(["姓名", "邮箱", "手机号码", "最高学历"]);
  const form = [f("姓名"), f("邮箱"), f("手机号码"), f("最高学历")];
  it("a success dialog over the form counts, a success hint that was there all along does not", () => {
    expect(submittedNow("投递成功 感谢你的申请 姓名 邮箱", "姓名 邮箱 手机号码", form, known)).toBe(true);
    expect(submittedNow("提交成功后请等待通知 姓名 邮箱", "提交成功后请等待通知 姓名 邮箱", form, known)).toBe(false);
    expect(submittedNow("姓名 邮箱 手机号码", "姓名 邮箱", form, known)).toBe(false);
  });
  it("a success page that only echoes read-only fields counts; the form gone with a success message counts", () => {
    expect(submittedNow("提交成功，请等待通知", "姓名 邮箱", [f("姓名", true), f("邮箱", true), f("手机号码", true)], known)).toBe(true);
    expect(submittedNow("投递成功", "", [f("搜索")], known)).toBe(true);
  });
});

describe("提交之前 (N14/N16): prompts that mention success are not success", () => {
  const f = (label: string, disabled = false) => ({ label, disabled });
  const known = new Set(["姓名", "邮箱", "手机号码", "最高学历"]);
  const form = [f("姓名"), f("邮箱"), f("手机号码"), f("最高学历")];
  it("a confirm dialog over the form, or a read-only check page, is not submitted", () => {
    expect(submittedNow("确定要提交吗？提交成功后将无法修改 取消 确定 姓名 邮箱 手机号码", "姓名 邮箱", form, known)).toBe(false);
    expect(submittedNow("请核对信息，提交成功后不可修改 确认提交", "姓名", [f("姓名", true), f("邮箱", true), f("手机号码", true)], known)).toBe(false);
  });
  it("a form-borne hint 「提交成功后…」 never counts, so the real dialog after it still does", () => {
    const hint = "提交成功后请留意邮件 姓名 邮箱 手机号码";
    expect(submittedNow(hint, hint, form, known)).toBe(false);
    expect(submittedNow("投递成功！感谢你的申请 " + hint, hint, form, known)).toBe(true);
  });
});

describe("提交之前/之后 (N18): only what appeared since the hand-over decides", () => {
  const f = (label: string, disabled = false) => ({ label, disabled });
  const known = new Set(["姓名", "邮箱", "手机号码", "最高学历"]);
  const form = [f("姓名"), f("邮箱"), f("手机号码"), f("最高学历")];
  it("a form that always said 「提交成功后不可修改」 still gets its real success dialog recognised", () => {
    const atFill = "请仔细填写，提交成功后不可修改\n姓名\n邮箱\n手机号码";
    expect(submittedNow(atFill, atFill, form, known)).toBe(false);
    expect(submittedNow("投递成功！\n" + atFill, atFill, form, known)).toBe(true);
    expect(submittedNow("确定要提交吗？\n" + atFill, atFill, form, known)).toBe(false);
  });
  it("a success sentence that asks to 核对 is still a success", () => {
    expect(submittedNow("投递成功，请核对您的信息\n姓名\n邮箱\n手机号码", "姓名\n邮箱\n手机号码", form, known)).toBe(true);
  });
});

describe("提交之后 (N20/N22): whole-line comparison and what is new since the last look", () => {
  const f = (label: string, disabled = false) => ({ label, disabled });
  const known = new Set(["姓名", "邮箱", "手机号码", "最高学历"]);
  const form = [f("姓名"), f("邮箱"), f("手机号码"), f("最高学历")];
  const hint = "请仔细填写，提交成功后不可修改\n姓名\n邮箱\n手机号码";
  it("N20: a bare 「提交成功」 line is new even though it is a substring of the hint", () => {
    expect(submittedNow("提交成功\n我知道了\n" + hint, hint, form, known)).toBe(true);
  });
  it("N22: a success dialog stacked over the confirm dialog counts, judged by what appeared since the last look", () => {
    const confirming = "确定要提交吗？\n取消\n确定\n" + hint;
    expect(submittedNow(confirming, hint, form, known, hint)).toBe(false);
    expect(submittedNow("投递成功\n" + confirming, hint, form, known, confirming)).toBe(true);
  });
});

describe("提交之后 (N23): a line the form had at hand-over is never news, even after it scrolled away and back", () => {
  const f = (label: string) => ({ label });
  const known = new Set(["姓名", "邮箱", "手机号码", "最高学历"]);
  const form = [f("姓名"), f("邮箱"), f("手机号码"), f("最高学历")];
  const atFill = "感谢您申请示例汽车\n姓名\n邮箱\n手机号码";
  it("welcome banner gone then back: still 待你提交; a real success dialog still counts", () => {
    const without = "姓名\n邮箱\n手机号码";
    expect(submittedNow(atFill, atFill, form, known, without)).toBe(false);
    expect(submittedNow("投递成功\n" + atFill, atFill, form, known, atFill)).toBe(true);
  });
});

describe("提交之后 (N27–N29): a welcome header is not success on any page; more check-page wordings", () => {
  const f = (label: string) => ({ label });
  const known = new Set(["姓名", "邮箱", "手机号码", "最高学历"]);
  const form = [f("姓名"), f("邮箱"), f("手机号码"), f("最高学历")];
  it("N27: the header 「感谢您申请…」 that follows the user to a thin page or a check page is not a submission", () => {
    const atFill = "感谢您申请示例汽车\n姓名\n邮箱\n手机号码";
    expect(submittedNow("感谢您申请示例汽车\n兴趣爱好\n特长", atFill, [f("兴趣爱好"), f("特长")], known, atFill)).toBe(false);
    expect(submittedNow("投递成功\n感谢您申请示例汽车", atFill, [], known, atFill)).toBe(true);
  });
  it("N28: a welcome line rendered after the hand-over is still not success; real thanks are", () => {
    const atFill = "姓名\n邮箱\n手机号码";
    expect(submittedNow("感谢您申请示例汽车\n" + atFill, atFill, form, known, atFill)).toBe(false);
    expect(submittedNow("感谢您的投递\n" + atFill, atFill, form, known, atFill)).toBe(true);
  });
});
