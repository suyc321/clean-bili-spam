import { afterEach, describe, expect, it } from "vitest";
import {
  feedSlotOf,
  isForcedFeedCard,
  syncAdCovers,
} from "../src/content/feed-ad-cover";
import { PALETTE_AD_STYLE_ID } from "../src/content/palette-ad-cover";

function feedCard(className: string, html: string): HTMLElement {
  const element = document.createElement("div");
  element.className = className;
  element.innerHTML = html;
  document.body.append(element);
  return element;
}

describe("推荐流强插卡片", () => {
  afterEach(() => {
    document.getElementById(PALETTE_AD_STYLE_ID)?.remove();
    document.body.replaceChildren();
  });

  it("商业广告推荐位没有投稿链接", () => {
    const element = feedCard(
      "bili-feed-card",
      '<div class="bili-video-card"><a href="//cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a></div>',
    );
    expect(isForcedFeedCard(element)).toBe(true);
  });

  it("直播推荐位没有投稿链接", () => {
    const element = feedCard(
      "bili-feed-card",
      '<div class="bili-live-card"><a href="//live.bilibili.com/123">直播</a></div>',
    );
    expect(isForcedFeedCard(element)).toBe(true);
  });

  it("独立直播卡也会被遮挡", () => {
    const live = feedCard(
      "bili-live-card",
      '<a href="https://live.bilibili.com/1000001">直播</a>',
    );
    syncAdCovers(document, "cover", "dark");
    expect(
      live.querySelector('.kcf-card-cover[data-kind="ad"]'),
    ).not.toBeNull();
  });

  it("番剧强插是 floor-single-card，指向番剧播放页", () => {
    const element = feedCard(
      "floor-single-card",
      '<a href="https://www.bilibili.com/bangumi/play/ep819278"><span class="floor-title">番剧</span></a>',
    );
    expect(isForcedFeedCard(element)).toBe(true);
  });

  it("课堂强插指向课堂播放页", () => {
    const element = feedCard(
      "floor-single-card",
      '<a href="https://m.bilibili.com/cheese/play/ss68"><span class="floor-title">课堂</span></a>',
    );
    expect(isForcedFeedCard(element)).toBe(true);
  });

  it("带 /video/ 的投稿不是强插", () => {
    const element = feedCard(
      "bili-feed-card",
      '<a href="https://www.bilibili.com/video/BV1xx411c7mD">视频</a><span>番剧</span>',
    );
    expect(isForcedFeedCard(element)).toBe(false);
  });

  it("赛事强插即使链接指向真实 /video/ 页面，也靠 badge 角标识别为强插", () => {
    // 真实复现案例：B 站把"赛事"楼层强插位的跳转做成了指向真实视频页的
    // 形式，光靠"没有 /video/ 链接"这条规则会漏判，需要 .badge > .floor-title
    // 这个楼层专属角标兜底识别。
    const element = feedCard(
      "floor-single-card",
      '<a href="https://www.bilibili.com/video/BV1Kzs36kErx/">' +
        '<div class="badge"><svg class="icon icon-title"></svg>' +
        '<span class="floor-title">赛事</span></div></a>',
    );
    expect(isForcedFeedCard(element)).toBe(true);
  });

  it("floor-title 角标必须在 .floor-single-card 范围内才生效", () => {
    // 防止误伤：普通投稿卡片即使碰巧出现同名 class，也不应被当成强插。
    const element = feedCard(
      "bili-feed-card",
      '<a href="https://www.bilibili.com/video/BV1xx411c7mD">' +
        '<div class="badge"><span class="floor-title">赛事</span></div></a>',
    );
    expect(isForcedFeedCard(element)).toBe(false);
  });

  it("楼层槽位被复用成普通投稿后，badge 角标消失，不再误判为强插", () => {
    const element = feedCard(
      "floor-single-card",
      '<a href="https://www.bilibili.com/video/BV1Kzs36kErx/">' +
        '<div class="badge"><span class="floor-title">赛事</span></div></a>',
    );
    expect(isForcedFeedCard(element)).toBe(true);
    // B 站把这个槽位复用成正常投稿：badge 随 Vue 重渲染一起消失。
    element.innerHTML =
      '<a href="https://www.bilibili.com/video/BV1yyy111c1aA">视频</a>';
    expect(isForcedFeedCard(element)).toBe(false);
  });

  it("没有链接的空壳不是强插，推荐位以外的链接也不算", () => {
    expect(isForcedFeedCard(feedCard("bili-feed-card", ""))).toBe(false);
    const nav = feedCard(
      "channel-link",
      '<a href="//live.bilibili.com">直播</a>',
    );
    expect(isForcedFeedCard(nav)).toBe(false);
  });

  it("遮挡档盖住强插，关闭档拆掉，投稿卡不动", () => {
    const ad = feedCard(
      "bili-feed-card",
      '<a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a>',
    );
    const live = feedCard(
      "floor-single-card",
      '<a href="https://live.bilibili.com/1000001"><span class="floor-title">直播</span></a>',
    );
    const video = feedCard(
      "bili-feed-card",
      '<a href="https://www.bilibili.com/video/BV1xx411c7mD">视频</a>',
    );

    syncAdCovers(document, "cover", "dark");
    expect(
      ad.querySelector('.kcf-card-cover[data-kind="ad"]')?.shadowRoot
        ?.textContent,
    ).toContain("已遮挡广告/强插");
    expect(live.querySelector('.kcf-card-cover[data-kind="ad"]')).not.toBeNull();
    expect(video.querySelector(".kcf-card-cover")).toBeNull();

    syncAdCovers(document, "cover", "dark");
    expect(ad.querySelectorAll(".kcf-card-cover")).toHaveLength(1);

    syncAdCovers(document, "off", "dark");
    expect(ad.querySelector(".kcf-card-cover")).toBeNull();
    expect(live.querySelector(".kcf-card-cover")).toBeNull();
  });

  it("直接隐藏档把强插设为 display:none，切档后恢复显示", () => {
    const ad = feedCard(
      "bili-feed-card",
      '<a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a>',
    );
    const video = feedCard(
      "bili-feed-card",
      '<a href="https://www.bilibili.com/video/BV1xx411c7mD">视频</a>',
    );

    syncAdCovers(document, "remove", "dark");
    expect(ad.style.display).toBe("none");
    expect(ad.querySelector(".kcf-card-cover")).toBeNull();
    expect(video.style.display).toBe("");

    // 隐藏中仍能识别链接：切回遮挡档时同一张卡盖上遮罩并恢复显示。
    syncAdCovers(document, "cover", "dark");
    expect(ad.style.display).toBe("");
    expect(ad.querySelector('.kcf-card-cover[data-kind="ad"]')).not.toBeNull();

    syncAdCovers(document, "off", "dark");
    expect(ad.style.display).toBe("");
    expect(ad.querySelector(".kcf-card-cover")).toBeNull();
  });

  it("遮罩颜色写进宿主，换色时重建", () => {
    const ad = feedCard(
      "bili-feed-card",
      '<a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a>',
    );
    syncAdCovers(document, "cover", "light");
    const host = ad.querySelector<HTMLElement>(".kcf-card-cover");
    expect(host?.dataset.color).toBe("light");

    syncAdCovers(document, "cover", "gray");
    const rebuilt = ad.querySelector<HTMLElement>(".kcf-card-cover");
    expect(rebuilt?.dataset.color).toBe("gray");
    expect(rebuilt).not.toBe(host);
  });

  it("直接同步推荐位本身也能盖上", () => {
    const ad = feedCard(
      "bili-feed-card",
      '<a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a>',
    );
    syncAdCovers(ad, "cover", "dark");
    expect(ad.querySelector(".kcf-card-cover")).not.toBeNull();
  });

  it("首批推荐隐藏 .feed-card 网格槽位，而不是只隐藏内层卡片", () => {
    const slot = document.createElement("div");
    slot.className = "feed-card";
    slot.innerHTML =
      '<div class="bili-feed-card"><a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a></div>';
    document.body.append(slot);
    const inner = slot.querySelector<HTMLElement>(".bili-feed-card")!;
    expect(feedSlotOf(inner)).toBe(slot);

    syncAdCovers(document, "remove", "dark");

    // 槽位才是网格项；隐藏它后续卡片才会回流，内层不需要重复隐藏。
    expect(slot.style.display).toBe("none");
    expect(inner.style.display).toBe("");
  });

  it("槽位被复用时能恢复显示，不会把正常投稿永久藏掉", () => {
    const slot = document.createElement("div");
    slot.className = "feed-card";
    slot.innerHTML =
      '<div class="bili-feed-card"><a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a></div>';
    document.body.append(slot);

    syncAdCovers(document, "remove", "dark");
    expect(slot.style.display).toBe("none");

    // B 站复用同一个槽位渲染正常投稿。
    slot.innerHTML =
      '<div class="bili-feed-card"><a href="https://www.bilibili.com/video/BV1xx411c7mD">视频</a></div>';
    syncAdCovers(document, "remove", "dark");
    expect(slot.style.display).toBe("");
  });

  it("遮挡档把遮罩挂在整个 .feed-card 槽位上", () => {
    const slot = document.createElement("div");
    slot.className = "feed-card";
    slot.innerHTML =
      '<div class="bili-feed-card"><a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a></div>';
    document.body.append(slot);
    const inner = slot.querySelector<HTMLElement>(".bili-feed-card")!;

    syncAdCovers(document, "cover", "dark");

    expect(slot.querySelector('.kcf-card-cover[data-kind="ad"]')).not.toBeNull();
    expect(inner.querySelector(".kcf-card-cover")).toBeNull();
  });

  it("滚动加载后直接挂在容器下的 .bili-feed-card 就按自身处理", () => {
    const ad = feedCard(
      "bili-feed-card",
      '<a href="https://cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">广告</a>',
    );
    expect(feedSlotOf(ad)).toBe(ad);
  });
});

describe("广告角标与计费链接", () => {
  afterEach(() => {
    document.getElementById(PALETTE_AD_STYLE_ID)?.remove();
    document.body.replaceChildren();
  });

  it("搜索页推广卡带投稿链接，靠广告角标隐藏", () => {
    const ad = feedCard(
      "bili-video-card",
      '<a href="https://www.bilibili.com/video/BV1ad">推广视频</a><span class="bili-video-card__stats--ad">广告</span>',
    );
    const normal = feedCard(
      "bili-video-card",
      '<a href="https://www.bilibili.com/video/BV1ok">正常视频</a><span class="bili-video-card__stats--play">10万</span>',
    );

    syncAdCovers(document, "remove", "dark");

    expect(ad.style.display).toBe("none");
    expect(normal.style.display).toBe("");
  });

  it("带投稿链接但含 cm 计费链接的卡片也算广告", () => {
    const ad = feedCard(
      "bili-video-card",
      '<a href="https://www.bilibili.com/video/BV1ad">推广视频</a><a href="//cm.bilibili.com/cm/api/fees/pc/sync/v2?p=ad_card">计费</a>',
    );

    syncAdCovers(document, "remove", "dark");
    expect(ad.style.display).toBe("none");
  });

  it("遮挡档给搜索推广卡盖遮罩，关闭档拆掉", () => {
    const ad = feedCard(
      "bili-video-card",
      '<a href="https://www.bilibili.com/video/BV1ad">推广视频</a><span class="bili-video-card__stats--ad">广告</span>',
    );

    syncAdCovers(document, "cover", "light");
    expect(
      ad.querySelector<HTMLElement>('.kcf-card-cover[data-kind="ad"]')?.dataset
        .color,
    ).toBe("light");

    syncAdCovers(document, "off", "light");
    expect(ad.querySelector(".kcf-card-cover")).toBeNull();
    expect(ad.style.display).toBe("");
  });

  it("卡片被复用、广告角标消失后恢复显示", () => {
    const card = feedCard(
      "bili-video-card",
      '<a href="https://www.bilibili.com/video/BV1ad">推广视频</a><span class="bili-video-card__stats--ad">广告</span>',
    );

    syncAdCovers(document, "remove", "dark");
    expect(card.style.display).toBe("none");

    // B 站复用同一张卡渲染正常投稿。
    card.innerHTML =
      '<a href="https://www.bilibili.com/video/BV1ok">正常视频</a>';
    syncAdCovers(document, "remove", "dark");
    expect(card.style.display).toBe("");
  });

  it("仍被「没有投稿链接」命中的强插不会被角标恢复逻辑误放出来", () => {
    const live = feedCard(
      "bili-feed-card",
      '<a href="//live.bilibili.com/1">直播</a><a href="//cm.bilibili.com/track">计费</a>',
    );

    syncAdCovers(document, "remove", "dark");
    expect(live.style.display).toBe("none");

    // 计费链接被移除，但卡片仍是没有投稿链接的强插。
    live.innerHTML = '<a href="//live.bilibili.com/1">直播</a>';
    syncAdCovers(document, "remove", "dark");
    expect(live.style.display).toBe("none");
  });
});
