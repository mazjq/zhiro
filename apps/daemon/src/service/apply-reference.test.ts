/** The person's 「系统填写」 document, and what the first real Moka form showed was wrong (2026-10-14). */
import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db.js";
import { upsertFact } from "./profile.js";
import { parseReference, parseAward } from "./apply-reference.js";
import { mapFields, refAnswer, pickOption, type FormField } from "./apply.js";
import { planBlocks, valueIn } from "./apply-blocks.js";
import { optionAliases } from "./apply-widgets.js";

const DOC = [
  "主要专业成果", "一、第一作者论文", "1. A. Author, … Journal of Examples, 2023.（第一作者，SCI，JCR Q1）",
  "奖惩信息", "一、奖励（按时间倒序）",
  "1. 2026年 江苏省第九届“挑战杯”大学生创业计划竞赛一等奖（省级，团队项目《海上灯塔》）",
  "2. 2018年 东海科技大学（南京）物理竞赛三等奖、数学竞赛三等奖（校级）",
  "3. 2021年 东海科技大学（南京）校级优秀本科毕业论文（前5%）",
  "二、惩处", "无",
  "*爱好", "网球、滑雪。", "68/2000",
  "*特长", "1. 控制算法设计与仿真", "2. 实时控制与工程部署",
  "自我评价", "控制科学与工程直博。", "另外的版本：", "不该读到的另一版。",
  "网申常见栏目", "说明：下面是 Zhiro 读的", "身高/cm：178", "体重/kg：待填", "高考分数：待填（只写数字）", "参加高考地：浙江省", "MBTI：INTJ",
  "项目经历", "项目名称：仓储机器人调度系统开发项目", "项目描述：校企合作横向项目。", "担任角色：技术负责人", "项目职责：组织完成上位机系统。",
];

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "jobos-ref-")), "t.db"));
  upsertFact(d, { kind: "basic", data: { field: "英语水平", value: "CET-6" } }, "本人确认");
  upsertFact(d, { kind: "preference", data: { field: "期望薪资", value: "面议" } }, "本人确认");
  upsertFact(d, { kind: "education", data: { school: "东海科技大学（南京）", degree: "博士", major: "控制科学与工程", period: "2021.09—2027.06" } }, "本人确认");
  upsertFact(d, { kind: "basic", data: { field: "发送动态码", value: "x7k2" } }, "本人确认"); // learned once from a form: never offered again
  upsertFact(d, { kind: "award", data: { title: "全国大学生数学建模竞赛 · 全国二等奖", year: "2019" } }, "材料自述");
  upsertFact(d, { kind: "award", data: { title: "全国大学生数学建模竞赛（本科组）· 全国二等奖", year: "2019" } }, "材料自述");
  upsertFact(d, { kind: "project", data: { title: "仓储机器人调度系统开发项目", role: "技术负责人", summary: "组织完成上位机系统。", description: "校企合作横向项目。", period: "2025.10-2026.10" } }, "本人确认");
  return d;
}
const field = (label: string, type = "text", extra: Partial<FormField> = {}): FormField => ({ index: 0, local: 0, frame: "", section: "个人信息", label, type, required: true, options: [], value: "", placeholder: "", name: "", entry: -1, ...extra });

describe("the 系统填写 document", () => {
  it("reads awards (two in one line become two), 爱好, 特长, the first 自我评价, 「栏目：值」 lines and projects; 待填 is no value", () => {
    const r = parseReference(DOC);
    expect(r.awards.map((a) => a.title)).toEqual(["江苏省第九届“挑战杯”大学生创业计划竞赛一等奖", "东海科技大学（南京）物理竞赛三等奖", "东海科技大学（南京）数学竞赛三等奖", "东海科技大学（南京）校级优秀本科毕业论文（前5%）"]);
    expect(r.awards[0]).toMatchObject({ year: "2026", level: "省级", note: "团队项目《海上灯塔》" });
    expect(r.fields.get("爱好")).toBe("网球、滑雪。");
    expect(r.fields.get("个人特长")).toBe("1. 控制算法设计与仿真\n2. 实时控制与工程部署");
    expect(r.fields.get("自我评价")).toBe("控制科学与工程直博。");
    expect(r.fields.get("身高/cm")).toBe("178");
    expect(r.fields.has("体重/kg")).toBe(false);
    expect(r.fields.has("高考分数")).toBe(false);
    expect(r.fields.has("说明")).toBe(false);
    expect(r.projects).toEqual([{ title: "仓储机器人调度系统开发项目", description: "校企合作横向项目。", role: "技术负责人", summary: "组织完成上位机系统。" }]);
    expect(parseAward("不是一条奖")).toEqual([]);
    // the date to the month, and who gave it after a 「｜」
    expect(parseAward("3. 2019.12 全国大学生数学建模竞赛二等奖（国家级）｜示例学会")).toEqual([{ title: "全国大学生数学建模竞赛二等奖", year: "2019", period: "2019.12-2019.12", issuer: "示例学会", level: "国家级" }]);
    expect(parseAward("4. 2020年6月 校级优秀学生")).toEqual([{ title: "校级优秀学生", year: "2020", period: "2020.06-2020.06" }]);
    expect(refAnswer(r, "个人特长")?.key).toBe("个人特长");
    expect(refAnswer(r, "身高/cm")?.value).toBe("178");
  });
});

describe("what the first real Moka form got wrong", () => {
  it("fills from the document first; a number box gets a number or nothing; 海外院校毕业 is yes/no; 毕业证 time is the degree's end; codes are never offered", async () => {
    const d = db(), ref = parseReference(DOC);
    const [height, score, salary, abroad, cert, special, code] = await mapFields(d, undefined, [
      field("身高/cm", "number"), field("英语考试成绩", "number"), field("期望月薪", "number", { section: "求职意向" }),
      field("海外院校毕业", "dropdown"), field("取得毕业证时间", "dropdown"), field("个人特长", "text", { section: "自我描述" }), field("发送动态码"),
    ].map((f, i) => ({ ...f, index: i })), ref);
    expect(height).toMatchObject({ status: "可填", proposed: "178", how: "文档" });
    expect(score.status).toBe("画像里没有");
    expect(score.source).toContain("只收数字");
    expect(salary.status).not.toBe("可填");
    expect(abroad).toMatchObject({ status: "可填", proposed: "否" });
    expect(cert).toMatchObject({ status: "可填", proposed: "2027-06" });
    expect(special.proposed).toContain("控制算法设计与仿真");
    expect(code.status).toBe("不代填");
  });

  it("someone else's phone is not the person's; a training's 专业 is not the degree's; a calendar of days gets the full birthday when the profile has it", async () => {
    const d = db();
    upsertFact(d, { kind: "basic", data: { field: "电话", value: "13800000000" } }, "本人确认");
    upsertFact(d, { kind: "basic", data: { field: "出生年月", value: "2001.03" } }, "材料自述");
    upsertFact(d, { kind: "basic", data: { field: "出生日期", value: "2001-03-09" } }, "本人确认");
    const [own, referee, course, born, month] = await mapFields(d, undefined, [
      field("手机号码"), field("证明人联系方式", "text", { section: "工作经历" }), field("专业与课程", "text", { section: "培训经历" }),
      field("出生日期", "dropdown"), field("出生年月"),
    ].map((f, i) => ({ ...f, index: i })));
    expect(own).toMatchObject({ status: "可填", proposed: "13800000000" });
    expect(referee.proposed).toBe("");
    expect(referee.status).toBe("由你填写");
    expect(course.proposed).toBe("");
    expect(course.status).toBe("由你填写");
    expect(born).toMatchObject({ status: "可填", proposed: "2001-03-09" });
    expect(month).toMatchObject({ status: "可填", proposed: "2001.03" });
  });

  it("a card that names a company answers that company's form only, and comes before a general card there", async () => {
    const d = db();
    upsertFact(d, { kind: "basic", data: { field: "职业规划", value: "在示例汽车做底盘控制", company: "示例汽车" } }, "本人确认");
    const ask = (company?: string) => mapFields(d, undefined, [{ ...field("职业规划", "textarea", { section: "求职意向" }), index: 0 }], undefined, company).then((m) => m[0]);
    expect(await ask("示例汽车")).toMatchObject({ status: "可填", proposed: "在示例汽车做底盘控制" });
    expect(await ask("北山机器人")).toMatchObject({ status: "由你填写", proposed: "", source: expect.stringContaining("示例汽车") });
    expect(await ask()).toMatchObject({ status: "由你填写", proposed: "" });
    upsertFact(d, { kind: "basic", data: { field: "职业规划", value: "做运动控制算法" } }, "本人确认");
    expect((await ask("示例汽车")).proposed).toBe("在示例汽车做底盘控制");
    expect((await ask("北山机器人")).proposed).toBe("做运动控制算法");
  });

  it("matches English levels across their names", () => {
    expect(optionAliases("CET-6")).toEqual(expect.arrayContaining(["大学英语六级", "英语六级", "六级"]));
    expect(pickOption(["大学英语四级", "大学英语六级", "专业英语八级"], "CET-6")).toBe("大学英语六级");
    expect(pickOption(["四级", "六级"], "英语六级")).toBe("六级");
  });

  it("a native dropdown takes the equal option, else the single one that contains the value; several or none are left to the person, with why", async () => {
    expect(pickOption(["中共党员", "中共预备党员", "共青团员"], "党员")).toBe(""); // was 中共党员, the first that merely contains it
    expect(pickOption(["中共党员", "中共预备党员"], "中共党员")).toBe("中共党员");
    expect(pickOption(["请选择", "硕士研究生", "博士研究生"], "博士")).toBe("博士研究生");
    expect(pickOption(["国家级", "省部级", "校级"], "省级")).toBe("省部级");
    expect(pickOption(["学士", "硕士", "博士"], "本科")).toBe("学士");
    expect(["省级", "省部级", "校级"].map((v) => pickOption(["班组级", "院校级", "县市级", "省区级", "国家级", "国际级"], v))).toEqual(["省区级", "省区级", "院校级"]);
    expect(pickOption(["专科", "本科", "硕士"], "本科")).toBe("本科");
    const d = db();
    upsertFact(d, { kind: "basic", data: { field: "政治面貌", value: "党员" } }, "本人确认");
    upsertFact(d, { kind: "basic", data: { field: "民族", value: "满族" } }, "本人确认");
    const m = await mapFields(d, undefined, [
      { ...field("政治面貌", "select"), index: 0, options: ["请选择", "中共党员", "中共预备党员", "共青团员", "群众"] },
      { ...field("民族", "select"), index: 1, local: 1, options: ["请选择", "汉族", "回族"] },
      { ...field("英语水平", "select"), index: 2, local: 2, options: ["请选择", "大学英语四级", "大学英语六级"] },
    ]);
    expect(m[0]).toMatchObject({ status: "由你填写", proposed: "", source: "有几个选项都像「党员」（中共党员、中共预备党员），请你选" });
    expect(m[1]).toMatchObject({ status: "由你填写", proposed: "", source: "选项里没有和「满族」对得上的，请你选" });
    expect(m[2]).toMatchObject({ status: "可填", proposed: "大学英语六级" });
  });

  it("an answer typed on one company's form is copied to another unless the question is about the company", async () => {
    const d = db();
    upsertFact(d, { kind: "basic", data: { field: "身高", value: "178" } }, "本人确认");
    upsertFact(d, { kind: "basic", data: { field: "为什么选择我司", value: "看好示例甲的方向", company: "示例甲科技有限公司" } }, "本人确认");
    upsertFact(d, { kind: "basic", data: { field: "科研经历概述", value: "在示例大学做了四年运动控制方向的研究，主持过两个横向项目，发表三篇论文，负责算法设计与实验平台搭建。" } }, "本人确认");
    upsertFact(d, { kind: "basic", data: { field: "姓名", value: "李示例" } }, "本人确认");
    const fields = ["身高", "为什么选择我司", "科研经历概述", "姓名"].map((l, i) => ({ ...field(l), index: i, local: i }));
    const at = async (company: string) => (await mapFields(d, undefined, fields, null, company)).map((m) => [m.label, m.status, m.proposed]);
    expect(await at("示例乙电子有限公司")).toEqual([
      ["身高", "可填", "178"],
      ["为什么选择我司", "由你填写", ""],
      ["科研经历概述", "可填", "在示例大学做了四年运动控制方向的研究，主持过两个横向项目，发表三篇论文，负责算法设计与实验平台搭建。"], // long, but not about a company: the same on every form
      ["姓名", "可填", "李示例"],
    ]);
    expect((await mapFields(d, undefined, fields, null, "示例乙电子有限公司"))[1].source).toContain("上次在「示例甲科技有限公司」答过这一题");
    expect((await at("示例甲科技有限公司"))[1]).toEqual(["为什么选择我司", "可填", "看好示例甲的方向"]);
  });

  it("项目描述 is the project, 职责 is what the person did; one award spelled two ways goes once; the document's list wins", () => {
    const d = db();
    const entry = (labels: string[], section: string) => labels.map((label, i) => ({ ...field(label, "textarea"), section, entry: 0, index: i, local: i }));
    const slot = entry(["项目名称", "项目描述", "项目中职责"], "项目经验");
    const record = { title: "仓储机器人调度系统开发项目", role: "技术负责人", summary: "组织完成上位机系统。", description: "校企合作横向项目。" };
    expect(valueIn("project", record, slot[1], 0, slot)).toBe("校企合作横向项目。");
    expect(valueIn("project", record, slot[2], 0, slot)).toBe("技术负责人：组织完成上位机系统。");
    const alone = entry(["项目名称", "项目描述"], "项目经验");
    expect(valueIn("project", record, alone[1], 0, alone)).toBe("校企合作横向项目。组织完成上位机系统。");
    // a real Moka form: a one-line 「职责」 beside the 「项目中职责」 paragraph is the role
    const both = entry(["项目名称", "职责", "项目描述", "项目中职责"], "项目经验").map((f, i) => (i === 1 ? { ...f, type: "text" } : f));
    expect(valueIn("project", record, both[1], 0, both)).toBe("技术负责人");
    expect(valueIn("project", record, both[3], 0, both)).toBe("组织完成上位机系统。");
    const awards = entry(["奖项名称"], "获奖经历");
    expect(planBlocks(d, awards).map((p) => p.name)).toEqual(["全国大学生数学建模竞赛 · 全国二等奖"]);
    expect(planBlocks(d, awards, parseReference(DOC)).map((p) => p.name)).toHaveLength(4);
  });
});

describe("系统填写文档: a project's duties over several lines", () => {
  const PROJECTS = [
    "项目经历",
    "项目名称：示例重点项目", "项目描述：某基金重点项目，面向示例装备的协同控制。", "担任角色：项目骨干",
    "项目职责：本人主要负责以下内容：",
    "· 研究攻关：承担研究内容二，完成仿真软件", "· 申报论证：撰写研究内容及技术路线，负责编制答辩材料",
    "项目名称：示例横向项目", "项目描述：与某单位合作的示例艇项目", "项目职责：负责硬件选型与验证平台搭建，实现室外定位。",
    "自我评价", "这是标准版的一段自我评价。", "另外的版本（长版）：", "不该读到的长版，比标准版长。",
  ];
  it("the points under 项目职责 are its lines, up to the next key; a point is never a key, whatever words it holds", () => {
    const r = parseReference(PROJECTS);
    expect(r.projects).toEqual([
      { title: "示例重点项目", description: "某基金重点项目，面向示例装备的协同控制。", role: "项目骨干", summary: "本人主要负责以下内容：\n· 研究攻关：承担研究内容二，完成仿真软件\n· 申报论证：撰写研究内容及技术路线，负责编制答辩材料" },
      { title: "示例横向项目", description: "与某单位合作的示例艇项目", summary: "负责硬件选型与验证平台搭建，实现室外定位。" },
    ]);
    expect(r.fields.get("自我评价")).toBe("这是标准版的一段自我评价。"); // the first version only
  });
  it("an entry with only 项目描述 gets the description and the duties run together, line breaks kept", () => {
    const [a, b] = parseReference(PROJECTS).projects as unknown as Record<string, string>[];
    const box = { index: 0, local: 0, frame: "", section: "项目经历", label: "项目描述", type: "textarea", required: false, options: [], value: "", placeholder: "", name: "", entry: 0 } as any;
    expect(valueIn("project", a, box, 0, [box])).toBe("某基金重点项目，面向示例装备的协同控制。本人主要负责以下内容：\n· 研究攻关：承担研究内容二，完成仿真软件\n· 申报论证：撰写研究内容及技术路线，负责编制答辩材料");
    expect(valueIn("project", b, box, 0, [box])).toBe("与某单位合作的示例艇项目。负责硬件选型与验证平台搭建，实现室外定位。"); // a full stop where the description had none
  });
});
