// 净化统计：日期键、Top 可疑账号选择、存储累加与保留期。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fillRecentDays,
  localDateKey,
  processedTotal,
  recentDayKeys,
  topSuspiciousAccounts,
} from "../src/domain/metrics";
import type { AiAuditEntry, DayMetrics } from "../src/domain/types";
import {
  clearMetrics,
  getMetricsSeries,
  recordAiMetric,
  recordMetricCounts,
} from "../src/storage/metrics";

const METRICS_KEY = "kcf:metrics:v1";

function day(overrides: Partial<DayMetrics> = {}): DayMetrics {
  return {
    adsHidden: 0,
    insertionsHidden: 0,
    adsCovered: 0,
    prefetchBatches: 0,
    aiJudged: 0,
    aiFailed: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

function auditEntry(
  overrides: Partial<AiAuditEntry> & { accountKey: string },
): AiAuditEntry {
  return {
    id: `${overrides.createdAtMs ?? 1_000}:${overrides.accountKey}`,
    uid: overrides.accountKey.replace("uid:", ""),
    model: "test-model",
    endpointOrigin: "https://example.com",
    sentVideoCount: 3,
    promptVersion: "v1",
    outcome: "success",
    marketingProbability: 50,
    createdAtMs: 1_000,
    ...overrides,
  };
}

describe("统计日期与汇总", () => {
  it("日期键使用本地时区并保持字符串排序", () => {
    expect(localDateKey(new Date(2026, 11, 9, 23, 30))).toBe("2026-12-09");
    expect(localDateKey(new Date(2026, 0, 1, 0, 5))).toBe("2026-01-01");
  });

  it("近 7 天跨月连续且包含今天", () => {
    const keys = recentDayKeys(7, new Date(2026, 0, 2, 12));
    expect(keys).toHaveLength(7);
    expect(keys[0]).toBe("2025-12-27");
    expect(keys[6]).toBe("2026-01-02");
    expect(new Set(keys).size).toBe(7);
  });

  it("处理总数包含广告、强插和遮挡", () => {
    expect(
      processedTotal(
        day({ adsHidden: 3, insertionsHidden: 2, adsCovered: 1 }),
      ),
    ).toBe(6);
  });

  it("缺失日期补零，已有日期原样保留", () => {
    const keys = ["2026-12-08", "2026-12-09"];
    const days = { "2026-12-09": day({ adsHidden: 4 }) };
    expect(fillRecentDays(days, keys, 0)).toEqual([
      { date: "2026-12-08", metrics: day() },
      { date: "2026-12-09", metrics: day({ adsHidden: 4 }) },
    ]);
  });
});

describe("Top 可疑账号", () => {
  const now = 10_000;
  const ttl = 5_000;

  it("只取 TTL 内的成功记录，同一账号取最近一次", () => {
    const result = topSuspiciousAccounts(
      [
        auditEntry({
          accountKey: "uid:1",
          marketingProbability: 91,
          createdAtMs: 6_000,
        }),
        auditEntry({
          accountKey: "uid:1",
          marketingProbability: 30,
          createdAtMs: 9_000,
        }),
        auditEntry({
          accountKey: "uid:2",
          marketingProbability: 88,
          createdAtMs: 7_000,
        }),
        // 失败记录与过期记录都不参与。
        auditEntry({
          accountKey: "uid:3",
          outcome: "error",
          marketingProbability: 99,
          createdAtMs: 9_000,
        }),
        auditEntry({
          accountKey: "uid:4",
          marketingProbability: 99,
          createdAtMs: 1_000,
        }),
      ],
      now,
      ttl,
    );

    expect(result.map((item) => item.uid)).toEqual(["2", "1"]);
    expect(result[1]).toMatchObject({ probability: 30, judgedAtMs: 9_000 });
  });

  it("按概率降序并限制条数", () => {
    const entries = [40, 95, 70, 82, 60, 77].map((probability, index) =>
      auditEntry({
        accountKey: `uid:${index}`,
        marketingProbability: probability,
        createdAtMs: 9_000,
      }),
    );
    const result = topSuspiciousAccounts(entries, now, ttl, 5);
    expect(result.map((item) => item.probability)).toEqual([
      95, 82, 77, 70, 60,
    ]);
  });
});

describe("统计存储", () => {
  let stored: Record<string, unknown>;

  beforeEach(() => {
    stored = {};
    vi.stubGlobal("chrome", {
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(
              list.map((key) => [key, stored[key]]),
            );
          },
          set: async (values: Record<string, unknown>) => {
            Object.assign(stored, values);
          },
          remove: async (key: string) => {
            delete stored[key];
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("同一天多次上报累加，AI 成功与失败分开计数", async () => {
    const now = new Date(2026, 11, 9, 10, 30);
    await recordMetricCounts({ adsHidden: 2, insertionsHidden: 1 }, now);
    await recordMetricCounts(
      { adsHidden: 3, adsCovered: 1, prefetchBatches: 2 },
      now,
    );
    await recordAiMetric(true, now);
    await recordAiMetric(false, now);

    const series = await getMetricsSeries(now);
    expect(series.todayKey).toBe("2026-12-09");
    expect(series.today).toMatchObject({
      adsHidden: 5,
      insertionsHidden: 1,
      adsCovered: 1,
      prefetchBatches: 2,
      aiJudged: 1,
      aiFailed: 1,
    });
    expect(series.recentDays).toHaveLength(7);
  });

  it("读取时跳过损坏的日期和非法字段", async () => {
    stored[METRICS_KEY] = {
      days: {
        "2026-12-09": { ...day({ adsHidden: 4 }), extra: "x" },
        "not-a-date": day({ adsHidden: 9 }),
        "2026-12-08": day({ adsHidden: -5, prefetchBatches: 3 }),
      },
    };
    const series = await getMetricsSeries(new Date(2026, 11, 9, 12));
    expect(series.today.adsHidden).toBe(0);
    expect(series.recentDays[6]).toMatchObject({ date: "2026-12-09" });
    expect(series.recentDays[6]!.metrics.adsHidden).toBe(0);
    expect(series.recentDays[5]!.metrics).toMatchObject({
      adsHidden: 0,
      prefetchBatches: 3,
    });
  });

  it("写入时裁掉超过保留期的日期", async () => {
    stored[METRICS_KEY] = {
      days: {
        "2026-01-01": day({ adsHidden: 99 }),
        "2026-12-09": day({ adsHidden: 1 }),
      },
    };
    await recordMetricCounts({ adsHidden: 2 }, new Date(2026, 11, 9, 12));
    const saved = stored[METRICS_KEY] as {
      days: Record<string, DayMetrics>;
    };
    expect(saved.days["2026-01-01"]).toBeUndefined();
    expect(saved.days["2026-12-09"]!.adsHidden).toBe(3);
  });

  it("清空统计后回到全零", async () => {
    const now = new Date(2026, 11, 9, 12);
    await recordMetricCounts({ adsHidden: 7 }, now);
    await clearMetrics();
    const series = await getMetricsSeries(now);
    expect(series.today.adsHidden).toBe(0);
    expect(series.recentDays.every((item) => item.metrics.adsHidden === 0)).toBe(
      true,
    );
  });
});
