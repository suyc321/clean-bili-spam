/**
 * 首页右下角浮动广告：稍后再看按钮上方的广告按钮、悬停气泡，
 * 以及吸附在 body 末尾的 360×180 大广告卡。
 *
 * 这一组元素由 Vue 动态渲染和 teleport，节点会随滚动、悬停反复重建，
 * 直接改 DOM 容易被覆盖。这里改成注入一条样式表，由 CSS 持续生效；
 * 设置变化时只更新同一条样式，节点重建后自动重新命中。
 *
 * 档位与「广告和强插」一致：
 * - off：移除样式，恢复原样；
 * - cover：遮住按钮、隐藏气泡和大卡，保留按钮占位；
 * - remove：整组浮动广告移出布局；稍后再看按钮是 `.fixed-card` 的兄弟节点，
 *   不能一并隐藏。
 *
 * 只在首页路径生效，不影响视频页等其他页面。
 */
import type { CoverColor, FeedAdMode } from "../domain/types";
import { coverColorsFor } from "./card-cover";

export const PALETTE_AD_STYLE_ID = "kcf-palette-ad-style";

const HOME_PATHS = new Set(["/", "/index.html"]);

/** 当前路径是否为首页。 */
export function isHomePagePath(pathname: string): boolean {
  return HOME_PATHS.has(pathname);
}

function removeCss(): string {
  return `
.palette-button-wrap > .fixed-card,
.palette-button-adcard {
  display: none !important;
}
`;
}

function coverCss(color: CoverColor): string {
  const { background, labelColor } = coverColorsFor(color);
  return `
.palette-button-adcard,
.palette-button-wrap > .fixed-card .pop-ad,
.palette-button-wrap > .fixed-card .line {
  display: none !important;
}

.palette-button-wrap > .fixed-card .btn-ad {
  position: relative !important;
  background: ${background} !important;
  pointer-events: none !important;
  overflow: hidden !important;
}

.palette-button-wrap > .fixed-card .btn-ad > * {
  visibility: hidden !important;
}

.palette-button-wrap > .fixed-card .btn-ad::after {
  content: "已遮挡";
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: ${labelColor};
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Microsoft YaHei", sans-serif;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}
`;
}

function cssFor(mode: FeedAdMode, color: CoverColor): string | undefined {
  if (mode === "remove") {
    return removeCss();
  }
  if (mode === "cover") {
    return coverCss(color);
  }
  return undefined;
}

/**
 * 同步浮动广告样式。
 *
 * @param pathname 当前页面路径，默认由调用方显式传入
 */
export function syncPaletteAdCover(
  mode: FeedAdMode,
  color: CoverColor,
  pathname: string,
  doc: Document,
): void {
  const existing = doc.getElementById(PALETTE_AD_STYLE_ID);
  const css = isHomePagePath(pathname) ? cssFor(mode, color) : undefined;
  if (css === undefined) {
    existing?.remove();
    return;
  }
  if (existing !== null) {
    if (existing.textContent !== css) {
      existing.textContent = css;
    }
    return;
  }
  const root = doc.documentElement;
  if (root === null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = PALETTE_AD_STYLE_ID;
  style.textContent = css;
  root.append(style);
}
