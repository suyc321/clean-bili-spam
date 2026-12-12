import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coverColorsFor } from "../src/content/card-cover";
import { syncAdCovers } from "../src/content/feed-ad-cover";
import {
  PALETTE_AD_STYLE_ID,
  isHomePagePath,
  syncPaletteAdCover,
} from "../src/content/palette-ad-cover";

function buildPaletteDom(): void {
  const wrap = document.createElement("div");
  wrap.className = "palette-button-wrap";
  wrap.innerHTML = `
    <div class="fixed-card">
      <div class="palette-button-adcard pop-ad"></div>
      <div class="btn-ad"></div>
      <div class="line"></div>
    </div>
    <a class="watchlater-pip-button"></a>
  `;
  const adcard = document.createElement("div");
  adcard.className = "adcard";
  adcard.innerHTML = '<div class="palette-button-adcard is-bottom"></div>';
  document.body.append(wrap, adcard);
}

function styleText(): string {
  return document.getElementById(PALETTE_AD_STYLE_ID)?.textContent ?? "";
}

describe("首页右下角浮动广告", () => {
  beforeEach(() => {
    buildPaletteDom();
  });

  afterEach(() => {
    document.getElementById(PALETTE_AD_STYLE_ID)?.remove();
    document.body.replaceChildren();
  });

  it("off 不注入任何样式", () => {
    syncPaletteAdCover("off", "dark", "/", document);
    expect(document.getElementById(PALETTE_AD_STYLE_ID)).toBeNull();
  });

  it("remove 隐藏整组浮动广告但保留稍后再看按钮", () => {
    syncPaletteAdCover("remove", "dark", "/", document);
    const css = styleText();
    expect(css).toContain(".palette-button-wrap > .fixed-card");
    expect(css).toContain(".palette-button-adcard");
    expect(css).toContain("display: none !important");
    expect(css).not.toContain(".watchlater-pip-button");
    expect(document.querySelector(".watchlater-pip-button")).not.toBeNull();
  });

  it("cover 遮住广告按钮并隐藏气泡和大卡，配色跟随遮罩颜色", () => {
    syncPaletteAdCover("cover", "gray", "/", document);
    const css = styleText();
    expect(css).toContain(".palette-button-wrap > .fixed-card .btn-ad");
    expect(css).toContain(".palette-button-wrap > .fixed-card .pop-ad");
    expect(css).toContain(".palette-button-adcard");
    expect(css).toContain('content: "已遮挡"');
    const colors = coverColorsFor("gray");
    expect(css).toContain(colors.background);
    expect(css).toContain(colors.labelColor);
    expect(css).not.toContain(".watchlater-pip-button");
  });

  it("只在首页生效，离开首页时移除样式", () => {
    syncPaletteAdCover("remove", "dark", "/", document);
    expect(styleText()).not.toBe("");
    syncPaletteAdCover("remove", "dark", "/video/BV1xx411c7mD", document);
    expect(document.getElementById(PALETTE_AD_STYLE_ID)).toBeNull();
  });

  it("重复同步只保留一条样式，换档时就地更新", () => {
    syncPaletteAdCover("remove", "dark", "/", document);
    const first = document.getElementById(PALETTE_AD_STYLE_ID);
    syncPaletteAdCover("remove", "dark", "/", document);
    expect(document.querySelectorAll(`#${PALETTE_AD_STYLE_ID}`)).toHaveLength(1);
    expect(document.getElementById(PALETTE_AD_STYLE_ID)).toBe(first);

    syncPaletteAdCover("cover", "light", "/", document);
    expect(document.getElementById(PALETTE_AD_STYLE_ID)).toBe(first);
    expect(styleText()).toContain(".btn-ad::after");
    expect(styleText()).toContain(coverColorsFor("light").background);
    expect(styleText()).not.toContain("> .fixed-card,\n.palette-button-adcard");
  });

  it("syncAdCovers 会同步浮动广告，关闭档再移除", () => {
    syncAdCovers(document, "cover", "light", "/");
    expect(styleText()).toContain(".btn-ad::after");

    syncAdCovers(document, "off", "light", "/");
    expect(document.getElementById(PALETTE_AD_STYLE_ID)).toBeNull();
  });
});

describe("首页路径", () => {
  it("识别首页与 /index.html，不把其他页面当首页", () => {
    expect(isHomePagePath("/")).toBe(true);
    expect(isHomePagePath("/index.html")).toBe(true);
    expect(isHomePagePath("/video/BV1xx411c7mD")).toBe(false);
    expect(isHomePagePath("/search")).toBe(false);
  });
});
