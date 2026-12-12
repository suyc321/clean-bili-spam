/**
 * 首页大幅轮播横幅的隐藏。
 *
 * B 站首页的横幅是 `.container.is-version8` 这个 CSS Grid 里的第一个网格项，
 * 显式占据 2 列 × 2 行；后面的 `.feed-card` 没有写死位置，由 Grid 自动排布。
 * 因此只要让横幅不生成盒子（`display: none`），后面的视频卡就会自动填满
 * 这块 2×2 区域，其余卡片整体上移——不需要克隆卡片，也不需要额外请求数据。
 *
 * 刻意用「注入一条样式」而不是「删掉横幅节点」：
 * - 保留节点，B 站的 `:nth-of-type` 规则（如 `.feed-card:nth-of-type(n+12)`
 *   的断点隐藏、`>*:nth-of-type(n+8)` 的间距）不会因为兄弟序号前移而变化；
 * - 用户关掉开关时只要移除样式就能立刻恢复，不需要重建 DOM；
 * - 横幅被 B 站重新渲染时样式仍然生效，不会丢。
 *
 * 样式只在首页路径注入；SPA 离开首页时由内容脚本调用本函数移除。
 */

/** 注入样式的节点 id。 */
export const HOME_BANNER_STYLE_ID = "kcf-hide-home-banner";

/**
 * 横幅的网格项。B 站改版时优先改这里。
 * 内层 `.carousel` 不能单独隐藏——隐藏它只会让外面的 2×2 占位继续留着。
 */
export const HOME_BANNER_SELECTOR = ".recommended-swipe";

/**
 * 只影响首页横幅。带上容器类做兜底：`main` 或 aside 容器的类名改掉时，
 * 仍能命中当前已知的两种首页布局。
 */
const HOME_BANNER_CSS = `
  main.bili-feed4-layout ${HOME_BANNER_SELECTOR},
  .recommended-container_floor-aside ${HOME_BANNER_SELECTOR},
  .recommended-container_overseas ${HOME_BANNER_SELECTOR} {
    display: none !important;
  }
`;

/** 首页路径；与 adapters/registry 的 HOME_PATHS 保持一致。 */
const HOME_PATHS = new Set(["/", "/index.html"]);

/**
 * 当前是否应当隐藏首页横幅。
 *
 * 纯函数：只判断开关与地址，不碰 DOM，便于测试。
 * 只在 www.bilibili.com 的首页生效，搜索页/空间页/播放页一律不动。
 */
export function shouldHideHomeBanner(enabled: boolean, url: URL): boolean {
  return (
    enabled &&
    url.hostname === "www.bilibili.com" &&
    HOME_PATHS.has(url.pathname)
  );
}

/**
 * 按开关同步样式节点：需要时注入，不需要时移除。
 *
 * 幂等：重复调用不会产生多个 style；样式已存在时直接返回。
 * 样式挂在 `<html>` 下而不是横幅节点上，横幅异步渲染/重绘都不会丢。
 *
 * @param document 当前页面文档
 * @param enabled 用户设置里的「隐藏首页轮播横幅」
 * @param url 当前页面地址（调用方传入，测试可控）
 */
export function syncHomeBanner(
  document: Document,
  enabled: boolean,
  url: URL,
): void {
  const existing = document.getElementById(HOME_BANNER_STYLE_ID);
  if (!shouldHideHomeBanner(enabled, url)) {
    existing?.remove();
    return;
  }
  if (existing !== null) {
    return;
  }
  const root = document.documentElement;
  if (!root) {
    return;
  }
  const style = document.createElement("style");
  style.id = HOME_BANNER_STYLE_ID;
  style.textContent = HOME_BANNER_CSS;
  root.append(style);
}
