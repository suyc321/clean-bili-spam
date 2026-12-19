/**
 * 适配器注册表：按 URL 匹配选择当前页面应使用的适配器。
 *
 * 新增页面支持时在这里注册新适配器即可，扫描与渲染逻辑无需改动。
 */
import type { AdapterScanResult, PageAdapter } from "./contract";
import { createCardAdapter } from "./bilibili/create-card-scan";
import type { ExtractedCard } from "./contract";

/** 首页适配器只处理首页推荐流，不接管视频页/番剧页/专栏页等其他 www 路径。 */
const HOME_PATHS = new Set(["/", "/index.html"]);

/** 视频播放页的右侧推荐列使用独立的卡片结构。 */
const VIDEO_PATH_PREFIX = "/video/";

/** 全部已注册适配器；顺序即匹配优先级（先注册先匹配）。 */
const adapters: PageAdapter[] = [
  // UP 主主页：直接信任页面地址中的 UID，可读取昵称与签名。
  createCardAdapter({
    id: "bilibili-space-v1",
    version: 1,
    pageKind: "space",
    matches: (url) => url.hostname === "space.bilibili.com",
    allowSpacePageFallback: true,
  }),
  // 搜索结果页：卡片缺少作者链接时，可向上在搜索模块内查找。
  createCardAdapter({
    id: "bilibili-search-v1",
    version: 1,
    pageKind: "search",
    matches: (url) => url.hostname === "search.bilibili.com",
    allowSearchModuleFallback: true,
  }),
  // 播放页右侧推荐列：卡片是 .video-page-card-small（不是 .bili-video-card），
  // 作者链接与标题结构也不同，用独立适配器提取，避免和首页推荐互相污染。
  createCardAdapter({
    id: "bilibili-video-v1",
    version: 1,
    pageKind: "video",
    matches: (url) =>
      url.hostname === "www.bilibili.com" &&
      url.pathname.startsWith(VIDEO_PATH_PREFIX),
    cardSelector: ".video-page-card-small",
    titleSelectors: [".info p.title[title]", ".info .title"],
  }),
  // 首页/推荐页：只信任卡片内部的作者链接，防止顶部登录用户污染。
  // 必须限定路径：播放页右侧推荐列也有视频卡片，套用首页适配器会把它们
  // 当成首页观察入库，并在弹出页误报「适配降级」。
  createCardAdapter({
    id: "bilibili-home-v1",
    version: 1,
    pageKind: "home",
    matches: (url) =>
      url.hostname === "www.bilibili.com" && HOME_PATHS.has(url.pathname),
  }),
];

/**
 * 扫描当前页面。
 * @param candidateCards 增量扫描的候选卡片；省略时全量扫描
 * @param onCardExtracted 每张卡片刚提取完成时立即回调（不等整批扫描结束）
 * @returns 匹配适配器的扫描结果；无匹配时返回 unsupported 且不带任何卡片
 */
export function scanCurrentPage(
  document: Document,
  url: URL,
  nowMs = Date.now(),
  candidateCards?: Iterable<Element>,
  onCardExtracted?: (card: ExtractedCard) => void,
): AdapterScanResult {
  const adapter = adapters.find((candidate) =>
    candidate.matches(url, document),
  );
  if (adapter === undefined) {
    return {
      adapterId: "unsupported",
      adapterVersion: 1,
      pageKind: "home",
      health: "unsupported",
      cards: [],
      diagnostics: [
        {
          selectorKey: "page-adapter",
          status: "missing",
        },
      ],
    };
  }
  return adapter.scan(document, url, nowMs, candidateCards, onCardExtracted);
}

/** 返回已注册适配器列表的只读视图（供诊断与测试使用）。 */
export function getRegisteredAdapters(): readonly PageAdapter[] {
  return adapters;
}
