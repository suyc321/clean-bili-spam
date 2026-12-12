// 首页横幅隐藏：样式注入/移除、幂等与路径范围。
import { beforeEach, describe, expect, it } from "vitest";
import {
  HOME_BANNER_STYLE_ID,
  shouldHideHomeBanner,
  syncHomeBanner,
} from "../src/content/home-banner";

const HOME_URL = new URL("https://www.bilibili.com/");
const HOME_INDEX_URL = new URL("https://www.bilibili.com/index.html");

function styleElement(): HTMLStyleElement | null {
  return document.getElementById(HOME_BANNER_STYLE_ID) as HTMLStyleElement | null;
}

describe("首页横幅隐藏", () => {
  beforeEach(() => {
    styleElement()?.remove();
    document.body.replaceChildren();
  });

  it("开启时注入隐藏网格项的样式", () => {
    syncHomeBanner(document, true, HOME_URL);

    const style = styleElement();
    expect(style).not.toBeNull();
    // 隐藏的必须是 2×2 网格项本身；只藏内层 .carousel 会留下占位。
    expect(style?.textContent).toContain(".recommended-swipe");
    expect(style?.textContent).toContain("display: none !important");
  });

  it("重复调用不会注入多份样式", () => {
    syncHomeBanner(document, true, HOME_URL);
    syncHomeBanner(document, true, HOME_URL);

    expect(document.querySelectorAll(`#${HOME_BANNER_STYLE_ID}`)).toHaveLength(
      1,
    );
  });

  it("关闭时移除样式，恢复原布局", () => {
    syncHomeBanner(document, true, HOME_URL);
    expect(styleElement()).not.toBeNull();

    syncHomeBanner(document, false, HOME_URL);
    expect(styleElement()).toBeNull();
  });

  it("/index.html 同样视为首页", () => {
    syncHomeBanner(document, true, HOME_INDEX_URL);
    expect(styleElement()).not.toBeNull();
  });

  it("搜索页、空间页、播放页一律不注入", () => {
    for (const url of [
      "https://search.bilibili.com/all?keyword=test",
      "https://space.bilibili.com/123/video",
      "https://www.bilibili.com/video/BV1xx411c7mD",
    ]) {
      syncHomeBanner(document, true, new URL(url));
      expect(styleElement()).toBeNull();
    }
  });

  it("shouldHideHomeBanner 只认首页路径", () => {
    expect(shouldHideHomeBanner(true, HOME_URL)).toBe(true);
    expect(shouldHideHomeBanner(true, HOME_INDEX_URL)).toBe(true);
    expect(shouldHideHomeBanner(false, HOME_URL)).toBe(false);
    expect(
      shouldHideHomeBanner(
        true,
        new URL("https://www.bilibili.com/video/BV1xx411c7mD"),
      ),
    ).toBe(false);
    expect(
      shouldHideHomeBanner(true, new URL("https://space.bilibili.com/123")),
    ).toBe(false);
  });
});
