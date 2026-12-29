/** Which posts leave the everyday lists, and why (old cohort, a deadline long past, taken down). */
import { describe, it, expect } from "vitest";
import { maybeOpen, staleReason, cohortYears } from "./stale.js";

const T = "2026-10-22";
describe("stale posts", () => {
  it("reads cohort years from titles and batches", () => {
    expect(cohortYears("2026届、2027届")).toEqual([2026, 2027]);
    expect(cohortYears("雅思授课教师-26届校招")).toEqual([2026]);
    expect(cohortYears("控制算法工程师")).toEqual([]);
  });
  it("an earlier cohort, a deadline over a week gone, a post taken down; the rest stays", () => {
    expect(staleReason({ title: "26届校招：营销管培生" }, "2027届", T)).toBe("往届：标题写的是 26 届");
    expect(staleReason({ title: "鲸英领袖生(2027届/2026届应届生)" }, "2027届", T)).toBe("");
    expect(staleReason({ title: "营养顾问培训生（26届可投）" }, "2026届、2027届", T)).toBe(""); // earlier ones may also apply
    expect(staleReason({ title: "管培生（26届及以后）" }, "2027届", T)).toBe("");
    expect(staleReason({ title: "算法工程师" }, "2026届", T)).toBe("往届批次：26 届"); // last season's batch
    expect(staleReason({ title: "算法工程师" }, "2026届、2027届", T)).toBe("");
    expect(staleReason({ title: "算法工程师" }, "2026届", "2026-05-10")).toBe(""); // in May 2026 that batch is the current one
    expect(staleReason({ title: "控制算法工程师" }, "", T)).toBe("");
    expect(staleReason({ title: "控制算法工程师", deadline: { expired: true, date: "2026-10-10" } }, "2027届", T)).toBe("截止（2026-10-10）已过一周以上");
    expect(staleReason({ title: "控制算法工程师", deadline: { expired: true, date: "2026-10-18" } }, "2027届", T)).toBe(""); // 补录 may still come
    expect(staleReason({ title: "控制算法工程师", status: "closed" }, "2027届", T)).toBe("源站已撤下");
  });
  it("a sheet's row with no deadline, entered long ago: 实习 after 120 days, the rest after 180", () => {
    const why = (kind: string, posted: string | undefined, deadline?: Parameters<typeof staleReason>[0]["deadline"]) => staleReason({ title: "控制算法工程师", kind, posted, deadline }, "2027届", T);
    expect(why("实习", "2026-06-20")).toContain("2026-06-20");
    expect(why("实习", "2026-06-30")).toBe("");
    expect(why("校招", "2026-06-20")).toBe("");
    expect(why("校招", "2026-04-20")).toContain("180 天");
    expect(why("校招", "2026-04-20", { date: "2026-12-31" })).toBe("");
    expect(why("校招", "2026-04-20", { date: null, source: { grade: "本人" } })).toBe(""); // the person said it is open
    expect(why("校招", undefined)).toBe("");
  });
  it("a post whose site has listed nothing since a day: out of the lists, whatever deadline it once had, and still found by name", () => {
    const why = (deadline?: Parameters<typeof staleReason>[0]["deadline"]) => staleReason({ title: "控制算法工程师", emptied: "2026-10-01", deadline }, "2027届", T);
    expect(why()).toBe("官网从 2026-10-01 以后没再列出任何岗位");
    expect(why({ date: "2027-08-31", source: { grade: "官方" } })).toContain("2026-10-01");
    expect(why({ date: "2027-08-31", source: { grade: "本人" } })).toBe("");
    expect(maybeOpen(why())).toBe(true);
    expect(maybeOpen("源站已撤下")).toBe(false);
  });
});
