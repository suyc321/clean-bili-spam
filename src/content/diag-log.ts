/**
 * 真实环境诊断日志：统一 `[KCF-DIAG]` 前缀，便于用户在控制台筛选与导出。
 *
 * 调试阶段默认开启，不加开关。每条日志单行输出，包含时间戳与卡片标识
 * （accountKey / BV / cardKey / 标题），方便把宿主创建、删除、渲染失败、
 * 徽章更新、自愈补画等事件按时间顺序对齐。
 */
import type { ExtractedCard } from "../adapters/contract";

/** 取错误的最原始信息：Error 用 message，其他值直接转字符串。 */
export function diagErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cardLabel(card: ExtractedCard | undefined): string {
  if (card === undefined) {
    return "card=<unknown>";
  }
  const accountKey = card.accountKey ?? "none";
  const bvid = card.video?.videoKey ?? card.video?.bvid ?? "?";
  const title = (card.video?.title ?? card.displayName ?? "").slice(0, 100);
  return `card={accountKey=${accountKey} bvid=${bvid} cardKey=${card.cardKey} title=${JSON.stringify(title)}}`;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 输出一行 `[KCF-DIAG]` 诊断日志。
 *
 * @param event 事件名，例如 host-created / host-removed-damaged / render-catch
 * @param card 关联卡片；无法取得时传 undefined
 * @param data 附加键值对，会以 key=value 形式追加在同一行
 */
export function kcfDiagLog(
  event: string,
  card: ExtractedCard | undefined,
  data: Record<string, unknown> = {},
): void {
  const parts = [
    "[KCF-DIAG]",
    `t=${Date.now()}`,
    `perf=${typeof performance !== "undefined" ? performance.now().toFixed(1) : "?"}ms`,
    `event=${event}`,
    cardLabel(card),
  ];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    parts.push(`${key}=${formatValue(value)}`);
  }
  console.log(parts.join(" "));
}
