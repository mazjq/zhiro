/** P4: the morning brief says what changed — must-do always, the rest only when new or changed. */
import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { seedWorld } from "../eval/seed.js";
import { latestBrief, makeBrief, runBrief } from "./brief.js";
import { briefDue, nextAt, normalizeAt } from "../workflows/daily.js";

const H = 3600_000, DAY = 24 * H;
const world = () => seedWorld(mkdtempSync(join(tmpdir(), "zhiro-brief-daily-")));

describe("the daily brief", () => {
  it("must-do, new matched posts, and hanging drafts; the next day only what changed (must-do stays)", async () => {
    const { s, app, pos } = await world();
    const db = s.domain.db, now = Date.now();
    // a test tomorrow on an application
    db.prepare("update stage set scheduled_at = null").run();
    db.prepare("insert into stage(id, application_id, kind, scheduled_at, created_at) values ('st1', ?, '笔试', ?, '')").run(app.chutian, new Date(now + 40 * H).toISOString());
    // a newly seen post the profile matches
    const p = (db.prepare("select p.id from position p where not exists (select 1 from application a where a.position_id = p.id) limit 1").get() as any).id; void pos;
    const co = (db.prepare("select c.company_id from position p join campaign c on c.id = p.campaign_id where p.id = ?").get(p) as any).company_id;
    db.prepare("update position set created_at = ?, watch_priority = null where id = ?").run(new Date(now - H).toISOString(), p);
    db.prepare("insert or replace into recommendation(id, company_id, position_id, mode, tag, score, reason, run_id, created_at) values (?,?,?,?,?,?,?,?,?)").run(ulid(), co, p, "profile_match", "画像匹配", 90, "优先考虑：飞行控制", "", new Date().toISOString());
    // a draft left for a week
    const draft = (db.prepare("select id from application where state = 'draft' limit 1").get() as any)?.id;
    if (draft) db.prepare("update application set updated_at = ? where id = ?").run(new Date(now - 7 * DAY).toISOString(), draft);

    const b = runBrief(db, now);
    expect(b.must.some((x) => x.text.startsWith("笔试"))).toBe(true);
    expect(b.fresh.map((x) => x.key)).toContain(`new:${p}`);
    if (draft) expect(b.hanging.some((x) => x.key === `hang:idle:${draft}` || x.key === `hang:past:${draft}`)).toBe(true);
    expect(latestBrief(db)?.id).toBe(b.id);
    expect((db.prepare("select count(*) as n from notice where kind = 'brief'").get() as any).n).toBe(1);

    const again = runBrief(db, now + DAY);
    expect(again.fresh.map((x) => x.key)).not.toContain(`new:${p}`); // told yesterday, unchanged
    expect(again.must.some((x) => x.text.startsWith("笔试"))).toBe(true); // must-do is always there
  });

  it("keeps what did not fit for the next brief, counts a match made later, and does not nag every day", async () => {
    const { s } = await world();
    const db = s.domain.db, now = Date.now();
    db.prepare("delete from recommendation").run();
    for (const k of ["b", "c"]) db.prepare(`insert into position(id, campaign_id, title, created_at, updated_at) select id || '-${k}', campaign_id, title || '${k}', created_at, updated_at from position p where not exists (select 1 from application a where a.position_id = p.id)`).run();
    const free = (db.prepare("select p.id, c.company_id co from position p join campaign c on c.id = p.campaign_id where not exists (select 1 from application a where a.position_id = p.id) limit 18").all() as any[]);
    expect(free.length).toBe(18);
    const match = (x: any, at: number) => db.prepare("insert into recommendation(id, company_id, position_id, mode, tag, score, reason, run_id, created_at) values (?,?,?,?,?,?,?,?,?)").run(ulid(), x.co, x.id, "profile_match", "画像匹配", 80, "可迁移：控制", "", new Date(at).toISOString());
    for (const x of free) db.prepare("update position set created_at = ?, watch_priority = null, status = 'open' where id = ?").run(new Date(now - H).toISOString(), x.id);
    for (const x of free.slice(0, 17)) match(x, now);
    expect(runBrief(db, now).fresh.length).toBe(15);
    match(free[17], now + H); // the post came in before the first brief, its match after
    const next = runBrief(db, now + DAY).fresh.map((x) => x.key);
    expect(next.length).toBe(3);
    expect(next).toContain(`new:${free[17].id}`);

    const draft = (db.prepare("select id from application where state = 'draft' limit 1").get() as any)?.id;
    db.prepare("update campaign set closes_at = null where id = (select campaign_id from application where id = ?)").run(draft);
    db.prepare("update application set updated_at = ? where id = ?").run(new Date(now - 7 * DAY).toISOString(), draft);
    const idle = (t: number) => runBrief(db, t).hanging.some((x) => x.key === `hang:idle:${draft}`);
    expect(idle(now + 2 * DAY)).toBe(true);
    expect(idle(now + 3 * DAY)).toBe(false); // one more day in the count is not a change
    expect(idle(now + 9 * DAY)).toBe(true); // a week on, said again
  });

  it("a new post at a 重点 company is news even when the matcher did not pick it, and goes first", async () => {
    const { s } = await world();
    const db = s.domain.db, now = Date.now();
    db.prepare("delete from recommendation").run();
    const p = db.prepare("select p.id, c.company_id co from position p join campaign c on c.id = p.campaign_id where not exists (select 1 from application a where a.position_id = p.id) limit 1").get() as any;
    db.prepare("update position set created_at = ?, watch_priority = null, status = 'open' where id = ?").run(new Date(now - H).toISOString(), p.id);
    db.prepare("insert into recommendation(id, company_id, position_id, mode, tag, score, reason, run_id, created_at) values (?,?,'','manual','重点',5,'',?,?)").run(ulid(), p.co, "", new Date().toISOString());
    const b = runBrief(db, now);
    expect(b.fresh.map((x) => x.key)).toContain(`new:${p.id}`);
    expect(b.fresh[0].text.startsWith("重点公司 · ")).toBe(true);
    expect(runBrief(db, now + DAY).fresh.map((x) => x.key)).not.toContain(`new:${p.id}`); // said once
  });

  it("adds up every lookup since the last brief, and writes nothing when the brief cannot be kept", async () => {
    const { s } = await world();
    const db = s.domain.db, now = Date.now();
    const runs = [{ at: new Date(now - 3 * H).toISOString(), attempted: 4, positions: 2, remaining: 9, companies: ["甲"] }, { at: new Date(now - H).toISOString(), attempted: 3, positions: 1, remaining: 7, companies: ["乙"] }];
    db.prepare("insert into workflow(id, kind, subject_id, idempotency_key, checkpoint_json, created_at, updated_at) values ('lr', 'lead_resolve', 'leads', 'lr', ?, '', ?)").run(JSON.stringify({ runs }), new Date(now).toISOString());
    db.prepare("insert into brief_run(id, at, since, brief_json) values ('b0', ?, ?, '{}')").run(new Date(now - 5 * H).toISOString(), new Date(now - DAY).toISOString());
    const f = runBrief(db, now).found[0];
    expect(f.text).toContain("读了 7 家");
    expect(f.text).toContain("补出 3 个");
    expect(f.text).toContain("还剩 7 家");

    const count = () => [(db.prepare("select count(*) n from brief_item").get() as any).n, (db.prepare("select count(*) n from brief_run").get() as any).n];
    const before = count();
    db.exec("alter table notice rename to notice_gone");
    db.prepare("insert into stage(id, application_id, kind, scheduled_at, created_at) select 'stx', id, '笔试', ?, '' from application where state = 'submitted' limit 1").run(new Date(now + DAY + 2 * H).toISOString());
    expect(() => runBrief(db, now + DAY)).toThrow();
    expect(count()).toEqual(before);
    db.exec("alter table notice_gone rename to notice");
  });

  it("an application an agent recorded as sent, with no mail or word of the person since, is asked about (R19)", async () => {
    const { s, app } = await world();
    const db = s.domain.db, now = Date.now();
    const id = app.chutian;
    db.prepare("update application set state = 'submitted' where id = ?").run(id);
    db.prepare("delete from application_event where application_id = ? and kind = 'state'").run(id);
    db.prepare("delete from message where application_id = ?").run(id);
    db.prepare("insert into application_event(id, application_id, at, kind, detail, source) values ('ev1', ?, ?, 'state', 'draft → submitted: 平台已提交', 'agent:mcp')").run(id, new Date(now - 5 * DAY).toISOString());
    const asked = (at: number) => makeBrief(db, at).hanging.some((x) => x.key === `hang:unproven:${id}`);
    expect(asked(now)).toBe(true);
    db.prepare("insert into message(id, account, message_id, sender, subject, received_at, body_path, category, application_id, status, created_at) values ('m1', 'a', 'x', 'hr', '投递成功', ?, '', '投递确认', ?, 'filed', ?)").run(new Date(now).toISOString(), id, new Date(now).toISOString());
    expect(asked(now)).toBe(false); // a confirmation came in
  });

  it("subscriptions still tried but not read for a week come up as one line, by reason; one that read since does not", async () => {
    const { s } = await world();
    const db = s.domain.db, now = Date.now();
    const run = db.prepare("insert into scan_run(id, source, config_id, started_at, finished_at, complete, error) values (?,?,?,?,?,0,?)");
    const at = (d: number) => new Date(now - d * DAY).toISOString();
    for (const id of ["dead", "dead2"]) for (const d of [10, 6, 1]) run.run(ulid(), "zhilian", id, at(d), at(d), "ZERO_POSTS: 智联：没找到有岗位的校招机构号 x");
    for (const d of [9, 2]) run.run(ulid(), "dayee", "changed", at(d), at(d), "SCHEMA_CHANGED: 大易 listPosition：parameter error: recruitType");
    for (const d of [9, 1]) run.run(ulid(), "moka", "back", at(d), at(d), d === 9 ? "SITE_DOWN: x" : "");
    run.run(ulid(), "beisen", "new", at(2), at(2), "BLOCKED: HTTP 403 x"); // failing for two days only
    run.run(ulid(), "job51", "gone", at(20), at(20), "SITE_DOWN: x"); // no longer tried: removed
    // had posts, has none now: between seasons, not broken
    db.prepare("insert into scan_run(id, source, config_id, started_at, finished_at, complete, found, error) values (?,?,?,?,?,1,8,'')").run(ulid(), "beisen", "season", at(12), at(12));
    for (const d of [9, 1]) run.run(ulid(), "beisen", "season", at(d), at(d), "ZERO_POSTS: 官网读到了，但一个岗位都没有");
    // a captured notice is not a subscription: its re-check leaves a row only when it fails
    for (const d of [10, 3]) run.run(ulid(), "capture", "notice", at(d), at(d), "recheck: SITE_DOWN: ENOTFOUND x");
    // taken out of the configuration: it last read fine eight days ago and is not tried any more
    db.prepare("insert into scan_run(id, source, config_id, started_at, finished_at, complete, found, error) values (?,?,?,?,?,1,8,'')").run(ulid(), "feishu-jobs", "removed", at(12), at(12));
    db.prepare("insert into scan_run(id, source, config_id, started_at, finished_at, complete, found, error) values (?,?,?,?,?,1,8,'')").run(ulid(), "feishu-jobs", "removed", at(7.5), at(7.5));
    const line = makeBrief(db, now).hanging.find((x) => x.key === "hang:sources");
    expect(line?.text).toBe("3 个订阅一周多没读成（官网读到了，但一个岗位都没有 2；官网改版，读取方式要更新 1）：这些公司的岗位可能不全，在「配置 → 订阅」里看");
    // one more stuck the next day is not news; twice as many is
    const state = () => makeBrief(db, now).hanging.find((x) => x.key === "hang:sources")!.state;
    const add = (id: string) => { for (const d of [10, 1]) run.run(ulid(), "zhilian", id, at(d), at(d), "SITE_GONE: x"); };
    add("dead3"); const four = state();
    add("dead4"); expect(state()).toBe(four); // 4 → 5
    for (const id of ["dead5", "dead6", "dead7"]) add(id);
    expect(state()).not.toBe(four); // 8
  });

  it("a reminder nobody opened that could not be pressed by text message is said, once for each new one", async () => {
    const db = (await world()).s.domain.db;
    const now = Date.now(), at = (h: number) => new Date(now - h * H).toISOString();
    const file = db.prepare("insert into notice(id, key, kind, urgency, title, body, state, blocked_reason, sent_at, created_at, level) values (?, ?, 'exam', 'now', '面试', '[]', ?, ?, ?, ?, 1)");
    expect(makeBrief(db, now).hanging.find((x) => x.key === "hang:press")).toBeUndefined();
    file.run("n1", "k1", "unconfirmed", "press:sms", at(30), at(30));
    file.run("n2", "k2", "read", "press:sms", at(20), at(20));       // opened in the end: it reached the person
    file.run("n3", "k3", "unconfirmed", "", at(10), at(10));          // unopened, but everything meant to be tried was
    file.run("n4", "k4", "unconfirmed", "press:sms", at(9 * 24), at(9 * 24)); // more than a week ago
    const line = makeBrief(db, now).hanging.find((x) => x.key === "hang:press")!;
    expect(line.text).toBe("这一周有 1 条提醒发出后没确认到你看过，短信加急也没发出去（飞书答：加急额度已用完）。额度恢复之前，这类提醒只会停在飞书里，重要的时间请自己再记一处");
    const before = line.state;
    file.run("n5", "k5", "sent", "press:sms", at(1), at(1));
    expect(makeBrief(db, now).hanging.find((x) => x.key === "hang:press")!.state).not.toBe(before);
  });

  it("a model that answers nothing for two days is the first thing to do; one answer and the line is gone", async () => {
    const db = (await world()).s.domain.db;
    const now = Date.now();
    const use = db.prepare("insert into llm_usage(id, at, purpose, ref, provider, model, input, output, cache_read, total, cost) values (?,?,?,'','p','m',0,0,0,?,0)");
    use.run(ulid(), new Date(now - 20 * DAY).toISOString(), "inbox.poll", 900); // the last time it answered
    for (let i = 0; i < 4; i++) use.run(ulid(), new Date(now - H * (i + 1)).toISOString(), "inbox.poll", 0);
    const line = () => makeBrief(db, now).must.find((x) => x.key === "must:model");
    expect(line()).toBeUndefined(); // four empty calls are not yet a pattern
    use.run(ulid(), new Date(now - 5 * H).toISOString(), "lead.resolve", 0);
    expect(line()?.text).toMatch(/^后台用的模型从 \d+ 月 \d+ 日 起没有回答（这两天 5 次都落空）：招聘邮件没在识别，岗位也没在细读。到「配置 → 模型」重新登录$/);
    use.run(ulid(), new Date(now - 60_000).toISOString(), "inbox.poll", 1200);
    expect(line()).toBeUndefined();
  });

  it("takes only a real hour and minute", () => {
    expect(normalizeAt("8:05")).toBe("08:05");
    expect(normalizeAt("23:59")).toBe("23:59");
    expect(normalizeAt("99:99")).toBeNull();
    expect(normalizeAt("24:00")).toBeNull();
  });

  it("is made at the person's hour", () => {
    const at = new Date("2026-10-22T07:30:00").getTime();
    expect(new Date(nextAt("08:00", at)).getHours()).toBe(8);
    expect(nextAt("08:00", at) - at).toBe(30 * 60_000);
    expect(nextAt("07:00", at) - at).toBe(23.5 * H);
    expect(new Date(nextAt("bad", at)).getHours()).toBe(8);
  });

  it("is made once on a start after missed days, and not again at the hour that follows", () => {
    const t = (s: string) => new Date(s).getTime();
    // the computer was off for five days and is opened before today's hour: one brief now
    expect(briefDue(t("2026-11-04T08:00:00"), "08:00", t("2026-11-09T07:34:00"))).toBe(true);
    // that one stands for 08:00 the same morning
    expect(briefDue(t("2026-11-09T07:34:00"), "08:00", t("2026-11-09T08:00:00"))).toBe(false);
    expect(briefDue(t("2026-11-09T07:34:00"), "08:00", t("2026-11-10T08:00:00"))).toBe(true);
    // the ordinary day: yesterday's brief, today's hour
    expect(briefDue(t("2026-11-08T08:00:01"), "08:00", t("2026-11-09T07:59:00"))).toBe(false);
    expect(briefDue(t("2026-11-08T08:00:01"), "08:00", t("2026-11-09T08:00:00"))).toBe(true);
    // the first start waits for the hour
    expect(briefDue(null, "08:00", t("2026-11-09T07:34:00"))).toBe(false);
    expect(briefDue(null, "08:00", t("2026-11-09T08:00:00"))).toBe(true);
  });
});
