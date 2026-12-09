/**
 * 本地净化统计的存储层。
 *
 * 数据量很小（每天一条计数），放在 chrome.storage.local，不占用观察库；
 * 写入只由 Service Worker 发起，经过模块内的串行队列避免多标签页同时上报
 * 时读改写互相覆盖。读取损坏时回退为空统计，不影响页面功能。
 */
import { z } from "zod";
import {
  emptyDayMetrics,
  fillRecentDays,
  localDateKey,
  METRICS_RETENTION_DAYS,
  recentDayKeys,
} from "../domain/metrics";
import type {
  DayMetrics,
  MetricsSeries,
} from "../domain/types";

/** 存储键（带版本号）。 */
const METRICS_STORAGE_KEY = "kcf:metrics:v1";

/** 单日计数字段的上限，防止异常输入把整数撑爆。 */
const MAX_COUNT = 1_000_000_000;

/** 一天记录的宽松校验：旧版本缺字段时补零，非法值整条丢弃。 */
const dayMetricsSchema = z
  .object({
    adsHidden: z.number().optional(),
    insertionsHidden: z.number().optional(),
    adsCovered: z.number().optional(),
    prefetchBatches: z.number().optional(),
    aiJudged: z.number().optional(),
    aiFailed: z.number().optional(),
    updatedAtMs: z.number().optional(),
  })
  .strict();

export interface MetricsStoreV1 {
  days: Record<string, DayMetrics>;
}

/** 内容脚本一次上报的增量。 */
export interface MetricCountDelta {
  adsHidden?: number;
  insertionsHidden?: number;
  adsCovered?: number;
  prefetchBatches?: number;
}

/** 串行写队列：所有 metrics 写入共享同一条链。 */
let writeQueue: Promise<unknown> = Promise.resolve();

function withMetricsWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation);
  writeQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** 把任意数值归一化为 [0, MAX_COUNT] 的整数。 */
function normalizeCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.min(MAX_COUNT, Math.max(0, Math.round(value)));
}

/** 读取整份统计；损坏的日期或字段逐条跳过，不影响其他日期。 */
async function readStore(): Promise<MetricsStoreV1> {
  const result = await chrome.storage.local.get(METRICS_STORAGE_KEY);
  const raw = result[METRICS_STORAGE_KEY];
  const days: Record<string, DayMetrics> = {};
  if (typeof raw !== "object" || raw === null) {
    return { days };
  }
  const source = (raw as { days?: unknown }).days;
  if (typeof source !== "object" || source === null) {
    return { days };
  }
  for (const [date, value] of Object.entries(source)) {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
      continue;
    }
    const parsed = dayMetricsSchema.safeParse(value);
    if (!parsed.success) {
      continue;
    }
    days[date] = {
      adsHidden: normalizeCount(parsed.data.adsHidden),
      insertionsHidden: normalizeCount(parsed.data.insertionsHidden),
      adsCovered: normalizeCount(parsed.data.adsCovered),
      prefetchBatches: normalizeCount(parsed.data.prefetchBatches),
      aiJudged: normalizeCount(parsed.data.aiJudged),
      aiFailed: normalizeCount(parsed.data.aiFailed),
      updatedAtMs:
        typeof parsed.data.updatedAtMs === "number" &&
        Number.isFinite(parsed.data.updatedAtMs)
          ? Math.max(0, Math.round(parsed.data.updatedAtMs))
          : 0,
    };
  }
  return { days };
}

/** 裁掉超过保留期的日期；日期键字符串顺序即时间顺序。 */
function pruneExpired(store: MetricsStoreV1, now: Date): void {
  const cutoff = localDateKey(
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - (METRICS_RETENTION_DAYS - 1),
    ),
  );
  for (const date of Object.keys(store.days)) {
    if (date < cutoff) {
      delete store.days[date];
    }
  }
}

/** 累加一次上报的计数。 */
export async function recordMetricCounts(
  delta: MetricCountDelta,
  now: Date = new Date(),
): Promise<void> {
  await withMetricsWrite(async () => {
    const store = await readStore();
    const key = localDateKey(now);
    const current = store.days[key] ?? emptyDayMetrics(now.getTime());
    store.days[key] = {
      adsHidden: Math.min(
        MAX_COUNT,
        current.adsHidden + normalizeCount(delta.adsHidden),
      ),
      insertionsHidden: Math.min(
        MAX_COUNT,
        current.insertionsHidden + normalizeCount(delta.insertionsHidden),
      ),
      adsCovered: Math.min(
        MAX_COUNT,
        current.adsCovered + normalizeCount(delta.adsCovered),
      ),
      prefetchBatches: Math.min(
        MAX_COUNT,
        current.prefetchBatches + normalizeCount(delta.prefetchBatches),
      ),
      aiJudged: current.aiJudged,
      aiFailed: current.aiFailed,
      updatedAtMs: now.getTime(),
    };
    pruneExpired(store, now);
    await chrome.storage.local.set({ [METRICS_STORAGE_KEY]: store });
  });
}

/** 记录一次 AI 判定结果（成功/失败）。 */
export async function recordAiMetric(
  success: boolean,
  now: Date = new Date(),
): Promise<void> {
  await withMetricsWrite(async () => {
    const store = await readStore();
    const key = localDateKey(now);
    const current = store.days[key] ?? emptyDayMetrics(now.getTime());
    store.days[key] = {
      ...current,
      aiJudged: Math.min(
        MAX_COUNT,
        current.aiJudged + (success ? 1 : 0),
      ),
      aiFailed: Math.min(
        MAX_COUNT,
        current.aiFailed + (success ? 0 : 1),
      ),
      updatedAtMs: now.getTime(),
    };
    pruneExpired(store, now);
    await chrome.storage.local.set({ [METRICS_STORAGE_KEY]: store });
  });
}

/** 读取今日与近 7 天统计；缺失日期补零。 */
export async function getMetricsSeries(
  now: Date = new Date(),
): Promise<MetricsSeries> {
  const store = await readStore();
  const keys = recentDayKeys(7, now);
  const todayKey = localDateKey(now);
  return {
    todayKey,
    today: store.days[todayKey] ?? emptyDayMetrics(now.getTime()),
    recentDays: fillRecentDays(store.days, keys, now.getTime()),
  };
}

/** 清空全部统计。 */
export async function clearMetrics(): Promise<void> {
  await withMetricsWrite(() =>
    chrome.storage.local.remove(METRICS_STORAGE_KEY),
  );
}
