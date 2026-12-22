/**
 * 首页「检测到您的页面展示可能受到浏览器插件影响……加入插件白名单」提示条的隐藏。
 *
 * 触发机制（2026-12-22 读 B 站首页脚本 laputa-home/assets/index-*.js 确认）：
 * 首页放一个诱饵 `<div class="bili-video-card__wrap __scale-wrap"><a href="//cm.bilibili.com">`，
 * 组件挂载时只要诱饵里的 `cm.bilibili.com` 链接计算样式是 `display: none`，
 * 就在页面顶部渲染 `<div class="adblock-tips">`。AdGuard 这类插件的通用规则会隐藏
 * 所有计费链接，于是提示条出现；本插件自己不隐藏这个诱饵。
 *
 * 这里不去骗过检测（检测只在挂载那一刻跑一次，内容脚本未必赶得上，且要与其他
 * 插件的规则抢优先级），只用一条样式把提示条本身隐藏。跟随「广告和强插」开关：
 * 选「不处理」时恢复 B 站原样。
 */
import type { FeedAdMode } from "../domain/types";

export const ADBLOCK_TIP_STYLE_ID = "kcf-hide-adblock-tip";

/** 提示条的根节点类名。B 站改版时优先改这里。 */
export const ADBLOCK_TIP_SELECTOR = ".adblock-tips";

/**
 * 广告位被其他插件屏蔽后，B 站会在该推荐卡里补一块灰色占位
 * 「该内容被AdGuard/AdBlock类插件屏蔽」（`.extension-tips-v2`）。
 * 隐藏整个网格槽位，后面的卡片自动补位。轮播里同名的备用提示不在
 * `.feed-card` / `.bili-feed-card` 内，不受影响（横幅另有开关）。
 */
const BLOCKED_PLACEHOLDER_SELECTOR =
  ".feed-card:has(.extension-tips-v2), .bili-feed-card:has(.extension-tips-v2)";

const ADBLOCK_TIP_CSS = `${ADBLOCK_TIP_SELECTOR}, ${BLOCKED_PLACEHOLDER_SELECTOR} { display: none !important; }`;

const HOME_PATHS = new Set(["/", "/index.html"]);

/** 是否应当隐藏：开了广告处理，且在 www.bilibili.com 首页。 */
export function shouldHideAdblockTip(mode: FeedAdMode, url: URL): boolean {
  return (
    mode !== "off" &&
    url.hostname === "www.bilibili.com" &&
    HOME_PATHS.has(url.pathname)
  );
}

/** 按开关与地址注入或移除样式。幂等。 */
export function syncAdblockTip(doc: Document, mode: FeedAdMode, url: URL): void {
  const existing = doc.getElementById(ADBLOCK_TIP_STYLE_ID);
  if (!shouldHideAdblockTip(mode, url)) {
    existing?.remove();
    return;
  }
  if (existing !== null || doc.documentElement === null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = ADBLOCK_TIP_STYLE_ID;
  style.textContent = ADBLOCK_TIP_CSS;
  doc.documentElement.append(style);
}
