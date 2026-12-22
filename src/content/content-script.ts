/**
 * Content Script：页面扫描调度、观察上报与标签渲染的协调者。
 *
 * 职责边界：扫描 DOM、渲染标签，观察与判定经 Service Worker 完成。
 * 拉黑是例外：名单直接读写 chrome.storage.local，关系接口在页面上下文发起
 * （扩展后台发同样的请求会被 B 站 412）。CSRF 仍由 Service Worker 读取。
 */
import { scanCurrentPage } from "../adapters/registry";
import type { ExtractedCard } from "../adapters/contract";
import type {
  AccountAnalysis,
  AccountKey,
  AccountObservationInput,
  ExtensionSettings,
  PageAccountSummary,
  PageSummary,
  VideoObservationInput,
} from "../domain/types";
import {
  DEFAULT_SETTINGS,
  mergeSettingsChange,
  normalizeSettings,
} from "../domain/settings";
import { sendRuntimeRequest } from "../messaging/protocol";
import {
  fetchRelationAttribute,
  isBlockedAttribute,
  modifyRelation,
} from "../api/relation";
import { describeCsrfFailure } from "../application/relation";
import {
  addBlockedAccount,
  getBlockedAccounts,
  isBlocked,
  removeBlockedAccount,
} from "../storage/blocked";
import {
  isAccountBlocked,
  isHighRisk,
  hasBadgeHost,
  invalidateBadgeStamp,
  refreshAiUnavailable,
  refreshBlockedAccounts,
  removeAllBadges,
  renderBadge,
  type BadgeAction,
} from "./badge-renderer";
import { accountsNeedingAutoReview } from "./auto-review";
import { diagErrorText, kcfDiagLog } from "./diag-log";
import {
  cardFieldsOf,
  seasonVideosOf,
  type CardPayload,
} from "./card-enrichment";
import { ensureCardCover, removeCardCover } from "./card-cover";
import { waitForDocumentElement } from "./document-ready";
import { syncHomeBanner } from "./home-banner";
import { syncAdblockTip } from "./adblock-tip";
import {
  KEYWORD_CARD_SELECTOR,
  isKeywordHidden,
  parseKeywordRules,
  syncKeywordBlock,
  type KeywordRule,
} from "./keyword-block";
import {
  AD_COVER_SELECTOR,
  isVideoPagePath,
  syncAdCovers,
  type AdActionKind,
} from "./feed-ad-cover";
import {
  AUTO_FILL_IN_FLIGHT_MS,
  feedTailState,
  runSilentFeedLoad,
  shouldAutoFill,
} from "./feed-autofill";
import { summarizePageCards } from "./page-stats";

/** 最近一次扫描结果，AI 判定写回后用来重算弹出页摘要。 */
let lastScanResult: ReturnType<typeof scanCurrentPage> | undefined;
/** 自动判定队列。滚动会连续冒出账号，一次只跑一个，避免打满接口。 */
const autoReviewQueue: AccountKey[] = [];
const autoReviewQueued = new Set<AccountKey>();
let autoReviewActive = 0;
const analyses = new Map<AccountKey, AccountAnalysis>();
/** 已处理卡片的签名表：签名未变化的卡片不重复提交。 */
let processedCards = new WeakMap<HTMLElement, string>();
/**
 * 增量扫描的待处理卡片集合：MutationObserver 收集的新增卡片元素。
 * 全量扫描（force / 路由变化）时清空。
 */
const pendingCards = new Set<HTMLElement>();
/**
 * 本页面已见卡片的登记表：增量扫描只处理新卡片，
 * 但标签渲染与页面摘要必须始终覆盖整页，因此登记每次扫描到的卡片。
 * 路由变化时清空。
 */
const renderedCards = new Map<HTMLElement, ExtractedCard>();
/**
 * 记录卡片最近一次被观察到「缺宿主」的时间（Date.now()），用于自愈诊断日志
 * 计算缺了多久；宿主恢复后清除。
 */
const missingHostSince = new WeakMap<HTMLElement, number>();

function markHostMissing(cardElement: HTMLElement): number {
  const existing = missingHostSince.get(cardElement);
  if (existing !== undefined) {
    return existing;
  }
  const now = Date.now();
  missingHostSince.set(cardElement, now);
  return now;
}

function clearHostMissing(cardElement: HTMLElement): void {
  missingHostSince.delete(cardElement);
}
/** 设置缓存；Service Worker 不可达时退回默认值。 */
let settings: ExtensionSettings = DEFAULT_SETTINGS;
/** 最近一次 storage.onChanged 设置变更的摘要，供 remove-all-badges 诊断对齐。 */
let lastSettingsChange:
  | {
      atMs: number;
      source: "storage.onChanged";
      previousShowBadges: boolean;
      nextShowBadges: boolean;
      incomingIsObject: boolean;
      incomingShowBadgesType: string;
      incomingShowBadgesValue: unknown;
    }
  | undefined;

/** 诊断输出用设置快照：保留全部开关，但绝不输出 API Key。 */
function settingsForDiag(value: ExtensionSettings): Record<string, unknown> {
  return {
    ...value,
    aiApiKey: value.aiApiKey === "" ? "" : "[redacted]",
  };
}
/** 本地设置是否已读到；根节点晚到时据此决定要不要立刻补扫。 */
let settingsLoaded = false;
/** 本地设置读到之前不盖，避免把用户关掉的遮罩先闪一下。 */
let coverReady = false;
/** 本次用户滚动周期内已经自动补了几批；用户滚动后清零。 */
let consecutiveAutoFills = 0;
/** 首屏已经自动补了几批；达到上限后必须等用户真实滚动。 */
let initialAutoFills = 0;
/** 上一次补位之后是否出现过真实滚动。 */
let userScrolledSinceLastFill = false;
/** 正在等待的补位：触发时间与当时的卡片数，用来判断这批是否到货。 */
let autoFillInFlight: { atMs: number; cardCount: number } | undefined;
/** 连续几次触发都没长出新卡片；达到上限说明本页没有更多内容。 */
let emptyAutoFillStreak = 0;
/** 本页已确认没有更多内容，停止补位，等路由变化后重置。 */
let autoFillExhausted = false;
/** 最近一次自动补位的时间戳；从未补位时为负无穷。 */
let lastAutoFillAtMs = Number.NEGATIVE_INFINITY;
/** 忽略我们自己 1px 往返造成的滚动，避免把它当成用户滚动。 */
let ignoreScrollUntilMs = 0;
/** 用户滚动后的补位尝试定时器。 */
let autoFillTimer: number | undefined;

/** 待上报的本地净化统计；5 秒合并一次，页面隐藏时立即 flush。 */
const pendingMetrics = {
  adsHidden: 0,
  insertionsHidden: 0,
  adsCovered: 0,
  prefetchBatches: 0,
};
let metricsFlushTimer: number | undefined;
let metricsFlushRunning = false;
/** 最近一次扫描的页面摘要，供 Popup 查询。 */
let summary: PageSummary = {
  pageKind: "home",
  scannedCards: 0,
  unresolvedCards: 0,
  adapterHealth: "unsupported",
  adapterId: "unsupported",
  adapterVersion: 0,
  diagnostics: [],
  accounts: [],
  aiEnabled: false,
  updatedAtMs: Date.now(),
};
/** 防抖定时器句柄。 */
let scanTimer: number | undefined;
/** 扫描互斥标记：扫描进行中时新请求置 scanAgain 稍后补扫。 */
let scanRunning = false;
let scanAgain = false;
/** 上次扫描时的页面地址，用于识别 SPA 路由变化。 */
let previousUrl = location.href;
/**
 * 设置刚从存储更新，下一轮扫描必须全量重绘。
 * 扫描进行中收到变更时，补扫会被收成增量；这个标记保证遮罩和徽章仍会刷新。
 */
let pendingSettingsRefresh = false;
/** 与 local-state 的设置键一致。内容脚本只听变更，不写存储。 */
const SETTINGS_STORAGE_KEY = "kcf:settings:v1";

/** 自愈巡检间隔：比防抖/补位节奏慢一点即可，不需要很及时。
 * 必须声明在 void initialize() 之前——initialize() 会同步跑到
 * attachPageObserver() 里用到这个常量，TDZ/声明顺序错了会直接炸整个初始化。 */
const UI_HEAL_INTERVAL_MS = 1_500;

void initialize();

/** 初始化：先按本地开关盖广告，再扫描、入库和判定。 */
async function initialize(): Promise<void> {
  observePageChanges();
  registerContentMessages();
  observeSettingsChanges();
  window.addEventListener("scroll", handlePageScroll, { passive: true });
  // 页面隐藏/关闭前把还没上报的统计发出去，减少数字丢失。
  window.addEventListener("pagehide", () => {
    void flushMetrics();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void flushMetrics();
    }
  });
  try {
    // 设置只从本地读：dashboard.get 会顺带读判定日志、观察库统计和三份名单，
    // 内容脚本只用得到设置与拉黑 key，没必要每次页面加载都付这份开销。
    const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const raw = stored[SETTINGS_STORAGE_KEY];
    settings = normalizeSettings(
      typeof raw === "object" && raw !== null
        ? (raw as Partial<ExtensionSettings>)
        : {},
    );
  } catch (error) {
    console.warn("[B站内容净化助手] 无法读取设置，使用默认值。", error);
  }
  settingsLoaded = true;
  coverReady = true;
  syncAds(document);
  // 首页横幅与扫描无关，设置一读到就同步，尽量缩短首屏可见时间。
  syncHomeBanner(document, settings.hideHomeBanner, new URL(location.href));
  // 同步本地拉黑记录，让面板按钮显示「取消拉黑」状态。
  try {
    refreshBlockedAccounts(
      (await getBlockedAccounts()).map((entry) => entry.accountKey),
    );
  } catch (error) {
    console.warn("[B站内容净化助手] 无法读取拉黑记录。", error);
  }

  syncAds(document);
  // 首屏徽章要等 B 站自己的 Vue hydration 跑完再挂，否则会被 hydration
  // mismatch 清理掉——这是用真实扩展在真实浏览器里实测确认的真问题：
  // hydration 发生在页面加载后约 0.3～0.8 秒内，会把当时已经挂好的宿主当成
  // SSR 产物里不存在的多余节点，逐个 removeChild 删掉。插件自己的同步补画
  // 几毫秒内就能补回来，但既然知道这个窗口存在，不如干脆避开它：等 `load`
  // 事件（通常晚于 hydration 完成）再做首屏扫描。广告遮罩不受影响，上面
  // `syncAds(document)` 已经先做过了，不需要等。
  await waitForHydrationSettled();
  await scanAndRender(true);
}

/**
 * 等到页面 `load` 事件，或者等到 1.5 秒超时兜底——避免 `load` 异常晚到时
 * 首屏徽章一直不出现。
 *
 * 必须在这里同步置位 `hydrationSettled`：它是唯一一处真正的信号源，
 * `optimisticallyPaintNewCards` 靠这个标记判断能不能在 SSR 卡片上动手。
 */
function waitForHydrationSettled(): Promise<void> {
  // 播放页的 `load` 不代表 B 站渲染完：实测 load 在 0.5~1 秒，页头 Vue 应用
  // 要到 2.3~3.8 秒才挂载完成（#biliMainHeader 获得 data-v-app）。这段时间里
  // 往右侧推荐卡插徽章，会让页头挂载失败、整条导航栏变成空白。
  if (isVideoPagePath(location.pathname)) {
    return waitForVideoHeaderMounted();
  }
  if (document.readyState === "complete") {
    hydrationSettled = true;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      hydrationSettled = true;
      resolve();
    };
    window.addEventListener("load", finish, { once: true });
    window.setTimeout(finish, 1_500);
  });
}

/** 播放页页头挂载完成的等待上限；超时后照常挂徽章。 */
const VIDEO_HEADER_MOUNT_TIMEOUT_MS = 10_000;

/** 等播放页页头的 Vue 应用挂载完成（容器带上 data-v-app）。 */
function waitForVideoHeaderMounted(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const isMounted = (): boolean =>
      document.getElementById("biliMainHeader")?.hasAttribute("data-v-app") ===
      true;
    const observer = new MutationObserver(() => {
      if (isMounted()) {
        finish();
      }
    });
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      observer.disconnect();
      hydrationSettled = true;
      resolve();
    };
    observer.observe(document, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-v-app"],
    });
    if (isMounted()) {
      finish();
      return;
    }
    window.setTimeout(finish, VIDEO_HEADER_MOUNT_TIMEOUT_MS);
  });
}

/**
 * 页面是否已经过了 B 站自己的 Vue hydration 窗口。
 *
 * 这是比 `settingsLoaded` 更早要卡住的一道口子：MutationObserver 的
 * `optimisticallyPaintNewCards` 在 SSR 内容流式插入阶段就会同步触发
 * （实测早至 ~200ms，远早于 `initialize()` 里那次首屏扫描），如果不单独
 * 挡住这条路径，首屏徽章还是会抢在 hydration 完成前挂上去、被当成多余
 * 节点清掉。
 */
let hydrationSettled = false;

const WATCHED_CARD_SELECTOR =
  ".bili-video-card, .bili-live-card, .bili-feed-card, .floor-single-card, .video-page-card-small";

/** 新格子或链接一出现就盖，不等待扫描防抖。 */
function refreshAdCoverFrom(node: Node): void {
  if (!coverReady || !(node instanceof Element)) {
    return;
  }
  const seen = new Set<HTMLElement>();
  const refresh = (card: Element | null): void => {
    if (!(card instanceof HTMLElement) || seen.has(card)) {
      return;
    }
    if (!card.matches(AD_COVER_SELECTOR)) {
      return;
    }
    seen.add(card);
    syncAds(card);
  };
  refresh(node);
  refresh(node.closest(AD_COVER_SELECTOR));
  for (const card of node.querySelectorAll(AD_COVER_SELECTOR)) {
    refresh(card);
  }
}

/** 监听页面变化：新格子先盖广告，扫描仍走防抖。 */
function observePageChanges(): void {
  const root = document.documentElement;
  if (root !== null) {
    attachPageObserver(root);
    return;
  }
  // document_start 时 <html> 可能还没创建。早先这里直接 return，导致观察器、
  // 路由监听和兜底轮询全部没有挂上，启动时那次空扫描之后再也不会扫描。
  // 等根节点出现后补挂，并补一次扫描，把这段时间已经解析出来的内容收进来。
  waitForDocumentElement(
    () => document.documentElement,
    (ready) => {
      attachPageObserver(ready);
      // 必须全量扫描：根节点出现前已经解析出来的卡片不在 pendingCards 里，
      // 增量扫描会因为没有候选而直接跳过，徽章就永远挂不上。
      // 设置还没读到时交给 initialize：它会按用户设置再做首次全量扫描，
      // 避免用默认值先闪一遍不该显示的徽章。
      if (settingsLoaded) {
        void scanAndRender(true);
      }
    },
    (task, delayMs) => {
      window.setTimeout(task, delayMs);
    },
    {
      onGiveUp: () => {
        console.warn("[B站内容净化助手] 页面根节点迟迟未出现，已停止等待。");
      },
    },
  );
}

/** 在页面根节点上挂 MutationObserver、路由监听与兜底轮询。 */
function attachPageObserver(root: HTMLElement): void {
  const observer = new MutationObserver((mutations) => {
    // 只关心视频卡片节点的新增，并把新增卡片收集为增量扫描候选，
    // 避免长列表页面上每次都全量遍历。广告遮罩不走这条防抖。
    let relevant = false;
    // 本轮回调里新出现的顶层节点，批量交给一次 scanCurrentPage 乐观上色；
    // 不按单个节点 === 比较，天然兼容「外壳本身匹配选择器」和「内部嵌套卡片」两种结构。
    const newCardCandidates: Element[] = [];
    for (const mutation of mutations) {
      if (mutation.type === "attributes") {
        refreshAdCoverFrom(mutation.target);
        refreshKeywordFrom(mutation.target);
        continue;
      }
      // 标题、昵称文字被改写时 target 在卡片内部，向上找到卡片重新判断。
      refreshKeywordFrom(mutation.target, true);
      // B 站是 Vue 驱动的响应式列表：补位加载新一批时，Vue 有时会整体重绘
      // 已经在屏幕上的旧卡片（不只是追加新卡片），把插件手动挂的徽章宿主当成
      // 「不认识的多余节点」一并清掉。这种改动不会新增/移除卡片本身，
      // 上面「只看 addedNodes 里的卡片节点」的判断捕捉不到。这里补一条：
      // 只要某次子节点变化发生在一个已经记录在案、应该有徽章的卡片内部，
      // 并且徽章宿主真的不见了，就把这张卡片重新排进待扫描集合。
      const mutatedCard =
        mutation.target instanceof Element
          ? mutation.target.closest<HTMLElement>(WATCHED_CARD_SELECTOR)
          : null;
      if (
        mutatedCard !== null &&
        // 节点可能在同一个任务里连同宿主一起被整个删除；游离节点补画没有意义，
        // 还会把它带进下一轮扫描，直到 pruneDetachedCards 才清掉。
        mutatedCard.isConnected &&
        renderedCards.has(mutatedCard) &&
        settingsLoaded &&
        settings.showBadges &&
        !hasBadgeHost(mutatedCard)
      ) {
        // 先同步补画这一张，不等 350ms 防抖——否则即使稍后一定会恢复，
        // 用户也会先看到一次看得见的闪烁。pendingCards 仍然要排进去，
        // 用真正的重扫纠正这次同步重绘可能带的脏数据（节点被复用成别的视频）。
        const missingCard = renderedCards.get(mutatedCard);
        const missingSince = markHostMissing(mutatedCard);
        kcfDiagLog("observer-repair-trigger", missingCard, {
          reason: "tracked card mutated and badge host is missing",
          missingForMs: Date.now() - missingSince,
          mutationTargetClass:
            mutation.target instanceof Element
              ? typeof mutation.target.className === "string"
                ? mutation.target.className
                : undefined
              : undefined,
          removedCount: mutation.removedNodes.length,
          addedCount: mutation.addedNodes.length,
        });
        try {
          repairCardImmediately(mutatedCard);
          if (hasBadgeHost(mutatedCard)) {
            clearHostMissing(mutatedCard);
          }
        } catch (error) {
          // 这里抛错不能让下面的 pendingCards/relevant 也跟着不执行。
          console.error("[B站内容净化助手] 同步补画失败", error);
          kcfDiagLog("render-catch", missingCard, {
            stage: "mutation-observer-sync-repair",
            error: diagErrorText(error),
          });
          invalidateBadgeStamp(mutatedCard);
        }
        pendingCards.add(mutatedCard);
        relevant = true;
      }
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) {
          continue;
        }
        if (node.matches(WATCHED_CARD_SELECTOR)) {
          pendingCards.add(node as HTMLElement);
          relevant = true;
        } else {
          const cards = node.querySelectorAll<HTMLElement>(WATCHED_CARD_SELECTOR);
          if (cards.length > 0) {
            for (const card of cards) {
              pendingCards.add(card);
            }
            relevant = true;
          }
        }
        newCardCandidates.push(node);
        refreshAdCoverFrom(node);
        refreshKeywordFrom(node);
      }
    }
    if (newCardCandidates.length > 0) {
      optimisticallyPaintNewCards(newCardCandidates);
    }
    if (relevant || location.href !== previousUrl) {
      scheduleScan();
    }
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href"],
  });
  window.addEventListener("popstate", scheduleScan);
  window.addEventListener("hashchange", scheduleScan);
  // 兜底轮询：个别路由变化不触发 popstate/hashchange。
  window.setInterval(() => {
    if (location.href !== previousUrl) {
      scheduleScan();
    }
  }, 1_000);
  window.setInterval(healDamagedUi, UI_HEAL_INTERVAL_MS);
}

/**
 * 周期性自愈：补回被 B 站自己的渲染悄悄清掉的徽章和遮罩。
 *
 * 上面 MutationObserver 的那条补丁只覆盖「我们能观察到子节点变化」的情况；
 * 如果 B 站用了别的方式替换节点（比如整个父节点被替换引用），观察器可能完全
 * 看不到这次变化。这里做兜底：定期检查已知卡片是否还挂着徽章宿主，
 * 丢了就把它排进待扫描集合、触发一次真正的扫描——而不是直接拿 renderedCards
 * 里可能已经过期的分析结果重绘：如果这张卡的 DOM 节点被 B 站复用成了另一条
 * 视频，直接重绘会画出错的徽章，必须走 scanCurrentPage 重新从 DOM 里取一次。
 */
function healDamagedUi(): void {
  if (!settingsLoaded) {
    return;
  }
  let damaged = false;
  if (settings.showBadges) {
    for (const [element, card] of renderedCards) {
      if (!element.isConnected) {
        clearHostMissing(element);
        continue;
      }
      if (!hasBadgeHost(element)) {
        const missingSince = markHostMissing(element);
        const missingForMs = Date.now() - missingSince;
        kcfDiagLog("heal-missing-host", card, {
          missingForMs,
          missingSinceEpoch: missingSince,
          cardConnected: true,
        });
        pendingCards.add(element);
        damaged = true;
      } else {
        clearHostMissing(element);
      }
    }
  }
  if (damaged) {
    scheduleScan();
    return;
  }
  // 广告遮罩挂在槽位节点上，不在 renderedCards 里，没法用同一个判断复用；
  // syncAds 本身的开销和一次正常扫描相当，按这个频率兜底可以接受。
  syncAds(document);
}

/**
 * 设置页保存后，已打开的 B 站页面立刻按新开关盖上或拆掉广告遮罩。
 * 只读 `chrome.storage.onChanged`，不在这里写存储。
 */
function observeSettingsChanges(): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || changes[SETTINGS_STORAGE_KEY] === undefined) {
      return;
    }
    const next = changes[SETTINGS_STORAGE_KEY].newValue;
    const previousAutoFillBatches = settings.autoFillBatches;
    const previousSettings = settings;
    const incomingIsObject =
      typeof next === "object" && next !== null && !Array.isArray(next);
    const incomingShowBadges = incomingIsObject
      ? (next as Record<string, unknown>).showBadges
      : undefined;
    // 以当前设置为基线合并，而不是把缺失字段交给出厂默认值（showBadges
    // 默认 false）。这样不完整的中间态写入不会误触发整页 removeAllBadges。
    settings = mergeSettingsChange(settings, next);
    lastSettingsChange = {
      atMs: Date.now(),
      source: "storage.onChanged",
      previousShowBadges: previousSettings.showBadges,
      nextShowBadges: settings.showBadges,
      incomingIsObject,
      incomingShowBadgesType: typeof incomingShowBadges,
      incomingShowBadgesValue: incomingShowBadges,
    };
    kcfDiagLog("settings-changed", undefined, {
      previousShowBadges: previousSettings.showBadges,
      nextShowBadges: settings.showBadges,
      incomingIsObject,
      incomingShowBadgesType: typeof incomingShowBadges,
      incomingShowBadgesValue: incomingShowBadges,
      settings: JSON.stringify(settingsForDiag(settings)),
    });
    coverReady = true;
    syncAds(document);
    syncSkeletonHideStyle();
    // 开关在已打开的页面上立刻生效：隐藏时注入样式，关闭时移除。
    syncHomeBanner(document, settings.hideHomeBanner, new URL(location.href));
    // 关掉自动补位或改了预取批数时清空补位状态：按新设置重新计算缓冲。
    if (
      !settings.autoFillFeed ||
      settings.autoFillBatches !== previousAutoFillBatches
    ) {
      resetAutoFillState();
    }
    pendingSettingsRefresh = true;
    void scanAndRender(true);
  });
}

/** 清空自动补位的所有状态；换页、关闭设置时调用。 */
function resetAutoFillState(): void {
  consecutiveAutoFills = 0;
  initialAutoFills = 0;
  userScrolledSinceLastFill = false;
  autoFillInFlight = undefined;
  emptyAutoFillStreak = 0;
  autoFillExhausted = false;
}

/** 按当前设置同步广告处理与关键词屏蔽，并把广告处理动作计入本地统计。 */
function syncAds(root: ParentNode): void {
  syncAdCovers(
    root,
    settings.feedAdMode,
    settings.coverColor,
    location.pathname,
    reportAdAction,
  );
  syncKeywordBlock(root, currentKeywordRules(), new URL(location.href));
  syncAdblockTip(document, settings.feedAdMode, new URL(location.href));
}

/** 关键词规则按设置原文缓存：设置不变时不重复解析。 */
let keywordRulesSource: string | undefined;
let keywordRules: KeywordRule[] = [];

function currentKeywordRules(): KeywordRule[] {
  if (keywordRulesSource !== settings.blockKeywords) {
    keywordRulesSource = settings.blockKeywords;
    keywordRules = parseKeywordRules(settings.blockKeywords);
  }
  return keywordRules;
}

/**
 * 新节点出现或卡片内容被 B 站改写（槽位复用成别的视频）时，重新判断这张卡。
 * 与广告遮罩一样不走扫描防抖，避免命中的卡片先露出来再消失。
 */
function refreshKeywordFrom(node: Node, onlyInsideCard = false): void {
  if (!coverReady || settings.blockKeywords === "") {
    return;
  }
  const element = node instanceof Element ? node : node.parentElement;
  if (element === null) {
    return;
  }
  const card = element.closest<HTMLElement>(KEYWORD_CARD_SELECTOR);
  // 变动发生在卡片外（如整个列表容器）时，新增的卡片由 addedNodes 处理，
  // 这里不必把整个容器重扫一遍。
  if (card === null && onlyInsideCard) {
    return;
  }
  syncKeywordBlock(card ?? element, currentKeywordRules(), new URL(location.href));
}

/** 广告处理回调：只有真正发生状态变化时才会被调用。 */
function reportAdAction(kind: AdActionKind): void {
  if (kind === "ad-hidden") {
    pendingMetrics.adsHidden += 1;
  } else if (kind === "insertion-hidden") {
    pendingMetrics.insertionsHidden += 1;
  } else {
    pendingMetrics.adsCovered += 1;
  }
  scheduleMetricsFlush();
}

function pendingMetricTotal(): number {
  return (
    pendingMetrics.adsHidden +
    pendingMetrics.insertionsHidden +
    pendingMetrics.adsCovered +
    pendingMetrics.prefetchBatches
  );
}

function scheduleMetricsFlush(): void {
  if (metricsFlushTimer !== undefined) {
    return;
  }
  metricsFlushTimer = window.setTimeout(() => {
    metricsFlushTimer = undefined;
    void flushMetrics();
  }, 5_000);
}

/**
 * 把本地计数合并上报给 Service Worker。
 *
 * 先扣减再发送，失败时加回去；发送期间新产生的计数不会被误清。
 */
async function flushMetrics(): Promise<void> {
  if (metricsFlushRunning || pendingMetricTotal() === 0) {
    return;
  }
  const sent = { ...pendingMetrics };
  metricsFlushRunning = true;
  pendingMetrics.adsHidden -= sent.adsHidden;
  pendingMetrics.insertionsHidden -= sent.insertionsHidden;
  pendingMetrics.adsCovered -= sent.adsCovered;
  pendingMetrics.prefetchBatches -= sent.prefetchBatches;
  try {
    await sendRuntimeRequest("metrics.record", sent);
  } catch {
    pendingMetrics.adsHidden += sent.adsHidden;
    pendingMetrics.insertionsHidden += sent.insertionsHidden;
    pendingMetrics.adsCovered += sent.adsCovered;
    pendingMetrics.prefetchBatches += sent.prefetchBatches;
  } finally {
    metricsFlushRunning = false;
  }
  if (pendingMetricTotal() > 0) {
    scheduleMetricsFlush();
  }
}

/** 隐藏首页纯骨架占位用的样式节点 id。 */
const SKELETON_HIDE_STYLE_ID = "kcf-auto-fill-hide-skeleton";

/**
 * 只藏「还没有投稿链接的纯骨架卡」，用 visibility 而不是 display：
 * 占位高度保留，B 站的锚点和布局都不动，只是不再画出灰白块。
 * 卡片一旦填上投稿链接，:not(:has(...)) 失效，会自动恢复显示。
 */
const SKELETON_HIDE_CSS = `
.container > .bili-video-card:has(.bili-video-card__skeleton):not(:has(a[href*="/video/BV"])),
.container > .bili-feed-card:has(.bili-video-card__skeleton):not(:has(a[href*="/video/BV"])),
.container > .feed-card:has(.bili-video-card__skeleton):not(:has(a[href*="/video/BV"])) {
  visibility: hidden !important;
}
`;

/**
 * 按当前设置和页面同步骨架隐藏样式。
 *
 * 只在首页、「直接隐藏」档、开启自动补位时生效；其他情况移除样式，
 * 不影响 B 站原本的加载占位。
 */
function syncSkeletonHideStyle(): void {
  const shouldHide =
    settings.autoFillFeed &&
    settings.feedAdMode === "remove" &&
    summary.pageKind === "home";
  const existing = document.getElementById(SKELETON_HIDE_STYLE_ID);
  if (!shouldHide) {
    existing?.remove();
    return;
  }
  if (existing !== null) {
    return;
  }
  const style = document.createElement("style");
  style.id = SKELETON_HIDE_STYLE_ID;
  style.textContent = SKELETON_HIDE_CSS;
  document.documentElement.append(style);
}

/**
 * 用户滚动：解锁下一次预取，并在滚动稍停后尝试一次。
 * 我们静默补位时的 +1/-1px 滚动也会触发 scroll，用 ignoreScrollUntilMs
 * 过滤掉，避免它被当成用户滚动。
 */
function handlePageScroll(): void {
  if (Date.now() < ignoreScrollUntilMs) {
    return;
  }
  userScrolledSinceLastFill = true;
  consecutiveAutoFills = 0;
  if (autoFillTimer !== undefined) {
    window.clearTimeout(autoFillTimer);
  }
  autoFillTimer = window.setTimeout(() => {
    autoFillTimer = undefined;
    maybeAutoFillFeed();
  }, 200);
}

/**
 * 首页隐藏广告后，静默预取下一批。
 *
 * 不滚动页面：把加载锚点临时 transform 进视口，做一次 +1/-1px 的真实滚动
 * 就还原，页面净位移为 0。判定看锚点到视口底部的剩余距离：不足「预取批数
 * × 0.85」屏就提前补。首屏最多连补到用户设置的批数，之后要等用户再次滚动，
 * 或缓冲低到半屏以内兜底。
 *
 * 用卡片数判断上一批是否到货：在途期间不再触发，避免同一次请求发两遍；
 * 连续两次超时没到货，就认为本页没有更多内容，停止补位。
 */
function maybeAutoFillFeed(): void {
  if (!settings.autoFillFeed || autoFillExhausted) {
    return;
  }
  // 只要求已经拿到过扫描结果：增量扫描的健康度只反映本轮候选子集，
  // 不能拿来判断整页是否受支持，否则新一批卡片解析稍慢就会停掉预取。
  if (lastScanResult === undefined) {
    return;
  }
  const now = Date.now();
  // 用整页登记表计数，而不是本轮扫描结果：滚动后的扫描可能是增量的，
  // result.cards 只含新增候选，拿来判断「上一批是否到货」会误判。
  const cardCount = renderedCards.size;
  if (autoFillInFlight !== undefined) {
    if (cardCount > autoFillInFlight.cardCount) {
      // 上一批到货，解锁后继续判断是否还要再补一批。
      autoFillInFlight = undefined;
      emptyAutoFillStreak = 0;
    } else if (now - autoFillInFlight.atMs < AUTO_FILL_IN_FLIGHT_MS) {
      return;
    } else {
      autoFillInFlight = undefined;
      emptyAutoFillStreak += 1;
      if (emptyAutoFillStreak >= 3) {
        autoFillExhausted = true;
        return;
      }
    }
  }

  const tail = feedTailState(document, window.innerHeight);
  if (tail === undefined) {
    return;
  }
  if (
    !shouldAutoFill({
      enabled: true,
      mode: settings.feedAdMode,
      isHome: lastScanResult.pageKind === "home",
      remainingPx: tail.remainingPx,
      viewportHeight: window.innerHeight,
      prefetchBatches: settings.autoFillBatches,
      initialFills: initialAutoFills,
      userScrolledSinceLastFill,
      consecutiveAutoFills,
      nowMs: now,
      lastAutoFillAtMs,
    })
  ) {
    return;
  }

  // 先记冷却时间：即使这次找不到锚点，也不要每一轮扫描都重试。
  lastAutoFillAtMs = now;
  ignoreScrollUntilMs = now + 800;
  const triggered = runSilentFeedLoad(
    document,
    window.innerHeight,
    (options) => window.scrollBy(options),
    (callback, delayMs) => window.setTimeout(callback, delayMs),
  );
  if (!triggered) {
    return;
  }
  consecutiveAutoFills += 1;
  initialAutoFills = Math.min(initialAutoFills + 1, settings.autoFillBatches);
  pendingMetrics.prefetchBatches += 1;
  scheduleMetricsFlush();
  // 这一次补位已经消费掉用户的滚动手势；下一次要么再滚，要么等兜底。
  userScrolledSinceLastFill = false;
  autoFillInFlight = { atMs: now, cardCount };
  // 页面若长时间没有新节点，扫描不会自己再来一次；挂个超时兜底，
  // 到点仍未到货就按失败处理，允许重试或确认本页已到底。
  window.setTimeout(() => {
    if (autoFillInFlight !== undefined) {
      maybeAutoFillFeed();
    }
  }, AUTO_FILL_IN_FLIGHT_MS + 50);
}

/** 注册供 Popup 调用的页面级消息（查摘要、强制重扫）。 */
function registerContentMessages(): void {
  chrome.runtime.onMessage.addListener((message: unknown) => {
    if (
      typeof message !== "object" ||
      message === null ||
      !("scope" in message) ||
      message.scope !== "kcf-content"
    ) {
      return undefined;
    }
    if ("type" in message && message.type === "page.summary.get") {
      return Promise.resolve(summary);
    }
    if ("type" in message && message.type === "page.rescan") {
      return scanAndRender(true).then(() => summary);
    }
    if ("type" in message && message.type === "accounts.block") {
      return blockAccountsFromPopup(message).then((result) => {
        if (result.blocked > 0) {
          window.setTimeout(() => location.reload(), 0);
        }
        return result;
      });
    }
    return undefined;
  });
}

/** 防抖调度扫描：350ms 内的连续触发合并为一次。 */
function scheduleScan(): void {
  if (scanTimer !== undefined) {
    window.clearTimeout(scanTimer);
  }
  scanTimer = window.setTimeout(() => {
    scanTimer = undefined;
    void scanAndRender(false);
  }, 350);
}

/**
 * 清理已脱离文档的卡片登记。
 *
 * B 站长列表会移除或复用卡片节点；Map 若只增不减，一次长滚动就会把
 * 所有历史节点连同整棵子树留在内存里。
 */
function pruneDetachedCards(): void {
  for (const element of renderedCards.keys()) {
    if (!element.isConnected) {
      renderedCards.delete(element);
    }
  }
}

/** 把已登记卡片按当前分析重绘。增量扫描后旧卡片的徽章也靠这次对齐。 */
function renderRegisteredCards(): void {
  // 徽章关闭时绝不绘制；清理由扫描末尾的 removeAllBadges 分支负责。
  if (!settings.showBadges) {
    return;
  }
  for (const card of renderedCards.values()) {
    try {
      renderOneRegisteredCard(card);
    } catch (error) {
      // renderBadge 现在是事务式原地更新：抛错时旧宿主/旧徽章/旧面板保持不变，
      // 这里只需记录错误并作废渲染签名，让下一轮扫描/渲染自然重试。
      console.error("[B站内容净化助手] 单张卡片渲染失败，已跳过", card.cardKey, error);
      kcfDiagLog("render-catch", card, {
        stage: "renderRegisteredCards",
        error: diagErrorText(error),
      });
      invalidateBadgeStamp(card.mount.cardElement);
    }
  }
}

/**
 * 把单张已登记卡片按当前分析重绘。
 *
 * 从 renderRegisteredCards 里拆出来，供两处复用：一是正常的整页重绘循环，
 * 二是 MutationObserver 发现某张卡的徽章宿主被 B 站悄悄清掉时，不等 350ms
 * 防抖扫描，直接同步补画这一张——否则即使最终一定会恢复，用户还是会先看到
 * 一次肉眼可见的闪烁。
 */
function renderOneRegisteredCard(card: ExtractedCard): void {
  const analysis =
    card.accountKey === undefined ? undefined : analyses.get(card.accountKey);
  // 先取到局部常量：闭包里 TS 不保留对 card 属性的窄化，
  // 用 const 才能在「深度判定」回调里直接把它当 string 用。
  const profileUid = card.uid;
  // 拉黑不依赖 AI 判定或入库结果：只要账号 UID 已从 DOM 解析出来，
  // 哪怕 analyses 里还没有这张卡的结果，也先提供可点击的拉黑入口。
  const blockTarget: BlockTarget | undefined =
    analysis !== undefined
      ? {
          accountKey: analysis.accountKey,
          uid: analysis.uid,
          ...(analysis.displayName === undefined
            ? {}
            : { displayName: analysis.displayName }),
          ...(analysis.review.kind === "ai"
            ? {
                aiProbability:
                  analysis.review.review.marketingProbability,
              }
            : {}),
        }
      : card.accountKey !== undefined && profileUid !== undefined
        ? {
            accountKey: card.accountKey,
            uid: profileUid,
            ...(card.displayName === undefined
              ? {}
              : { displayName: card.displayName }),
          }
        : undefined;
  renderBadge(
    card,
    analysis,
    settings,
    async (action) => {
      if (analysis === undefined) {
        return;
      }
      await applyDisposition(analysis, action);
      await scanAndRender(true);
    },
    settings.aiEnabled && analysis !== undefined
      ? () => runAiReview(analysis)
      : undefined,
    // 深度判定必须走 Service Worker：内容脚本没有 chrome.tabs。
    profileUid === undefined
      ? undefined
      : async () => {
          await sendRuntimeRequest("account.openProfile", {
            uid: profileUid,
          });
        },
    blockTarget === undefined
      ? undefined
      : (action) => toggleBlock(blockTarget, action),
    blockTarget === undefined
      ? undefined
      : () => verifyBlockState(blockTarget),
  );
  syncDimCover(card.mount.cardElement, analysis);
  syncBlockedCover(card.mount.cardElement, analysis, card.accountKey);
}

/**
 * 同步补画一张卡片，并仍然把它排进待扫描集合、触发一次真正的防抖扫描。
 *
 * 立即重绘解决的是「看得见的闪烁」：用的是 renderedCards 里现有的（可能是上一轮
 * 旧的）分析结果，先让徽章不消失。但如果 B 站是把这个 DOM 节点复用给了另一条
 * 视频（而不只是清空了宿主），这里重绘出来的内容就是错的——所以仍然要走
 * pendingCards + scheduleScan 的正常流程，用 scanCurrentPage 重新从 DOM 里
 * 提取一次，correctly 纠正可能的脏数据。
 */
function repairCardImmediately(cardElement: HTMLElement): void {
  const card = renderedCards.get(cardElement);
  if (card !== undefined) {
    renderOneRegisteredCard(card);
  }
}

/**
 * 乐观立即上色：一批新出现在 DOM 里的顶层节点，不等 350ms 防抖扫描，
 * 立刻批量提取一次并画上徽章。
 *
 * 这条路径专门补「repairCardImmediately 管不到」的情况：如果 B 站的虚拟列表
 * 是整个销毁重建卡片节点（而不是原地清空子节点），同一个账号/视频换了一个
 * 全新的 DOM 元素，旧节点和新节点在 renderedCards 里是两个不同的键，
 * 新节点此前从未挂过徽章宿主，走的是「新增卡片」分支而不是「宿主丢失」分支。
 * 这里只认账号、不认 DOM 节点身份：提取出账号后，无论是否已有判定结果，
 * 都先画一次（没有判定就是中性徽章），而不是等一次完整扫描+入库跑完。
 * pendingCards 仍然照常排队，用真正的扫描结果纠正。
 *
 * 传入的候选是 MutationObserver 本轮看到的全部顶层新增节点（可能是卡片本身，
 * 也可能是包着卡片的外壳，比如首页的 `.feed-card`/`.bili-feed-card`）。
 * 不按「传入节点 === 提取结果」过滤——首页卡片外面套了一层不是适配器
 * cardSelector 的外壳，那样过滤会让外壳命中的分支永远静默失败。
 * 这里直接把 result.cards 里所有卡片都画一遍，并且一次性批量提取，
 * 比逐个候选分别调用 scanCurrentPage 开销更小。
 */
function optimisticallyPaintNewCards(candidates: Iterable<Element>): void {
  if (!settingsLoaded || !settings.showBadges || !hydrationSettled) {
    // hydration 还没过去时，SSR 流式插入的卡片仍在持续出现；candidates 里的
    // 卡片没在这里画，也不会丢——它们已经在调用方被 pendingCards.add 了，
    // hydration 一过、首屏扫描一跑，会被正常的 scanAndRender 补上徽章。
    return;
  }
  // 每提取出一张卡片就立刻渲染，不等这一批候选全部提取完。
  const handled = new WeakSet<HTMLElement>();
  const renderExtracted = (card: ExtractedCard): void => {
    handled.add(card.mount.cardElement);
    // 批量提取期间节点可能已经被移走（比如又被下一次 Vue 重建替换掉）；
    // 游离节点画了也没用，下一轮 pruneDetachedCards 会清掉对应登记。
    if (!card.mount.cardElement.isConnected) {
      return;
    }
    try {
      renderedCards.set(card.mount.cardElement, card);
      renderOneRegisteredCard(card);
    } catch (error) {
      console.error("[B站内容净化助手] 乐观上色失败，已跳过", card.cardKey, error);
      kcfDiagLog("render-catch", card, {
        stage: "optimisticallyPaintNewCards",
        error: diagErrorText(error),
      });
      invalidateBadgeStamp(card.mount.cardElement);
    }
  };
  let result: ReturnType<typeof scanCurrentPage>;
  try {
    result = scanCurrentPage(
      document,
      new URL(location.href),
      Date.now(),
      candidates,
      renderExtracted,
    );
  } catch (error) {
    // 提取阶段本身抛错不能把 MutationObserver 回调后面的 pendingCards/relevant
    // 也带崩——那些状态更新是在调用方、这个函数返回之后才执行的。
    console.error("[B站内容净化助手] 乐观上色的提取阶段失败", error);
    return;
  }
  // 兼容未实现 onCardExtracted 回调的适配器：没在提取过程中处理过的卡片补一次。
  for (const card of result.cards) {
    if (!handled.has(card.mount.cardElement)) {
      renderExtracted(card);
    }
  }
}

/**
 * 同步高风险弱化遮罩：与广告遮挡共用 card-cover，只是 kind 不同。
 * 条件是设置开启、AI 概率 ≥80（isHighRisk，与徽章配色同一常量）、且尚未处置。
 * 遮罩吃掉点击并 inert 卡片内容，但徽章宿主豁免——面板处置入口仍可用。
 */
function syncDimCover(
  cardElement: HTMLElement,
  analysis: AccountAnalysis | undefined,
): void {
  const shouldDim =
    settings.automaticallyDimHighRisk &&
    isHighRisk(analysis) &&
    analysis?.disposition === "none" &&
    analysis !== undefined &&
    !isAccountBlocked(analysis.accountKey);
  if (shouldDim) {
    ensureCardCover(cardElement, {
      kind: "dim",
      color: settings.coverColor,
      label: "已弱化",
      // 左上角是徽章；标签放右上角，避免两层文字叠在一起。
      labelPosition: "top-right",
    });
  } else {
    removeCardCover(cardElement, "dim");
  }
}

/**
 * 同步「已拉黑」遮罩：拉黑成功后当前页不再刷新，用遮罩立即给出结果。
 *
 * 以本地拉黑集为准而不是一次性操作，滚动加载的新卡片、SPA 换页和卡片
 * 复用都会自动对齐；同一账号的多张卡片一起盖住。遮罩颜色与广告遮挡共用
 * 设置项，徽章宿主豁免 inert，面板里仍可取消拉黑。
 */
function syncBlockedCover(
  cardElement: HTMLElement,
  analysis: AccountAnalysis | undefined,
  fallbackAccountKey?: AccountKey,
): void {
  const accountKey = analysis?.accountKey ?? fallbackAccountKey;
  if (accountKey !== undefined && isAccountBlocked(accountKey)) {
    ensureCardCover(cardElement, {
      kind: "blocked",
      color: settings.coverColor,
      label: "已拉黑该账号",
      // 左上角是徽章；标签放右上角，避免两层文字叠在一起。
      labelPosition: "top-right",
    });
  } else {
    removeCardCover(cardElement, "blocked");
  }
}

/** 把还没有 AI 结论的新账号排进自动判定。已在队列或刚失败的不重复提交。 */
function enqueueAutoReviews(accountKeys: readonly AccountKey[]): void {
  const excluded = new Set<AccountKey>([
    ...autoReviewQueued,
    ...aiFailedAccounts,
  ]);
  for (const accountKey of accountsNeedingAutoReview(
    accountKeys,
    analyses,
    excluded,
  )) {
    autoReviewQueued.add(accountKey);
    autoReviewQueue.push(accountKey);
  }
  void pumpAutoReviews();
}

/** 一次只判定一个账号。配置不可用时清空队列，避免滚动时连续报错。 */
async function pumpAutoReviews(): Promise<void> {
  if (autoReviewActive > 0 || autoReviewQueue.length === 0) {
    return;
  }
  const accountKey = autoReviewQueue.shift();
  if (accountKey === undefined) {
    return;
  }
  autoReviewActive += 1;
  try {
    const response = await sendRuntimeRequest("ai.review.run", { accountKey });
    for (const updated of response.analyses) {
      analyses.set(updated.accountKey, updated);
      aiFailedAccounts.delete(updated.accountKey);
    }
    refreshAiUnavailable(aiFailedAccounts);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (
      message.includes("未启用") ||
      message.includes("配置不完整") ||
      message.includes("尚未获得")
    ) {
      autoReviewQueue.length = 0;
      autoReviewQueued.clear();
      console.warn("[B站内容净化助手] 自动判定已停止", error);
      return;
    }
    aiFailedAccounts.add(accountKey);
    refreshAiUnavailable(aiFailedAccounts);
    console.error("[B站内容净化助手] 自动判定失败", error);
  } finally {
    autoReviewQueued.delete(accountKey);
    autoReviewActive -= 1;
  }
  if (lastScanResult !== undefined) {
    summary = buildPageSummary(lastScanResult, renderedCards, analyses);
  }
  renderRegisteredCards();
  publishSummary();
  if (autoReviewQueue.length > 0) {
    void pumpAutoReviews();
  }
}

/** 通知已打开的弹出页刷新名单。弹出页关着时没有接收方，忽略即可。 */
function publishSummary(): void {
  void chrome.runtime.sendMessage({
    scope: "kcf-content",
    type: "page.summary.updated",
    summary,
  }).catch(() => undefined);
}

/**
 * 扫描页面、提交观察并渲染标签。
 *
 * 扫描策略：
 * - force（首次/路由变化/手动重扫）：全量扫描；
 * - 有待处理卡片：增量扫描，只处理新增卡片；
 * - 两者皆无：跳过本轮（面板渲染有状态签名去重，无需重复工作）。
 *
 * @param force true 时忽略卡片签名缓存，全部重新提交与渲染
 */
async function scanAndRender(force: boolean): Promise<void> {
  // B 站还没渲染完时只处理广告，不往卡片里插徽章。MutationObserver 触发的
  // 防抖扫描以前不受 hydration 门控，会抢在页头挂载前改 DOM。
  // 渲染完成后 initialize() 会做一次全量扫描，把这段时间的卡片补上。
  if (!hydrationSettled) {
    syncAds(document);
    return;
  }
  if (scanRunning) {
    scanAgain = true;
    return;
  }
  scanRunning = true;
  try {
    // 长列表会移除/复用卡片：先清掉脱离文档的登记，避免 Map 只增不减。
    pruneDetachedCards();
    // 盖广告不依赖本轮的名片补全、入库和 AI。先盖，再做那些事。
    syncAds(document);
    // SPA 路由变化后清空缓存：旧页面的分析结果对新区不再可靠。
    if (location.href !== previousUrl) {
      previousUrl = location.href;
      processedCards = new WeakMap<HTMLElement, string>();
      analyses.clear();
      pendingCards.clear();
      renderedCards.clear();
      autoReviewQueue.length = 0;
      autoReviewQueued.clear();
      // 换页后旧的滚动态不再适用；新页面从零开始计算补位额度。
      resetAutoFillState();
      // 只在首页隐藏横幅：进入首页时注入，离开时移除。
      syncHomeBanner(document, settings.hideHomeBanner, new URL(location.href));
      force = true;
    }

    if (pendingSettingsRefresh) {
      pendingSettingsRefresh = false;
      force = true;
    }
    // 增量语义：既不强制、也没有新增卡片时，本轮无事可做。
    // 广告遮罩仍要按当前开关对齐：设置变更若撞上正在进行的扫描，
    // 补扫可能走到这里，不能把刚打开的遮挡漏掉。
    if (!force && pendingCards.size === 0) {
      syncAds(document);
      return;
    }
    const candidates =
      force || pendingCards.size === 0 ? undefined : [...pendingCards];
    pendingCards.clear();

    // 每识别出一张卡片的账号信息就立刻单独渲染这一张，不等整批/整页扫描
    // 完成，也不等 observations.ingest / 名片补全 / AI 判定返回。
    const handledDuringScan = new WeakSet<HTMLElement>();
    const renderDuringScan = (card: ExtractedCard): void => {
      handledDuringScan.add(card.mount.cardElement);
      renderedCards.set(card.mount.cardElement, card);
      if (!settings.showBadges || !card.mount.cardElement.isConnected) {
        return;
      }
      try {
        renderOneRegisteredCard(card);
      } catch (error) {
        console.error("[B站内容净化助手] 单张卡片渲染失败，已跳过", card.cardKey, error);
        kcfDiagLog("render-catch", card, {
          stage: "scanAndRender-incremental",
          error: diagErrorText(error),
        });
        invalidateBadgeStamp(card.mount.cardElement);
      }
    };

    const result = scanCurrentPage(
      document,
      new URL(location.href),
      Date.now(),
      candidates,
      renderDuringScan,
    );
    // 只有解析出账号键、UID 与主页地址的卡片才可提交观察。
    // 健康度是整页指标（见 page-stats），不用来冻结单轮候选：增量扫描的
    // 候选子集里只要有一张解析失败，就会被误算成「过半失败」，把同批里
    // 能正常解析的卡片也一起丢掉。认不出身份的卡片本来就在 resolvedCards 之外。
    const resolvedCards = result.cards.filter(
      (card): card is ExtractedCard & {
        accountKey: AccountKey;
        uid: string;
        profileUrl: string;
      } =>
        card.accountKey !== undefined &&
        card.uid !== undefined &&
        card.profileUrl !== undefined,
    );
    // 登记本轮扫描到的卡片，供渲染与整页摘要使用，并兼容未调用提取回调的
    // 适配器（回调已处理的卡片不重复渲染）。
    // 摘要按 renderedCards 去重统计，强制重扫不会重复累加。
    for (const card of result.cards) {
      renderedCards.set(card.mount.cardElement, card);
      if (!handledDuringScan.has(card.mount.cardElement)) {
        renderDuringScan(card);
      }
    }
    // 卡片一旦登记进 renderedCards，先立刻用现有 analyses 缓存渲染一次徽章；
    // 不等待 ingestObservations / enrichFreshCards / AI 返回，也不依赖
    // freshCards 是否为空（force 重扫时同样先让用户看到可点击的徽章）。
    // 没有任何分析结果时 renderBadge 会画中性徽章；只要账号 UID 已解析，
    // 面板里的拉黑入口已经可用。
    renderRegisteredCards();

    const freshCards = resolvedCards.filter((card) => {
      // 关键词已隐藏的卡片不入库，也不花 AI 判定。
      if (isKeywordHidden(card.mount.cardElement)) {
        return false;
      }
      const signature = cardSignature(card);
      const previous = processedCards.get(card.mount.cardElement);
      if (!force && previous === signature) {
        return false;
      }
      return true;
    });

    if (freshCards.length > 0) {
      seasonVideosByAccount.clear();
      // 先提交 DOM 采集到的观察并渲染：公开名片补全是可选网络请求，
      // 不该挡住入库和徽章。补全拿到数据后再用同一批卡片补交一次，
      // 由 IndexedDB 的稀疏合并把简介/粉丝数/合集视频并进去。
      const baseIngested = await ingestObservations(
        groupObservations(freshCards),
      );
      let complete = baseIngested;
      if (baseIngested) {
        // 补全期间先让用户看到基础判定，不必等网络请求结束。
        if (settings.showBadges && settings.enrichAccountInfo) {
          renderRegisteredCards();
        }
        if (await enrichFreshCards(freshCards)) {
          complete = await ingestObservations(
            groupObservations(freshCards, seasonVideosByAccount),
          );
        }
      }
      // 失败时不写签名缓存，下轮扫描会重新提交这批卡片。
      if (complete) {
        for (const card of freshCards) {
          processedCards.set(card.mount.cardElement, cardSignature(card));
        }
      }
    }

    if (!settings.showBadges) {
      kcfDiagLog("remove-all-badges", undefined, {
        reason: "showBadges-false",
        showBadges: settings.showBadges,
        badgeHostCount: document.querySelectorAll(".kcf-badge-host").length,
        lastSettingsChange: JSON.stringify(lastSettingsChange ?? null),
        settings: JSON.stringify(settingsForDiag(settings)),
      });
      removeAllBadges();
      // 标签隐藏时弱化遮罩也一并拆掉：它是判定的可视化，不该单独留下。
      for (const card of renderedCards.keys()) {
        removeCardCover(card, "dim");
      }
    } else {
      // 入库/补全拿到最新分析后二次刷新（签名去重，值未变时不会重建 DOM）。
      renderRegisteredCards();
    }

    syncAds(document);

    lastScanResult = result;
    summary = buildPageSummary(result, renderedCards, analyses);
    // 页面类型可能在 SPA 路由里变化，每次扫描后对齐骨架隐藏样式。
    syncSkeletonHideStyle();
    // 根节点或横幅晚于设置就绪时，这里补一次注入；幂等，开销可忽略。
    syncHomeBanner(document, settings.hideHomeBanner, new URL(location.href));
    // 能解析出身份的卡片就是有效观察，不再受单轮候选健康度牵连。
    if (settings.aiEnabled && freshCards.length > 0) {
      enqueueAutoReviews(freshCards.map((card) => card.accountKey));
    }
    // 新一批卡片/骨架排渲染完后，如果底部还有骨架占位，这里静默补一次加载：
    // 初次进入页面和滚动加载都走这条路径，补满当前屏。
    maybeAutoFillFeed();
    publishSummary();
  } finally {
    scanRunning = false;
    // 扫描期间又收到了新请求：补扫一次，保证最终一致。
    if (scanAgain) {
      scanAgain = false;
      scheduleScan();
    }
  }
}

/**
 * 提交一批观察并合并分析结果。
 *
 * @returns 是否全部批次成功；失败时调用方不写签名缓存，下一轮会重试
 */
async function ingestObservations(
  observations: AccountObservationInput[],
): Promise<boolean> {
  try {
    // 协议单批上限 100，这里按 50 分批提交并逐批合并分析结果。
    for (const batch of chunk(observations, 50)) {
      const response = await sendRuntimeRequest("observations.ingest", {
        observations: batch,
      });
      for (const analysis of response.analyses) {
        analyses.set(analysis.accountKey, analysis);
      }
    }
    return true;
  } catch (error) {
    console.error("[B站内容净化助手] 本页分析失败", error);
    return false;
  }
}

/**
 * 把卡片列表按账号聚合成观察批次。
 *
 * 同账号的多张卡片合并为一条观察：视频按 videoKey 去重（上限 50），
 * 幂等键由视频键集合的哈希构成，便于服务端识别相同批次。
 */
function groupObservations(
  cards: EnrichableCard[],
  seasonVideosByAccount: ReadonlyMap<
    AccountKey,
    VideoObservationInput[]
  > = new Map(),
): AccountObservationInput[] {
  const grouped = new Map<AccountKey, typeof cards>();
  for (const card of cards) {
    const current = grouped.get(card.accountKey) ?? [];
    current.push(card);
    grouped.set(card.accountKey, current);
  }

  return [...grouped.entries()].map(([accountKey, accountCards]) => {
    const first = accountCards[0];
    if (first === undefined) {
      throw new Error("账号分组不能为空。");
    }
    // DOM 卡片 + 名片合集视频合并，按 videoKey 去重。
    // 注意必须用 accountCards（本账号的卡片）而不是 cards（整批所有账号）：
    // 用错会把这一批里其他账号的投稿算到当前账号上，
    // 「同一投稿也出现在其他账号名下」会整批误报。
    const merged = new Map(
      accountCards.map((card) => [card.video.videoKey, card.video] as const),
    );
    for (const seasonVideo of seasonVideosByAccount.get(accountKey) ?? []) {
      if (!merged.has(seasonVideo.videoKey)) {
        merged.set(seasonVideo.videoKey, seasonVideo);
      }
    }
    const videos = [...merged.values()].slice(0, 50);
    return {
      schemaVersion: 1,
      accountKey,
      uid: first.uid,
      profileUrl: first.profileUrl,
      ...(first.displayName === undefined
        ? {}
        : { displayName: first.displayName }),
      ...(first.profileBio === undefined ? {} : { profileBio: first.profileBio }),
      // 名片补充字段：空间页本身已能读到简介，所以只用名片补首页/搜索页
      // 拿不到的部分，避免重复请求。
      ...cardFieldsOf(accountCards[0]?.cardInfo),
      videos,
      missingFields: [...new Set(accountCards.flatMap((card) => card.missingFields))],
      source: first.source,
      observedAtMs: Date.now(),
    };
  });
}

/**
 * 为一批新卡片补全 UP 主公开名片（简介 / 粉丝数 / 投稿数）。
 *
 * 只读公开数据，不上传任何用户数据。退出条件保证「未开启时零行为」：
 *   1) 设置里没开；
 *   2) 账号本来就已有简介（空间页自己带，不必再请求）。
 *
 * 请求必须发给 Service Worker：授权检查要用 `chrome.permissions`，而内容脚本
 * 没有这个 API——早期实现直接调它会抛 TypeError，还会把整轮扫描带崩（徽章
 * 一个都渲染不出来）。SW 侧未授权或失败时返回空结果，这里据此静默跳过：
 * 这是可选增强，不该弹权限提示打断浏览。
 *
 * @returns 是否至少拿到一个账号的名片数据（调用方据此决定要不要补交观察）
 */
async function enrichFreshCards(cards: EnrichableCard[]): Promise<boolean> {
  if (!settings.enrichAccountInfo) {
    return false;
  }
  // 每个账号只请求一次：同屏多卡同一 UP 是常态（尤其是矩阵号）。
  const pending = [
    ...new Set(
      cards
        .filter((card) => card.profileBio === undefined)
        .map((card) => card.uid),
    ),
  ];
  if (pending.length === 0) {
    return false;
  }
  let received: Record<string, CardPayload>;
  try {
    const response = await sendRuntimeRequest("accountCard.get", {
      uids: pending,
    });
    received = response.cards;
  } catch (error) {
    // 消息失败不该中断扫描：补全是可选增强，失败就按没有简介处理。
    console.warn("[B站内容净化助手] 公开信息补全请求失败，已跳过。", error);
    return false;
  }
  let enriched = false;
  for (const uid of pending) {
    const info = received[uid];
    if (info === undefined) {
      continue;
    }
    enriched = true;
    for (const card of cards) {
      if (card.uid === uid) {
        card.cardInfo = { ...info, fetchedAtMs: Date.now() };
      }
    }
    // 合集视频转成观察记录：与 DOM 采集的记录同形，走同一条入库通道。
    const accountKey = `uid:${uid}` as AccountKey;
    const observed = seasonVideosOf(info);
    if (observed.length > 0) {
      seasonVideosByAccount.set(accountKey, observed);
    }
  }
  return enriched;
}

/**
 * 带名片信息的卡片：名片是内容脚本运行时补上的，不属于适配器输出，
 * 因此在这里定义而不是改适配器契约。
 */
type EnrichableCard = ExtractedCard & {
  accountKey: AccountKey;
  uid: string;
  profileUrl: string;
  cardInfo?: CardPayload & { fetchedAtMs: number };
};

/** 定长切分数组（观察分批提交用）。 */
function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/** FNV-1a 32 位哈希（十六进制串）：卡片签名与幂等键的紧凑摘要。 */
function hashString(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * 计算卡片签名：内容任何字段变化都会改变签名，
 * 用于跳过未变化的卡片、避免重复提交观察。
 */
function cardSignature(card: ExtractedCard): string {
  return hashString(
    JSON.stringify({
      cardKey: card.cardKey,
      accountKey: card.accountKey,
      displayName: card.displayName,
      profileBio: card.profileBio,
      missingFields: [...card.missingFields].sort(),
      video: {
        videoKey: card.video.videoKey,
        title: card.video.title,
        videoUrl: card.video.videoUrl,
        coverUrl: card.video.coverUrl,
        publishedText: card.video.publishedText,
        publishedAtMs: card.video.publishedAtMs,
        metricsRaw: card.video.metricsRaw,
      },
    }),
  );
}

/** 把用户在标签面板上的处置操作提交给 Service Worker。 */
async function applyDisposition(
  analysis: AccountAnalysis,
  action: BadgeAction,
): Promise<void> {
  await sendRuntimeRequest("account.disposition", {
    accountKey: analysis.accountKey,
    uid: analysis.uid,
    ...(analysis.displayName === undefined
      ? {}
      : { displayName: analysis.displayName }),
    ...(analysis.review.kind === "ai"
      ? { aiProbability: analysis.review.review.marketingProbability }
      : {}),
    disposition: action.disposition,
    selected: action.selected,
  });
}

/**
 * 手动触发 AI 判定：请求 Service Worker 调用用户配置的接口，
 * 成功后用返回的最新分析结果更新缓存并整页重绘。
 *
 * AI 接口是按端点域名授权的（安装时零授权）：首次复核时在用户手势内
 * 申请该域名的访问权限，未获授权则不发起任何外发请求。
 * 失败时提示本次未取得结论（按钮会恢复可用），不写入任何判定。
 */
async function runAiReview(analysis: AccountAnalysis): Promise<void> {
  try {
    const response = await sendRuntimeRequest("ai.review.run", {
      accountKey: analysis.accountKey,
    });
    for (const updated of response.analyses) {
      analyses.set(updated.accountKey, updated);
      // 复核成功：清掉该账号的降级标记，徽章恢复成 AI 主结论形态。
      if (aiFailedAccounts.delete(updated.accountKey)) {
        refreshAiUnavailable(aiFailedAccounts);
      }
    }
    await scanAndRender(true);
  } catch (error) {
    // AI 失败必须让用户看见：判定只由 AI 产出，失败后账号没有任何结论，
    // 若只打 console，用户会以为「没提示」等于「没问题」。
    // 授权检查已移到 SW：`chrome.permissions` 在内容脚本里根本不存在，
    // 原来放在这里每一次都会抛 TypeError，再被这个 catch 吞成一条提示
    // ——面板上的「AI 判定」按钮实际上从未真正发出过请求。
    showAiError(`AI 判定失败，本次未取得结论：${errorMessage(error)}`);
    // 同时把该账号标记为「AI 不可用」，让徽章长期带降级标记，
    // 而不是只闪一条几秒后就看不见的提示。
    markAiFailure(analysis.accountKey);
    console.error("[B站内容净化助手] AI 判定失败", error);
  }
}

/** AI 判定失败的账号集合：徽章据此显示降级态。 */
const aiFailedAccounts = new Set<AccountKey>();

/**
 * 由公开名片补充的合集视频（账号 → 观察记录）。
 *
 * 只在一轮扫描内有效：卡片会随无限滚动分批出现，所以每轮开始时清空、
 * 由 enrichFreshCards 重新填充。SW 侧名片有 24h 缓存，清空不会丢数据
 * （同账号再次取到的是同一份快照），但能避免 Map 无限增长。
 */
const seasonVideosByAccount = new Map<AccountKey, VideoObservationInput[]>();

function markAiFailure(accountKey: AccountKey): void {
  aiFailedAccounts.add(accountKey);
  refreshAiUnavailable(aiFailedAccounts);
  // 立即重扫一次，让徽章带上降级标记（不等下一轮 350ms 扫描）。
  void scanAndRender(true).catch(() => undefined);
}

/**
 * 拉黑 / 取消拉黑：平台动作，按钮处已做二次确认。
 *
 * 分工（实测结论，缺一不可）：
 * - CSRF（bili_jct）是 HttpOnly cookie，只有 SW 能用 chrome.cookies 读
 *   （内容脚本没有 chrome.permissions / chrome.cookies）；
 * - 接口请求由内容脚本在页面上下文发起——与用户手动拉黑完全一致
 *   （同源、同 cookie、同 UA）；从 SW 发请求会被 B 站风控 412 拦截。
 * 首次使用前需在设置页点「拉黑授权」一次性授权。
 *
 * 拉黑与取消拉黑的成功收尾刻意不同：
 * - 拉黑多发生在首页/播放页推荐流，不能刷新丢位置；用遮罩盖住当前页卡片。
 * - 取消拉黑多发生在被拉黑账号的主页，与 B 站官方一致刷新，重新拉取关系
 *   状态和主页内容。
 */
/** 拉黑只需要的账号信息：不依赖 analyses 缓存里是否已有判定结果。 */
interface BlockTarget {
  accountKey: AccountKey;
  uid: string;
  displayName?: string;
  aiProbability?: number;
}

async function toggleBlock(
  target: BlockTarget,
  action: "block" | "unblock",
): Promise<void> {
  // 1) 向 SW 取 CSRF 令牌（SW 校验 cookies 授权并读取 HttpOnly cookie）。
  let csrf: string;
  try {
    const prepared = await sendRuntimeRequest("relation.prepare", {});
    if (prepared.csrf === "") {
      // 按真实原因提示：未授权与未登录的处置方式完全不同，
      // 笼统一句「请刷新页面」会把用户引向无用功。
      showBlockError(
        `${action === "block" ? "拉黑" : "取消拉黑"}失败：${
          prepared.reason === undefined
            ? "未取到 B 站登录凭证（bili_jct），请刷新页面后重试。"
            : describeCsrfFailure(prepared.reason)
        }`,
      );
      return;
    }
    csrf = prepared.csrf;
  } catch (error) {
    showBlockError(
      `拉黑准备失败：${errorMessage(error)}`,
    );
    return;
  }
  // 2) 在页面上下文调用 B 站关系接口（成功 = code 0）。
  try {
    await modifyRelation(
      action === "block" ? "block" : "unblock",
      { uid: target.uid, csrf },
    );
  } catch (error) {
    showBlockError(
      `${action === "block" ? "拉黑" : "取消拉黑"}失败：${errorMessage(error)}`,
    );
    return;
  }
  // 3) 落本地审计并更新界面（成功才写；失败已在上方提示）。
  if (action === "block") {
    await addBlockedAccount({
      accountKey: target.accountKey,
      uid: target.uid,
      ...(target.displayName === undefined
        ? {}
        : { displayName: target.displayName }),
      ...(target.aiProbability === undefined
        ? {}
        : { aiProbability: target.aiProbability }),
      blockedAtMs: Date.now(),
    });
  } else {
    await removeBlockedAccount(target.accountKey);
  }
  refreshBlockedAccounts((await getBlockedAccounts()).map((entry) => entry.accountKey));

  if (action === "unblock") {
    // 取消拉黑通常发生在被拉黑账号的主页，与 B 站官方一致刷新页面，
    // 让关系状态和主页内容重新拉取。这里不改成遮罩：主页需要的是最新状态。
    location.reload();
    return;
  }

  // 拉黑后不刷新：保持当前滚动位置和已加载内容，用遮罩盖住该账号
  // 在当前页的所有卡片。取消拉黑仍走上面的刷新分支。
  renderRegisteredCards();
}

/** 弹出页批量拉黑的单个账号。 */
interface PopupBlockAccount {
  accountKey: AccountKey;
  uid: string;
  displayName?: string;
  aiProbability?: number;
}

/**
 * 单次批量拉黑上限，与 PopupApp 的 MAX_BLOCK_BATCH 保持一致。
 * 内容脚本再做一次防御性截断：即使调用方发来更多账号，也不会连续打满接口。
 */
const MAX_POPUP_BLOCK_BATCH = 10;
/** 连续拉黑之间的间隔，避免触发 B 站风控。 */
const POPUP_BLOCK_INTERVAL_MS = 600;

/**
 * 按弹出页给出的名单逐个拉黑。
 * 凭证只取一次；某一户失败不影响其余账号。调用方在有成功时再刷新页面。
 */
async function blockAccountsFromPopup(
  message: unknown,
): Promise<{ blocked: number; failed: number; error?: string }> {
  const accounts = readPopupBlockAccounts(message).slice(
    0,
    MAX_POPUP_BLOCK_BATCH,
  );
  if (accounts.length === 0) {
    return { blocked: 0, failed: 0 };
  }
  const prepared = await sendRuntimeRequest("relation.prepare", {});
  if (prepared.csrf === "") {
    return {
      blocked: 0,
      failed: accounts.length,
      error:
        prepared.reason === undefined
          ? "未取到 B 站登录凭证（bili_jct），请刷新页面后重试。"
          : describeCsrfFailure(prepared.reason),
    };
  }
  let blocked = 0;
  let failed = 0;
  for (const [index, account] of accounts.entries()) {
    if (index > 0) {
      await delay(POPUP_BLOCK_INTERVAL_MS);
    }
    try {
      await modifyRelation("block", { uid: account.uid, csrf: prepared.csrf });
      await addBlockedAccount({
        accountKey: account.accountKey,
        uid: account.uid,
        ...(account.displayName === undefined
          ? {}
          : { displayName: account.displayName }),
        ...(account.aiProbability === undefined
          ? {}
          : { aiProbability: account.aiProbability }),
        blockedAtMs: Date.now(),
      });
      blocked += 1;
    } catch {
      failed += 1;
    }
  }
  if (blocked > 0) {
    refreshBlockedAccounts(
      (await getBlockedAccounts()).map((entry) => entry.accountKey),
    );
  }
  return { blocked, failed };
}

/** 等待指定毫秒数（批量拉黑节流用）。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function readPopupBlockAccounts(message: unknown): PopupBlockAccount[] {
  if (
    typeof message !== "object" ||
    message === null ||
    !("accounts" in message) ||
    !Array.isArray(message.accounts)
  ) {
    return [];
  }
  const accounts: PopupBlockAccount[] = [];
  for (const item of message.accounts) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const uid = "uid" in item && typeof item.uid === "string" ? item.uid : "";
    const accountKey =
      "accountKey" in item && typeof item.accountKey === "string"
        ? item.accountKey
        : "";
    if (!/^\d+$/u.test(uid) || accountKey !== `uid:${uid}`) {
      continue;
    }
    const displayName =
      "displayName" in item && typeof item.displayName === "string"
        ? item.displayName
        : undefined;
    const aiProbability =
      "aiProbability" in item && typeof item.aiProbability === "number"
        ? item.aiProbability
        : undefined;
    accounts.push({
      accountKey: accountKey as AccountKey,
      uid,
      ...(displayName === undefined ? {} : { displayName }),
      ...(aiProbability === undefined ? {} : { aiProbability }),
    });
  }
  return accounts;
}

/**
 * 核对 B 站真实的拉黑状态：本地记录可能过期（用户可能已通过 B 站官方
 * 途径解除拉黑）。面板打开时调用；若本地记录与真实状态不一致则修正
 * 本地记录，并返回真实状态（接口失败/未登录返回 null，保持现状）。
 */
async function verifyBlockState(
  target: BlockTarget,
): Promise<boolean | null> {
  const attribute = await fetchRelationAttribute(target.uid);
  if (attribute === null) {
    return null;
  }
  const live = isBlockedAttribute(attribute);
  const local = await isBlocked(target.accountKey);
  if (local && !live) {
    // 本地记录过期：用户已在 B 站侧解除拉黑，移除本地记录。
    await removeBlockedAccount(target.accountKey);
    refreshBlockedAccounts(
      (await getBlockedAccounts()).map((entry) => entry.accountKey),
    );
  }
  return live;
}

/** 提取错误消息（截断到 200 字，避免面板被长错误撑爆）。 */
function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
}

/** 右下角提示条的宿主类名（与降级提示宿主分开，便于定位与清理）。 */
const NOTICE_HOST_CLASS = "kcf-notice-host";

/**
 * 提示条样式。放在 Shadow DOM 内，避免被 B 站页面 CSS 影响。
 * 历史问题：`.kcf-block-error` 曾经直接 append 到 body 且**没有任何样式定义**，
 * 既不受 `all: initial` 保护，也可能被页面 CSS 改掉排版甚至看不出是提示。
 */
const NOTICE_STYLE = `
  :host {
    all: initial;
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 2147483000;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
      "Microsoft YaHei", sans-serif;
  }

  .card {
    width: min(340px, calc(100vw - 32px));
    padding: 11px 13px;
    border: 1px solid #e8b4b4;
    border-radius: 10px;
    background: #fdf2f2;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
    color: #8f2c2c;
    font-size: 12px;
    line-height: 1.6;
  }

  .card.ai {
    border-color: #f0d8a0;
    background: #fffaf0;
    color: #6b5312;
  }
`;

/**
 * 在页面上展示一条失败提示（右下角提示条，一段时间后自动消失）。
 * 之前失败只打 console，用户在页面上完全看不到，等于静默失败。
 * 同时只保留一条：新提示会顶掉旧提示，避免堆叠遮住页面。
 *
 * @param message 面向用户的完整说明（含原因与下一步该做什么）
 * @param kind 提示种类，决定配色：block=平台动作失败，ai=AI 判定失败
 */
function showNotice(message: string, kind: "block" | "ai" = "block"): void {
  document
    .querySelectorAll(`.${NOTICE_HOST_CLASS}`)
    .forEach((notice) => notice.remove());
  const host = document.createElement("div");
  host.className = NOTICE_HOST_CLASS;
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = NOTICE_STYLE;
  const card = document.createElement("div");
  card.className = `card ${kind}`;
  card.setAttribute("role", "alert");
  card.textContent = `[B站内容净化助手] ${message}`;
  root.append(style, card);
  document.body.append(host);
  // AI 失败停留更久：用户需要读完整段原因（可能是接口被拒绝或限流）。
  window.setTimeout(() => host.remove(), kind === "ai" ? 15_000 : 8_000);
}

/** 展示拉黑失败原因。 */
function showBlockError(message: string): void {
  showNotice(message, "block");
}

/** 展示 AI 判定失败原因。 */
function showAiError(message: string): void {
  showNotice(message, "ai");
}

/**
 * Popup 账号排序：有 AI 结论的按概率降序排在最前，其后是已触发待复核的，
 * 最后是无判定的。这样打开 Popup 第一眼看到的就是「最值得看」的账号。
 */
function summaryRank(
  left: PageAccountSummary,
  right: PageAccountSummary,
): number {
  return stateRank(right.review) - stateRank(left.review);
}

/** 判定状态的排序权重。 */
function stateRank(review: PageAccountSummary["review"]): number {
  if (review.kind === "ai") {
    return 1_000 + review.review.marketingProbability;
  }
  if (review.kind === "triggered") {
    return 500 + review.triggers.length;
  }
  return 0;
}

/**
 * 组装页面摘要：卡片统计与健康度按整页已见卡片集合计算（去重，不随重扫累加），
 * 诊断信息取本轮扫描，账号按 summaryRank 降序。
 */
function buildPageSummary(
  result: ReturnType<typeof scanCurrentPage>,
  pageCards: Map<HTMLElement, ExtractedCard>,
  currentAnalyses: Map<AccountKey, AccountAnalysis>,
): PageSummary {
  const stats = summarizePageCards(pageCards.values());
  const accountKeys = new Set(
    [...pageCards.values()]
      .map((card) => card.accountKey)
      .filter((accountKey): accountKey is AccountKey => accountKey !== undefined),
  );
  return {
    pageKind: result.pageKind,
    scannedCards: stats.scannedCards,
    unresolvedCards: stats.unresolvedCards,
    // 没有匹配适配器时保持 unsupported；其余情况按整页卡片判断，
    // 不能用增量候选子集的结论覆盖整页状态。
    adapterHealth:
      result.health === "unsupported" ? "unsupported" : stats.health,
    adapterId: result.adapterId,
    adapterVersion: result.adapterVersion,
    diagnostics: result.diagnostics,
    aiEnabled: settings.aiEnabled,
    accounts: [...accountKeys]
      .map((accountKey) => currentAnalyses.get(accountKey))
      .filter(
        (analysis): analysis is AccountAnalysis => analysis !== undefined,
      )
      .map((analysis) => ({
        accountKey: analysis.accountKey,
        uid: analysis.uid,
        ...(analysis.displayName === undefined
          ? {}
          : { displayName: analysis.displayName }),
        observedVideos: analysis.observedVideos,
        review: analysis.review,
        aiUnavailable: aiFailedAccounts.has(analysis.accountKey),
        disposition: analysis.disposition,
      }))
      // 排序：有 AI 结论的按概率降序，其后是已触发待复核的，最后是无判定的。
      // 这样 Popup 顶部永远是「最值得看」的账号。
      .sort(summaryRank),
    updatedAtMs: Date.now(),
  };
}
