/**
 * 首页加载占位的自动补位（静默预取）。
 *
 * B 站首页每加载完一批，就会在末尾摆一排骨架卡（`.bili-video-card` +
 * `.bili-video-card__skeleton`）和一个 `.load-more-anchor`，滚动到锚点附近才
 * 请求下一批。插件隐藏广告后，这一批的真实卡片变少，骨架排于是会露进视口，
 * 看起来像灰白空位。
 *
 * 不能直接把页面滚下去：那会和用户自己的滚动打架，出现「页面自己跳了一下」。
 * 这里改成静默触发：
 * 1. 用 transform 把空的加载锚点临时挪进视口（transform 不占布局，看不见）；
 * 2. 真实滚动 +1px 再 -1px，让 B 站的滚动处理看到锚点，页面净位移为 0；
 * 3. 半秒后还原锚点的原 transform。
 *
 * 触发时机不看「骨架是否已经露出来」，而是看锚点到视口底部的剩余距离：
 * 剩余不足「预取批数 × 0.85」屏就提前补。默认三批约 2.55 屏，补完后缓冲
 * 落在 2.5–3.4 屏，用户滑到下一批时，后面几批通常已经就位。
 *
 * 首屏最多连补到用户设置的批数；之后每次补位后都要等用户再次真实滚动，
 * 或缓冲低到半屏以内（兜底），避免进入页面就无限预加载。
 */
import type { FeedAdMode } from "../domain/types";

/**
 * 预取目标：锚点距视口底部不足这么多屏时补位。
 *
 * 一批卡片实测约 0.85–0.9 屏，可以用「预取批数 × 每批屏数」换算成距离。
 * 用户默认三批，相当于提前 2.55 屏开始补。
 */
export const SCREENS_PER_BATCH = 0.85;

/** 缓冲低于半屏时，即使没有新的滚动也补一批，兜底防灰块。 */
export const EMERGENCY_AHEAD_VIEWPORTS = 0.5;

/** 两次触发之间的最小间隔；真正的串行保障由在途锁负责。 */
export const AUTO_FILL_COOLDOWN_MS = 250;

/** 单次滚动周期内最多连补几批。 */
export const MAX_CONSECUTIVE_AUTO_FILLS = 6;

/** 触发后等这么久还没长出新卡片，就认为这批加载失败，允许重试。 */
export const AUTO_FILL_IN_FLIGHT_MS = 5_000;

/** 临时 transform 至少保留这么久，等 B 站的滚动处理跑完再还原。 */
export const ANCHOR_TRANSFORM_RESTORE_MS = 500;

/** 首页加载锚点的当前位置。 */
export interface FeedTailState {
  anchor: HTMLElement;
  /** 视口底部到锚点顶部的距离；负数表示锚点已经进入视口。 */
  remainingPx: number;
}

/**
 * 读取首页加载锚点及剩余距离。
 *
 * 没有锚点说明当前没有可加载的下一批（或页面结构已变），此时不补位。
 */
export function feedTailState(
  document: Document,
  viewportHeight: number,
): FeedTailState | undefined {
  const anchor = document.querySelector<HTMLElement>(".load-more-anchor");
  if (anchor === null) {
    return undefined;
  }
  const rect = anchor.getBoundingClientRect();
  return { anchor, remainingPx: rect.top - viewportHeight };
}

/** 补位判定所需的全部输入。 */
export interface AutoFillGate {
  /** 用户设置里的「自动补位」。 */
  enabled: boolean;
  /** 当前广告处理档位；只有直接隐藏会缩短内容。 */
  mode: FeedAdMode;
  /** 当前页面是否是首页推荐流。 */
  isHome: boolean;
  /** 锚点距视口底部的距离。 */
  remainingPx: number;
  viewportHeight: number;
  /** 用户设置的预取批数（3–20）。 */
  prefetchBatches: number;
  /** 首屏已经自动补了几批。 */
  initialFills: number;
  /** 上一次补位之后用户是否又真实滚动过。 */
  userScrolledSinceLastFill: boolean;
  /** 本次用户滚动周期内已经自动补了几批。 */
  consecutiveAutoFills: number;
  nowMs: number;
  /** 最近一次自动补位的时间戳；从未补位时传负无穷。 */
  lastAutoFillAtMs: number;
}

/**
 * 是否应该尝试自动补位。
 *
 * 纯函数，不碰 DOM 与计时器，便于测试各种时序。
 */
export function shouldAutoFill(gate: AutoFillGate): boolean {
  if (!gate.enabled || gate.mode !== "remove" || !gate.isHome) {
    return false;
  }
  if (gate.consecutiveAutoFills >= MAX_CONSECUTIVE_AUTO_FILLS) {
    return false;
  }
  if (gate.nowMs - gate.lastAutoFillAtMs < AUTO_FILL_COOLDOWN_MS) {
    return false;
  }
  const aheadPx =
    gate.prefetchBatches * SCREENS_PER_BATCH * gate.viewportHeight;
  if (gate.remainingPx > aheadPx) {
    return false;
  }
  // 首屏的前几批直接放行；之后要么用户又滚动过，要么已经快贴到骨架了。
  const emergencyPx = EMERGENCY_AHEAD_VIEWPORTS * gate.viewportHeight;
  return (
    gate.userScrolledSinceLastFill ||
    gate.initialFills < gate.prefetchBatches ||
    gate.remainingPx <= emergencyPx
  );
}

/** 一次静默补位计划：锚点元素、临时位移量、还原用的原 transform。 */
export interface SilentFeedLoadPlan {
  anchor: HTMLElement;
  /** 负值向上、正值向下；单位 px。 */
  translateYPx: number;
  previousTransform: string;
}

/**
 * 计算把加载锚点临时挪进视口所需的 transform。
 *
 * 锚点通常是空的，transform 不会改变布局，也不影响用户看到的内容。
 */
export function planSilentFeedLoad(
  document: Document,
  viewportHeight: number,
): SilentFeedLoadPlan | undefined {
  const anchor = document.querySelector<HTMLElement>(".load-more-anchor");
  if (anchor === null) {
    return undefined;
  }
  const rect = anchor.getBoundingClientRect();
  const overflowBottom = rect.bottom - viewportHeight + 8;
  const translateYPx =
    overflowBottom > 0
      ? -overflowBottom
      : rect.top < 0
        ? -rect.top + 8
        : // 已经完整可见时也上移 1px，让滚动处理期间锚点仍在视口内。
          -1;
  return { anchor, translateYPx, previousTransform: anchor.style.transform };
}

/**
 * 静默触发 B 站加载下一页。
 *
 * 实测 B 站只认真实滚动事件：`dispatchEvent(new Event("scroll"))` 无效；
 * 但把锚点 transform 进视口后，滚动 +1px 再立刻 -1px 就能触发，页面净位移
 * 为 0。transform 要留到 B 站的异步滚动处理跑完再还原。
 *
 * @param scrollBy 注入的滚动实现（内容脚本传 window.scrollBy）
 * @param schedule 注入的定时器（内容脚本传 window.setTimeout）
 * @returns 是否执行了触发（找不到锚点时返回 false）
 */
export function runSilentFeedLoad(
  document: Document,
  viewportHeight: number,
  scrollBy: (options: ScrollToOptions) => void,
  schedule: (callback: () => void, delayMs: number) => void,
): boolean {
  const plan = planSilentFeedLoad(document, viewportHeight);
  if (plan === undefined) {
    return false;
  }
  plan.anchor.style.transform = `translateY(${plan.translateYPx}px)`;
  // 真实滚动一次，让 B 站的处理看到视口内的锚点；紧接着回到原位。
  scrollBy({ top: 1, behavior: "instant" });
  scrollBy({ top: -1, behavior: "instant" });
  schedule(() => {
    plan.anchor.style.transform = plan.previousTransform;
  }, ANCHOR_TRANSFORM_RESTORE_MS);
  return true;
}
