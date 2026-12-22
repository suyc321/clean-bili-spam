// 首页「插件影响」提示条：只在首页、开了广告处理时隐藏。
import { afterEach, describe, expect, it } from "vitest";
import {
  ADBLOCK_TIP_STYLE_ID,
  shouldHideAdblockTip,
  syncAdblockTip,
} from "../src/content/adblock-tip";

const HOME = new URL("https://www.bilibili.com/");

afterEach(() => {
  document.getElementById(ADBLOCK_TIP_STYLE_ID)?.remove();
  document.body.innerHTML = "";
});

describe("插件影响提示条", () => {
  it("只在首页、广告处理未关闭时隐藏", () => {
    expect(shouldHideAdblockTip("remove", HOME)).toBe(true);
    expect(shouldHideAdblockTip("cover", HOME)).toBe(true);
    expect(shouldHideAdblockTip("off", HOME)).toBe(false);
    expect(shouldHideAdblockTip("remove", new URL("https://www.bilibili.com/video/BV1xx411c7mD/"))).toBe(false);
    expect(shouldHideAdblockTip("remove", new URL("https://search.bilibili.com/all?keyword=a"))).toBe(false);
  });

  it("注入的样式隐藏提示条，关闭广告处理后恢复", () => {
    document.body.innerHTML = '<div class="adblock-tips"><p>检测到…</p></div>';
    const tip = document.querySelector<HTMLElement>(".adblock-tips")!;
    syncAdblockTip(document, "remove", HOME);
    syncAdblockTip(document, "remove", HOME);
    expect(document.querySelectorAll(`#${ADBLOCK_TIP_STYLE_ID}`)).toHaveLength(1);
    expect(getComputedStyle(tip).display).toBe("none");
    syncAdblockTip(document, "off", HOME);
    expect(document.getElementById(ADBLOCK_TIP_STYLE_ID)).toBeNull();
    expect(getComputedStyle(tip).display).not.toBe("none");
  });

  it("样式同时覆盖推荐流里的屏蔽占位卡", () => {
    syncAdblockTip(document, "remove", HOME);
    const css = document.getElementById(ADBLOCK_TIP_STYLE_ID)!.textContent ?? "";
    expect(css).toContain(".feed-card:has(.extension-tips-v2)");
    expect(css).toContain(".bili-feed-card:has(.extension-tips-v2)");
  });
});
