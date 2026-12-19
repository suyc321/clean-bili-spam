// 关键词屏蔽：规则解析、匹配，以及在真实页面结构上隐藏正确的槽位。
import { afterEach, describe, expect, it } from "vitest";
import {
  KEYWORD_HIDDEN_ATTR,
  KEYWORD_STYLE_ID,
  findKeywordHit,
  isKeywordHidden,
  parseKeywordRules,
  syncKeywordBlock,
} from "../src/content/keyword-block";

afterEach(() => {
  document.body.innerHTML = "";
  document.getElementById(KEYWORD_STYLE_ID)?.remove();
});

const HOME = new URL("https://www.bilibili.com/");
const SEARCH = new URL("https://search.bilibili.com/all?keyword=x");
const VIDEO = new URL("https://www.bilibili.com/video/BV1xx411c7mD/");
const SPACE = new URL("https://space.bilibili.com/1/upload/video");

/** 首页一张推荐卡：.feed-card > .bili-feed-card > .bili-video-card（2026-12-19 实测结构）。 */
function homeCard(title: string, author: string): string {
  return `<div class="feed-card"><div class="bili-feed-card"><div class="bili-video-card is-rcmd">
    <h3 class="bili-video-card__info--tit" title="${title}">${title}</h3>
    <a class="bili-video-card__info--owner" href="//space.bilibili.com/1">
      <span class="bili-video-card__info--author">${author}</span>
      <span class="bili-video-card__info--date">· 12月13日</span>
    </a>
  </div></div></div>`;
}

describe("规则解析与匹配", () => {
  it("忽略空行和注释，普通文字不分大小写、全角半角", () => {
    const rules = parseKeywordRules("  震惊 \n\n# 注释\nABC");
    expect(rules.map((rule) => rule.source)).toEqual(["震惊", "ABC"]);
    expect(findKeywordHit(rules, ["太震惊了"])?.source).toBe("震惊");
    expect(findKeywordHit(rules, ["ａｂｃ 教程"])?.source).toBe("ABC");
    expect(findKeywordHit(rules, ["正常标题"])).toBeUndefined();
  });

  it("支持 /正则/，写错的正则被忽略", () => {
    const rules = parseKeywordRules("/^【.*合集】/\n/([/");
    expect(rules).toHaveLength(1);
    expect(findKeywordHit(rules, ["【搞笑合集】第一期"])).toBeDefined();
    expect(findKeywordHit(rules, ["第一期【搞笑合集】"])).toBeUndefined();
  });

  it("带 g 标志的正则多次匹配结果不变", () => {
    const rules = parseKeywordRules("/营销/g");
    expect(findKeywordHit(rules, ["营销号"])).toBeDefined();
    expect(findKeywordHit(rules, ["营销号"])).toBeDefined();
  });
});

describe("页面上的隐藏", () => {
  it("首页隐藏 .feed-card 网格项，按标题或 UP 主昵称命中", () => {
    document.body.innerHTML = `<div class="container">${homeCard("震惊！", "甲")}${homeCard("正常", "营销号工作室")}${homeCard("正常", "乙")}</div>`;
    const count = syncKeywordBlock(document, parseKeywordRules("震惊\n营销号"), HOME);
    const slots = [...document.querySelectorAll(".feed-card")];
    expect(count).toBe(2);
    expect(slots.map((slot) => slot.hasAttribute(KEYWORD_HIDDEN_ATTR))).toEqual([true, true, false]);
    expect(document.getElementById(KEYWORD_STYLE_ID)).not.toBeNull();
    expect(isKeywordHidden(slots[0]!.querySelector(".bili-video-card")!)).toBe(true);
  });

  it("日期不参与匹配：昵称只读 author 节点", () => {
    document.body.innerHTML = homeCard("正常", "甲");
    syncKeywordBlock(document, parseKeywordRules("12月"), HOME);
    expect(document.querySelector(`[${KEYWORD_HIDDEN_ATTR}]`)).toBeNull();
  });

  it("搜索页隐藏 .video-list 下的列容器", () => {
    document.body.innerHTML = `<div class="video-list row"><div class="col_3"><div class="bili-video-card">
      <h3 class="bili-video-card__info--tit" title="震惊标题">震惊标题</h3></div></div></div>`;
    syncKeywordBlock(document, parseKeywordRules("震惊"), SEARCH);
    expect(document.querySelector(".col_3")!.hasAttribute(KEYWORD_HIDDEN_ATTR)).toBe(true);
  });

  it("播放页隐藏右侧推荐卡本身", () => {
    document.body.innerHTML = `<div class="rec-list"><div class="video-page-card-small">
      <div class="info"><p class="title" title="震惊标题">震惊标题</p><div class="upname"><span class="name">某UP</span></div></div>
    </div></div>`;
    syncKeywordBlock(document, parseKeywordRules("某UP"), VIDEO);
    expect(document.querySelector(".video-page-card-small")!.hasAttribute(KEYWORD_HIDDEN_ATTR)).toBe(true);
  });

  it("UP 主主页不处理", () => {
    document.body.innerHTML = homeCard("震惊", "甲");
    syncKeywordBlock(document, parseKeywordRules("震惊"), SPACE);
    expect(document.querySelector(`[${KEYWORD_HIDDEN_ATTR}]`)).toBeNull();
  });

  it("槽位复用成不命中的视频后恢复；清空规则恢复全部并移除样式", () => {
    document.body.innerHTML = `${homeCard("震惊", "甲")}${homeCard("震惊2", "乙")}`;
    syncKeywordBlock(document, parseKeywordRules("震惊"), HOME);
    const title = document.querySelector<HTMLElement>(".bili-video-card__info--tit")!;
    title.setAttribute("title", "正常");
    syncKeywordBlock(document, parseKeywordRules("震惊"), HOME);
    const slots = [...document.querySelectorAll(".feed-card")];
    expect(slots.map((slot) => slot.hasAttribute(KEYWORD_HIDDEN_ATTR))).toEqual([false, true]);

    syncKeywordBlock(document, [], HOME);
    expect(document.querySelector(`[${KEYWORD_HIDDEN_ATTR}]`)).toBeNull();
    expect(document.getElementById(KEYWORD_STYLE_ID)).toBeNull();
  });
});
