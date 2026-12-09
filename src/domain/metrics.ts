/**
 * 本地净化统计：日期键、空记录、Top 可疑账号选择。
 *
 * 统计只存计数，不含页面地址、视频标题或 Cookie；日期按用户本地时区
 * 划分，保留天数由 storage/metrics 负责裁剪。
 */
import type {
  AiAuditEntry,
  DayMetrics,
  MetricDay,
  TopSuspiciousAccount,
} from "./types";

/** 统计保留天数；超过后由写入层裁掉。 */
export const METRICS_RETENTION_DAYS = 90;

/** 数据面板展示的 Top 账号数量。 */
export const TOP_SUSPICIOUS_LIMIT = 5;

/** 本地日期键 `YYYY-MM-DD`，字符串顺序即日期顺序。 */
export function localDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 从 count 天前到今天（含）的本地日期键，按时间从早到晚。 */
export function recentDayKeys(
  count: number,
  now: Date = new Date(),
): string[] {
  const keys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const date = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - offset,
    );
    keys.push(localDateKey(date));
  }
  return keys;
}

/** 全零的一天。 */
export function emptyDayMetrics(nowMs: number = Date.now()): DayMetrics {
  return {
    adsHidden: 0,
    insertionsHidden: 0,
    adsCovered: 0,
    prefetchBatches: 0,
    aiJudged: 0,
    aiFailed: 0,
    updatedAtMs: nowMs,
  };
}

/** 某天处理掉的推广总数（隐藏 + 遮挡）。 */
export function processedTotal(metrics: DayMetrics): number {
  return (
    metrics.adsHidden + metrics.insertionsHidden + metrics.adsCovered
  );
}

/**
 * 从 AI 审计记录里挑出 Top 可疑账号。
 *
 * 每个账号只取最近一次成功判定；超过 TTL 的记录不参与，
 * 避免把很久以前的结论一直挂在面板上。
 */
export function topSuspiciousAccounts(
  audit: readonly AiAuditEntry[],
  nowMs: number,
  ttlMs: number,
  limit: number = TOP_SUSPICIOUS_LIMIT,
): TopSuspiciousAccount[] {
  const latest = new Map<string, AiAuditEntry>();
  for (const entry of audit) {
    if (
      entry.outcome !== "success" ||
      entry.marketingProbability === undefined ||
      nowMs - entry.createdAtMs > ttlMs
    ) {
      continue;
    }
    const previous = latest.get(entry.accountKey);
    if (previous === undefined || entry.createdAtMs > previous.createdAtMs) {
      latest.set(entry.accountKey, entry);
    }
  }
  return [...latest.values()]
    .sort(
      (left, right) =>
        (right.marketingProbability ?? 0) - (left.marketingProbability ?? 0),
    )
    .slice(0, limit)
    .map((entry) => ({
      accountKey: entry.accountKey,
      uid: entry.uid,
      ...(entry.displayName === undefined
        ? {}
        : { displayName: entry.displayName }),
      probability: entry.marketingProbability ?? 0,
      judgedAtMs: entry.createdAtMs,
    }));
}

/** 把近 7 天里缺失的日期补成全零，保持图表横轴稳定。 */
export function fillRecentDays(
  days: Readonly<Record<string, DayMetrics>>,
  keys: readonly string[],
  nowMs: number = Date.now(),
): MetricDay[] {
  return keys.map((date) => ({
    date,
    metrics: days[date] ?? emptyDayMetrics(nowMs),
  }));
}
