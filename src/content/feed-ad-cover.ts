/**
 * 处理首页 feed 和视频播放页里的商业广告、官方强插与推广位：
 * 遮挡或直接从页面隐藏。
 *
 * 首页 feed：
 * - 普通投稿在 `.bili-feed-card` 里，链接含 `/video/`；
 * - 商业广告也在 `.bili-feed-card` 里，但点击地址是 `cm.bilibili.com`；
 * - 番剧、国创、综艺、课堂、直播这些官方强插是 `.floor-single-card` /
 *   `.bili-live-card`，没有投稿链接。
 *
 * 视频播放页（2026-11 实测）：
 * - `.ad-report`：右侧广告卡、右下方横幅、简介下方 strip 广告。class 前缀
 *   稳定，是视频页最可靠的广告标记；
 * - `.video-resource-list .activity-m-v1`：简介下方的活动横幅。它没有
 *   `.ad-report`，内部也没有链接，必须单独匹配；
 * - `.video-page-special-card-small`：右侧推荐流里的课程/特殊推广卡。
 * 视频页只在 pathname 以 `/video/` 开头时处理，避免影响其他 www 页面。
 *
 * 搜索页的推广卡是带 `/video/BV` 链接的普通 `.bili-video-card`，不能按
 * 「没有投稿链接」识别。这里额外识别广告角标 `--stats--ad` 和
 * `cm.bilibili.com` 计费链接，覆盖搜索结果、相关推荐里的推广位。
 *
 * 「直接隐藏」等价于广告拦截器的元素隐藏规则：节点保留（display: none），
 * 切回其他档位时恢复。首页 feed 是 CSS Grid，视频页广告隐藏后父容器会
 * 自动塌陷，不会留下明显空洞。
 *
 * 首页首批推荐的网格项是外层 `.feed-card`（里面才是 `.bili-feed-card`），
 * 因此隐藏/遮挡统一落在 feedSlotOf 解析出的槽位上，否则外层会继续占一格，
 * 后续卡片无法回流。滚动加载后的批次直接以 `.bili-feed-card` 为网格项，
 * 槽位解析会回退到元素本身。
 */
import type { CoverColor, FeedAdMode } from "../domain/types";
import { ensureCardCover, removeCardCover, setCardHidden } from "./card-cover";
import { syncPaletteAdCover } from "./palette-ad-cover";

/** 首页推荐流格子、分区强插格子，以及独立的直播卡。 */
const CARD_SELECTOR = ".bili-feed-card, .floor-single-card, .bili-live-card";

/**
 * 广告角标与计费链接。
 *
 * 搜索页的推广卡本身是 `.bili-video-card`，还带着 `/video/BV` 链接，
 * 只按「没有投稿链接」识别会漏掉。广告角标的类名 `--stats--ad` 和
 * `cm.bilibili.com` 计费链接是更直接的广告标记。
 */
const AD_MARKER_SELECTOR =
  '.bili-video-card__stats--ad, a[href*="cm.bilibili.com"]';

/** 视频播放页的广告容器。 */
const VIDEO_AD_SELECTOR =
  // 播放器下方、评论区上方的资源位 `.video-resource-list`：
  // 活动横幅是 `.activity-m-v1`；2026-12-26 抓到同一位置的推广卡
  // `a.promo-banner`（站外跳转，「立即查看」按钮）。
  ".ad-report, .video-resource-list .activity-m-v1, .video-resource-list a.promo-banner, .video-page-special-card-small";

/** 监听新增节点时使用的合并选择器（首页 + 视频页 + 广告标记）。 */
export const AD_COVER_SELECTOR = `${CARD_SELECTOR}, ${VIDEO_AD_SELECTOR}, ${AD_MARKER_SELECTOR}`;

/** 当前路径是否为视频播放页。 */
export function isVideoPagePath(pathname: string): boolean {
  return pathname.startsWith("/video/");
}

/**
 * 这张首页推荐位是不是强插，而不是普通投稿。
 *
 * 已经有链接，且没有任何一个指向 `/video/`，才处理。
 * 带投稿链接的格子保持原样；没有链接的空壳也不动。
 * display: none 不影响链接查询，隐藏中的卡片仍能正确识别。
 */
export function isForcedFeedCard(card: HTMLElement): boolean {
  if (!card.matches(CARD_SELECTOR)) {
    return false;
  }
  // 楼层强插位（番剧/国创/综艺/赛事等）专属的分类角标：`.badge > .floor-title`。
  // 只在 `.floor-single-card` 范围内生效，避免误伤其他地方同名的元素。
  // 这个角标存在与否跟卡片有没有视频链接无关——B 站偶尔会把强插位的跳转
  // 直接做成指向真实 `/video/BV...` 视频页的形式，这时候下面"没有视频
  // 链接才算强插"那条规则会失效，需要这个角标作为独立信号兜底识别。
  if (hasFloorTitleBadge(card)) {
    return true;
  }
  const hrefs = [...card.querySelectorAll("a[href]")].map(
    (anchor) => anchor.getAttribute("href") ?? "",
  );
  if (hrefs.length === 0) {
    return false;
  }
  return hrefs.every((href) => !href.includes("/video/"));
}

/**
 * 卡片是否带有楼层强插位的分类角标（`.badge > .floor-title`，文字如
 * "番剧"/"国创"/"综艺"/"赛事"等）。只在 `.floor-single-card` 范围内
 * 生效：槽位一旦被 B 站复用成普通投稿，这个角标会随 Vue 重渲染一起
 * 消失，不会继续误判。
 */
function hasFloorTitleBadge(card: HTMLElement): boolean {
  if (!card.matches(".floor-single-card")) {
    return false;
  }
  return card.querySelector(".badge > .floor-title") !== null;
}

/** 一次广告处理动作，用于数据面板计数。 */
export type AdActionKind = "ad-hidden" | "insertion-hidden" | "ad-covered";
export type AdActionCallback = (kind: AdActionKind) => void;

/** 按档位处理单个广告元素：遮挡、隐藏或恢复。 */
function applyAdMode(
  element: HTMLElement,
  mode: FeedAdMode,
  color: CoverColor,
  kind: "ad" | "insertion" = "ad",
  onAction?: AdActionCallback,
): void {
  if (mode === "cover") {
    const alreadyCovered =
      element.querySelector('.kcf-card-cover[data-kind="ad"]') !== null;
    const wasHidden = element.dataset.kcfHidden === "true";
    setCardHidden(element, false);
    ensureCardCover(element, {
      kind: "ad",
      color,
      label: "已遮挡广告/强插",
    });
    if (!alreadyCovered && !wasHidden) {
      onAction?.("ad-covered");
    }
  } else if (mode === "remove") {
    const wasHidden = element.dataset.kcfHidden === "true";
    const wasCovered =
      element.querySelector('.kcf-card-cover[data-kind="ad"]') !== null;
    removeCardCover(element, "ad");
    setCardHidden(element, true);
    // 只在「可见 → 隐藏」时计数；重复扫描、换档不会重复累加。
    if (!wasHidden && !wasCovered) {
      onAction?.(kind === "insertion" ? "insertion-hidden" : "ad-hidden");
    }
  } else {
    removeCardCover(element, "ad");
    setCardHidden(element, false);
  }
}

/**
 * 广告卡所在的网格槽位。
 *
 * B 站首页首批推荐的结构是 `.feed-card > .bili-feed-card`：
 * `.feed-card` 才是 CSS Grid 的直接子项，只隐藏内层会让外层继续占着一格，
 * 后续卡片不会回流，留下真正的空位。滚动加载后的批次直接是 `.bili-feed-card`，
 * `closest` 返回 null，仍然按元素本身处理。
 */
export function feedSlotOf(element: HTMLElement): HTMLElement {
  return element.closest<HTMLElement>(".feed-card") ?? element;
}

/** 收集 root 自身及后代中匹配选择器的元素。 */
function collectMatches(
  root: ParentNode,
  selector: string,
): HTMLElement[] {
  const elements: HTMLElement[] = [];
  if (root instanceof HTMLElement && root.matches(selector)) {
    elements.push(root);
  }
  elements.push(...root.querySelectorAll<HTMLElement>(selector));
  return elements;
}

/** 首页 feed：只处理「有链接且没有投稿链接」的推荐位。 */
function syncFeedCards(
  root: ParentNode,
  mode: FeedAdMode,
  color: CoverColor,
  onAction?: AdActionCallback,
): void {
  for (const card of collectMatches(root, CARD_SELECTOR)) {
    // 隐藏/遮挡网格槽位而不是卡片内层：首批推荐的 .feed-card 是网格项，
    // 只隐藏内层会留下一个占位但不显示内容的空槽。
    const slot = feedSlotOf(card);
    if (!isForcedFeedCard(card)) {
      // 槽位可能被 B 站复用：之前隐藏过，现在装的是正常投稿，要恢复显示。
      removeCardCover(slot, "ad");
      setCardHidden(slot, false);
      continue;
    }
    // 直播/番剧等官方强插单独计数；普通推广位算广告。
    const isInsertion =
      card.matches(".floor-single-card, .bili-live-card") ||
      card.querySelector(".floor-single-card, .bili-live-card") !== null;
    applyAdMode(slot, mode, color, isInsertion ? "insertion" : "ad", onAction);
  }
}

/** 广告标记所在的卡片；标记本身在卡片内部时向上找。 */
function adCardOf(element: HTMLElement): HTMLElement | undefined {
  return (
    element.closest<HTMLElement>(
      ".bili-video-card, .bili-feed-card, .feed-card, .floor-single-card, .bili-live-card",
    ) ?? undefined
  );
}

/**
 * 按广告标记处理卡片，覆盖搜索页这类「带投稿链接的推广位」。
 *
 * 标记用 dataset 记住：B 站复用卡片、角标消失后恢复显示；
 * 只恢复自己标记过的卡片，不碰正常投稿。
 */
function syncAdMarkerCards(
  root: ParentNode,
  mode: FeedAdMode,
  color: CoverColor,
  onAction?: AdActionCallback,
): void {
  const marked = new Set<HTMLElement>();
  for (const marker of collectMatches(root, AD_MARKER_SELECTOR)) {
    const card = adCardOf(marker);
    if (card !== undefined) {
      marked.add(card);
    }
  }
  for (const card of marked) {
    card.dataset.kcfAdMarker = "true";
    applyAdMode(feedSlotOf(card), mode, color, "ad", onAction);
  }
  for (const card of document.querySelectorAll<HTMLElement>(
    '[data-kcf-ad-marker="true"]',
  )) {
    if (marked.has(card)) {
      continue;
    }
    // 还带着广告标记就继续藏；标记消失才说明 B 站把卡片复用成了正常内容。
    if (
      card.matches(AD_MARKER_SELECTOR) ||
      card.querySelector(AD_MARKER_SELECTOR) !== null
    ) {
      continue;
    }
    // 同时仍被「没有投稿链接」规则命中的强插，交给 syncFeedCards 管理，
    // 这里恢复会把它重新露出来。
    if (card.matches(CARD_SELECTOR) && isForcedFeedCard(card)) {
      continue;
    }
    delete card.dataset.kcfAdMarker;
    const slot = feedSlotOf(card);
    removeCardCover(slot, "ad");
    setCardHidden(slot, false);
  }
}

/**
 * 按档位同步广告处理。
 *
 * 首页 feed 始终处理；视频页广告只在 `/video/` 页面处理。视频页的
 * 选择器本身就是广告标记，不再套用首页「必须有链接」的规则——活动横幅
 * 内部可能没有任何链接。
 *
 * @param pathname 当前页面路径，默认取 location.pathname（测试可显式传入）
 */
export function syncAdCovers(
  root: ParentNode,
  mode: FeedAdMode,
  color: CoverColor,
  pathname: string = location.pathname,
  onAction?: AdActionCallback,
): void {
  syncFeedCards(root, mode, color, onAction);
  // 广告角标/计费链接在所有页面都要处理：搜索页的推广卡带投稿链接，
  // 只靠「没有投稿链接」的规则识别不到。
  syncAdMarkerCards(root, mode, color, onAction);
  // 首页右下角浮动广告由 Vue teleport 动态渲染，节点会被重建，
  // 因此单独用 CSS 控制；非首页路径会在模块内自行移除样式。
  syncPaletteAdCover(
    mode,
    color,
    pathname,
    root instanceof Document ? root : (root.ownerDocument ?? document),
  );
  if (!isVideoPagePath(pathname)) {
    return;
  }
  for (const ad of collectMatches(root, VIDEO_AD_SELECTOR)) {
    applyAdMode(ad, mode, color, "ad", onAction);
  }
}
