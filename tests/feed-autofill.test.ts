// 首页加载占位的自动补位：剩余距离判定、静默触发计划、触发时序参数。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANCHOR_TRANSFORM_RESTORE_MS,
  AUTO_FILL_COOLDOWN_MS,
  EMERGENCY_AHEAD_VIEWPORTS,
  feedTailState,
  MAX_CONSECUTIVE_AUTO_FILLS,
  planSilentFeedLoad,
  runSilentFeedLoad,
  SCREENS_PER_BATCH,
  shouldAutoFill,
} from "../src/content/feed-autofill";

/** 给元素伪造一个视口矩形。 */
function mockRect(
  element: Element,
  top: number,
  bottom: number,
): void {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    top,
    bottom,
    left: 0,
    right: 100,
    width: 100,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect);
}

function appendAnchor(top: number, bottom: number): HTMLElement {
  const anchor = document.createElement("div");
  anchor.className = "load-more-anchor";
  document.body.append(anchor);
  mockRect(anchor, top, bottom);
  return anchor;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("首页尾部状态", () => {
  it("没有加载锚点时返回 undefined", () => {
    expect(feedTailState(document, 1_000)).toBeUndefined();
  });

  it("剩余距离是锚点顶部到视口底部的差值", () => {
    appendAnchor(2_000, 2_100);
    expect(feedTailState(document, 1_000)).toEqual({
      anchor: expect.any(HTMLElement),
      remainingPx: 1_000,
    });
  });

  it("锚点进入视口后距离为负", () => {
    appendAnchor(100, 200);
    expect(feedTailState(document, 1_000)?.remainingPx).toBe(-900);
  });
});

describe("自动补位判定", () => {
  const viewportHeight = 1_000;
  const gate = {
    enabled: true,
    mode: "remove" as const,
    isHome: true,
    remainingPx: 1_000,
    viewportHeight,
    prefetchBatches: 3,
    initialFills: 3,
    userScrolledSinceLastFill: false,
    consecutiveAutoFills: 0,
    nowMs: 10_000,
    lastAutoFillAtMs: Number.NEGATIVE_INFINITY,
  };

  it("设置关闭、非直接隐藏档、非首页时都不补位", () => {
    expect(shouldAutoFill({ ...gate, enabled: false })).toBe(false);
    expect(shouldAutoFill({ ...gate, mode: "cover" })).toBe(false);
    expect(shouldAutoFill({ ...gate, mode: "off" })).toBe(false);
    expect(shouldAutoFill({ ...gate, isHome: false })).toBe(false);
  });

  it("剩余距离超过「批数 × 每批屏数」时不提前预取", () => {
    const ahead =
      gate.prefetchBatches * SCREENS_PER_BATCH * viewportHeight;
    expect(
      shouldAutoFill({ ...gate, remainingPx: ahead + 1, userScrolledSinceLastFill: true }),
    ).toBe(false);
    expect(
      shouldAutoFill({ ...gate, remainingPx: ahead, userScrolledSinceLastFill: true }),
    ).toBe(true);
  });

  it("预取批数越多，触发距离越远", () => {
    const remainingPx = 1_500;
    expect(
      shouldAutoFill({
        ...gate,
        prefetchBatches: 1,
        initialFills: 1,
        remainingPx,
        userScrolledSinceLastFill: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoFill({
        ...gate,
        prefetchBatches: 3,
        remainingPx,
        userScrolledSinceLastFill: true,
      }),
    ).toBe(true);
  });

  it("首屏按设置的批数放行，不需要用户滚动", () => {
    expect(
      shouldAutoFill({ ...gate, initialFills: 0, remainingPx: 100 }),
    ).toBe(true);
    expect(
      shouldAutoFill({ ...gate, initialFills: 1, remainingPx: 100 }),
    ).toBe(true);
    expect(
      shouldAutoFill({ ...gate, initialFills: 2, remainingPx: 100 }),
    ).toBe(true);
  });

  it("首屏补满设置的批数后，必须等用户再次滚动", () => {
    expect(
      shouldAutoFill({ ...gate, remainingPx: 2_400 }),
    ).toBe(false);
    expect(
      shouldAutoFill({
        ...gate,
        remainingPx: 2_400,
        userScrolledSinceLastFill: true,
      }),
    ).toBe(true);
  });

  it("缓冲低到半屏以内时，即使没有滚动也兜底补位", () => {
    const emergency = EMERGENCY_AHEAD_VIEWPORTS * viewportHeight;
    expect(shouldAutoFill({ ...gate, remainingPx: emergency })).toBe(true);
    expect(shouldAutoFill({ ...gate, remainingPx: emergency + 1 })).toBe(false);
  });

  it("两次补位之间留出冷却时间", () => {
    expect(
      shouldAutoFill({
        ...gate,
        userScrolledSinceLastFill: true,
        lastAutoFillAtMs: gate.nowMs - (AUTO_FILL_COOLDOWN_MS - 1),
      }),
    ).toBe(false);
    expect(
      shouldAutoFill({
        ...gate,
        userScrolledSinceLastFill: true,
        lastAutoFillAtMs: gate.nowMs - AUTO_FILL_COOLDOWN_MS,
      }),
    ).toBe(true);
  });

  it("单次滚动周期内达到上限后停止", () => {
    expect(
      shouldAutoFill({
        ...gate,
        userScrolledSinceLastFill: true,
        consecutiveAutoFills: MAX_CONSECUTIVE_AUTO_FILLS - 1,
      }),
    ).toBe(true);
    expect(
      shouldAutoFill({
        ...gate,
        userScrolledSinceLastFill: true,
        consecutiveAutoFills: MAX_CONSECUTIVE_AUTO_FILLS,
      }),
    ).toBe(false);
  });
});

describe("静默补位计划", () => {
  it("锚点在视口下方时向上挪到刚好看得见", () => {
    const anchor = appendAnchor(700, 1_000);

    const plan = planSilentFeedLoad(document, 800);
    expect(plan?.anchor).toBe(anchor);
    // 1000 - 800 + 8 = 208
    expect(plan?.translateYPx).toBe(-208);
  });

  it("锚点已完整可见时只上移 1px", () => {
    appendAnchor(100, 200);
    expect(planSilentFeedLoad(document, 800)?.translateYPx).toBe(-1);
  });

  it("锚点被滚到视口上方时向下挪回视口", () => {
    appendAnchor(-50, 50);
    // 上移 50px 回到顶部，再留 8px 余量。
    expect(planSilentFeedLoad(document, 800)?.translateYPx).toBe(58);
  });

  it("没有加载锚点时不生成计划", () => {
    expect(planSilentFeedLoad(document, 800)).toBeUndefined();
  });
});

describe("静默触发", () => {
  it("临时变换锚点，做 +1/-1px 往返滚动，再按计划还原 transform", () => {
    const anchor = appendAnchor(700, 1_000);
    anchor.style.transform = "rotate(1deg)";
    const scrollBy = vi.fn();
    const scheduled: Array<() => void> = [];

    const triggered = runSilentFeedLoad(
      document,
      800,
      scrollBy,
      (callback, delayMs) => {
        expect(delayMs).toBe(ANCHOR_TRANSFORM_RESTORE_MS);
        scheduled.push(callback);
      },
    );

    expect(triggered).toBe(true);
    expect(anchor.style.transform).toBe("translateY(-208px)");
    expect(scrollBy.mock.calls).toEqual([
      [{ top: 1, behavior: "instant" }],
      [{ top: -1, behavior: "instant" }],
    ]);

    scheduled.forEach((callback) => callback());
    expect(anchor.style.transform).toBe("rotate(1deg)");
  });

  it("没有锚点时不滚动、不排期", () => {
    const scrollBy = vi.fn();
    const schedule = vi.fn();

    expect(runSilentFeedLoad(document, 800, scrollBy, schedule)).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });
});
