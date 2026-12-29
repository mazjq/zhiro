import { describe, it, expect, vi } from "vitest";
import { articleText, loadImages, noticeToListings, type NoticeExtraction } from "./extract.js";

describe("extract", () => {
  it("pulls mp.weixin article text and title", () => {
    const html = `<html><head><title>某公司2027届秋招启动 - 微信</title></head><body><h1 id="activity-name" class="rich_media_title">
      某公司2027届秋季校园招聘
    </h1><div id="js_content"><p>一、招聘对象</p><p>2027届硕士、博士</p><section><div><div></div></div>二、岗位<br>控制算法工程师</section>
    <img data-src="https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;from=appmsg"><img data-src="https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;from=appmsg"></div><div id="js_pc_qr_code">二维码</div><script>x()</script></body></html>`;
    const a = articleText(html, "https://mp.weixin.qq.com/s/abc");
    expect(a.title).toBe("某公司2027届秋季校园招聘");
    expect(a.text).toContain("一、招聘对象");
    expect(a.text).toContain("控制算法工程师");
    expect(a.text).not.toContain("x()");
    expect(a.text).not.toContain("二维码");
    expect(a.images).toEqual(["https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&from=appmsg"]);
  });
  it("takes WeChat's pictures from any of its hosts, from a layout's background and from a picture post", () => {
    const page = (body: string) => `<div id="js_content">${body}</div><script>x</script></body>`, at = "https://mp.weixin.qq.com/s/abc";
    expect(articleText(page('<img data-src="https://mmecoa.qpic.cn/sz_mmecoa_jpg/a/640?wx_fmt=jpeg"><section style="background-image: url(&quot;https://mmbiz.qpic.cn/mmbiz_png/b/640&quot;)"></section><img src="https://example.com/track?id=1">'), at).images)
      .toEqual(["https://mmecoa.qpic.cn/sz_mmecoa_jpg/a/640?wx_fmt=jpeg", "https://mmbiz.qpic.cn/mmbiz_png/b/640"]);
    expect(articleText("<body><script>window.picture_page_info_list = [{ cdn_url: 'https://mmecoa.qpic.cn/c/0?wx_fmt=jpeg&amp;x=1' }, { cdn_url: 'https://mmecoa.qpic.cn/c/0?wx_fmt=jpeg&amp;x=1' }]</script></body>", at).images)
      .toEqual(["https://mmecoa.qpic.cn/c/0?wx_fmt=jpeg&x=1"]);
  });
  it("asks again for a picture whose connection was dropped, and says how many it never had", async () => {
    let asked = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/gone")) throw new Error("ECONNRESET");
      if (++asked < 3) throw new Error("ECONNRESET");
      return new Response(Buffer.alloc(4000, 7), { headers: { "content-type": "image/webp" } });
    });
    try {
      const stats = { failed: 0 }, pics = await loadImages(["https://1.1.1.1/a", "https://1.1.1.1/gone"], { log() {} } as any, undefined, undefined, stats);
      expect([pics.length, asked, stats.failed]).toEqual([1, 3, 1]);
    } finally { vi.unstubAllGlobals(); }
  });
  it("maps an extraction to listings with grade by publisher type", () => {
    const ex: NoticeExtraction = { isRecruitment: true, company: "示例研究院", publisherType: "高校就业网", cohort: "2027届", batch: "秋招", kind: "博士专项", deadlineText: "2026年10月20日", applyUrl: "https://hr.example.com/apply", cities: ["南京"], degreeReq: "博士", majorReq: "控制", positions: [{ title: "控制算法", cities: [], degreeReq: "", majorReq: "", jd: "做控制" }, { title: "仿真", cities: ["上海"], degreeReq: "硕士", majorReq: "", jd: "" }], notes: "有笔试" };
    const ls = noticeToListings(ex, "https://job.example.edu.cn/n/1", "capture");
    expect(ls).toHaveLength(2);
    expect(ls[0]).toMatchObject({ company: "示例研究院", grade: "校方转载", isOriginal: false, url: "https://hr.example.com/apply", locations: ["南京"], degreeReq: "博士", cohort: "2027届", batch: "秋招", kind: "博士专项", deadlineText: "2026年10月20日", publisher: "capture:job.example.edu.cn" });
    expect(ls[1]).toMatchObject({ title: "仿真", locations: ["上海"], degreeReq: "硕士" });
    const officialOnly = noticeToListings({ ...ex, publisherType: "企业官方", positions: [] }, "https://x.com/n", "capture");
    expect(officialOnly).toHaveLength(1);
    expect(officialOnly[0]).toMatchObject({ grade: "官方", isOriginal: true, title: "示例研究院 秋招" });
    expect(ls[0].noticeUrl).toBe("https://job.example.edu.cn/n/1"); // the notice keeps its own link beside the one to apply
    // the poster's code only follows the account: the notice itself is what can be opened
    expect(noticeToListings({ ...ex, applyUrl: "http://weixin.qq.com/r/mp/abc" }, "https://x.com/n", "capture")[0]).toMatchObject({ url: "https://x.com/n", noticeUrl: "https://x.com/n" });
  });
});
