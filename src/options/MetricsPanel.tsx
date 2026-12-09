/**
 * 设置页「数据」面板：今日净化概览、近 7 天趋势、Top 可疑账号。
 *
 * 只读 MetricsSnapshot；刷新/清空由父组件通过 Service Worker 完成。
 * 所有数字都来自本机存储，不发起任何网络请求。
 */
import { processedTotal } from "../domain/metrics";
import type {
  DayMetrics,
  MetricDay,
  MetricsSnapshot,
  TopSuspiciousAccount,
} from "../domain/types";

interface MetricsPanelProps {
  metrics: MetricsSnapshot;
  pendingCount: number;
  busy: boolean;
  onRefresh: () => void;
  onClear: () => void;
}

type Tone = "blue" | "violet" | "cyan" | "amber" | "green";

const numberFormat = new Intl.NumberFormat("zh-CN");
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "long",
  day: "numeric",
});
const weekdayFormat = new Intl.DateTimeFormat("zh-CN", {
  weekday: "long",
});
const shortDateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
});

/** 把 `YYYY-MM-DD` 解析成当地零点的 Date。 */
function localDateFromKey(key: string): Date {
  const [year = 0, month = 1, day = 1] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function probabilityTone(probability: number): "high" | "mid" | "low" {
  if (probability >= 80) {
    return "high";
  }
  return probability >= 50 ? "mid" : "low";
}

export function MetricsPanel(props: MetricsPanelProps): React.JSX.Element {
  const { metrics, pendingCount, busy } = props;
  const today = metrics.today;
  const processed = processedTotal(today);
  const todayDate = localDateFromKey(metrics.todayKey);

  const tiles: Array<{
    key: string;
    label: string;
    value: number;
    sub: string;
    tone: Tone;
    icon: IconName;
  }> = [
    {
      key: "processed",
      label: "处理推广",
      value: processed,
      sub: `广告 ${numberFormat.format(today.adsHidden)} · 强插 ${numberFormat.format(today.insertionsHidden)}${
        today.adsCovered > 0
          ? ` · 遮挡 ${numberFormat.format(today.adsCovered)}`
          : ""
      }`,
      tone: "blue",
      icon: "shield",
    },
    {
      key: "prefetch",
      label: "静默预取",
      value: today.prefetchBatches,
      sub:
        today.prefetchBatches > 0
          ? `约 ${numberFormat.format(today.prefetchBatches * 12)} 张卡片`
          : "还没有触发预取",
      tone: "violet",
      icon: "layers",
    },
    {
      key: "ai",
      label: "AI 判定账号",
      value: today.aiJudged,
      sub:
        today.aiFailed > 0
          ? `失败 ${numberFormat.format(today.aiFailed)} 次`
          : today.aiJudged > 0
            ? "全部成功"
            : "今天还没有判定",
      tone: "green",
      icon: "spark",
    },
    {
      key: "pending",
      label: "待处理账号",
      value: pendingCount,
      sub: pendingCount > 0 ? "在名单里等待处置" : "名单为空",
      tone: "amber",
      icon: "flag",
    },
  ];

  return (
    <div className="metrics-panel">
      <section className="metrics-hero">
        <div className="metrics-hero-copy">
          <span className="metrics-kicker">本地统计 · 仅你可见</span>
          <h2>今日净化足迹</h2>
          <p>
            {dateFormat.format(todayDate)}{" "}
            {weekdayFormat.format(todayDate)} · 数字只保存在这台电脑
          </p>
        </div>
        <div className="metrics-hero-actions">
          <button
            className="button metrics-action"
            type="button"
            disabled={busy}
            onClick={props.onRefresh}
          >
            <Icon name="refresh" />
            刷新
          </button>
          <button
            className="button danger metrics-action"
            type="button"
            disabled={busy}
            onClick={props.onClear}
          >
            <Icon name="trash" />
            清空统计
          </button>
        </div>
      </section>

      {processed === 0 &&
      today.prefetchBatches === 0 &&
      today.aiJudged === 0 ? (
        <p className="metrics-zero">
          今天还没有净化记录。去 B 站首页或搜索页逛一圈，挡掉的广告和预取批次会自动出现在这里。
        </p>
      ) : null}

      <div className="metrics-kpis">
        {tiles.map((tile) => (
          <article className={`metrics-kpi tone-${tile.tone}`} key={tile.key}>
            <span className="metrics-kpi-icon">
              <Icon name={tile.icon} />
            </span>
            <span className="metrics-kpi-label">{tile.label}</span>
            <strong className="metrics-kpi-value">
              {numberFormat.format(tile.value)}
            </strong>
            <span className="metrics-kpi-sub">{tile.sub}</span>
          </article>
        ))}
      </div>

      <div className="metrics-grid">
        <TrendCard
          title="处理推广"
          hint="近 7 天 · 广告 + 强插 + 遮挡"
          days={metrics.recentDays}
          valueOf={(day) => processedTotal(day.metrics)}
          tone="blue"
          unit="处"
        />
        <TrendCard
          title="静默预取"
          hint="近 7 天 · 成功触发的批次"
          days={metrics.recentDays}
          valueOf={(day) => day.metrics.prefetchBatches}
          tone="violet"
          unit="批"
        />
        <BreakdownCard today={today} total={processed} />
        <TopAccountsCard accounts={metrics.topSuspicious} />
      </div>

      <p className="metrics-footnote">
        <Icon name="lock" />
        统计只保存在本机，按页面实际渲染计数；刷新页面或换标签页会重新累计。不含页面地址、视频标题或 Cookie。
      </p>
    </div>
  );
}

function TrendCard(props: {
  title: string;
  hint: string;
  days: MetricDay[];
  valueOf: (day: MetricDay) => number;
  tone: Tone;
  unit: string;
}): React.JSX.Element {
  const values = props.days.map(props.valueOf);
  const max = Math.max(1, ...values);
  const total = values.reduce((sum, value) => sum + value, 0);
  const lastIndex = props.days.length - 1;
  return (
    <section className={`metrics-card metrics-trend tone-${props.tone}`}>
      <header className="metrics-card-head">
        <div>
          <h3>{props.title}</h3>
          <p>{props.hint}</p>
        </div>
        <span className="metrics-total-pill">
          合计 {numberFormat.format(total)} {props.unit}
        </span>
      </header>
      <div
        className="metrics-bars"
        role="img"
        aria-label={`${props.title}近 7 天趋势，合计 ${total} ${props.unit}`}
      >
        {props.days.map((day, index) => {
          const value = props.valueOf(day);
          const isToday = index === lastIndex;
          return (
            <div
              className={`metrics-bar-col${isToday ? " is-today" : ""}`}
              key={day.date}
              title={`${shortDateFormat.format(localDateFromKey(day.date))}：${value} ${props.unit}`}
            >
              <span className="metrics-bar-value">
                {value > 0 ? numberFormat.format(value) : ""}
              </span>
              <div className="metrics-bar-track">
                <span
                  className="metrics-bar-fill"
                  style={{
                    height:
                      value > 0 ? `${Math.max(5, (value / max) * 100)}%` : "0%",
                  }}
                />
              </div>
              <span className="metrics-bar-label">
                {shortDateFormat.format(localDateFromKey(day.date))}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function BreakdownCard(props: {
  today: DayMetrics;
  total: number;
}): React.JSX.Element {
  const items: Array<{ key: string; label: string; value: number; tone: Tone }> =
    [
      { key: "ads", label: "商业广告", value: props.today.adsHidden, tone: "blue" },
      {
        key: "insertions",
        label: "官方强插",
        value: props.today.insertionsHidden,
        tone: "cyan",
      },
      { key: "covered", label: "遮挡", value: props.today.adsCovered, tone: "amber" },
    ];
  const visible = items.filter((item) => item.value > 0);
  const top = [...visible].sort((left, right) => right.value - left.value)[0];
  let cursor = 0;
  const stops = visible.map((item) => {
    const start = (cursor / props.total) * 100;
    cursor += item.value;
    const end = (cursor / props.total) * 100;
    return `var(--metrics-${item.tone}) ${start}% ${end}%`;
  });
  const background =
    props.total > 0
      ? `conic-gradient(from -90deg, ${stops.join(", ")})`
      : "conic-gradient(var(--metrics-line) 0 100%)";

  return (
    <section className="metrics-card metrics-breakdown-card tone-blue">
      <header className="metrics-card-head">
        <div>
          <h3>今日构成</h3>
          <p>广告、官方强插与遮挡</p>
        </div>
      </header>
      <div className="metrics-breakdown">
        <div className="metrics-donut" style={{ background }} aria-hidden="true">
          <div className="metrics-donut-center">
            <strong>{numberFormat.format(props.total)}</strong>
            <span>今日处理</span>
          </div>
        </div>
        <ul className="metrics-legend">
          {visible.length === 0 ? (
            <li className="metrics-legend-empty">还没有处理记录</li>
          ) : (
            visible.map((item) => (
              <li className={`tone-${item.tone}`} key={item.key}>
                <span className="metrics-dot" />
                <span>{item.label}</span>
                <strong>{numberFormat.format(item.value)}</strong>
              </li>
            ))
          )}
        </ul>
      </div>
      {top !== undefined ? (
        <p className="metrics-insight">
          今日以{top.label}为主，占处理量的{" "}
          {Math.round((top.value / props.total) * 100)}%。
        </p>
      ) : null}
    </section>
  );
}

function TopAccountsCard(props: {
  accounts: TopSuspiciousAccount[];
}): React.JSX.Element {
  return (
    <section className="metrics-card metrics-top">
      <header className="metrics-card-head">
        <div>
          <h3>Top 可疑账号</h3>
          <p>按最近一次 AI 判定概率排序</p>
        </div>
        <span className="metrics-total-pill">
          {props.accounts.length} / 5
        </span>
      </header>
      {props.accounts.length === 0 ? (
        <div className="metrics-empty">
          <span className="metrics-empty-icon">
            <Icon name="spark" />
          </span>
          <strong>还没有 AI 判定记录</strong>
          <span>开启 AI 后，这里会列出概率最高的账号。</span>
        </div>
      ) : (
        <ol className="metrics-top-list">
          {props.accounts.map((account, index) => {
            const tone = probabilityTone(account.probability);
            return (
              <li key={account.accountKey}>
                <span className={`metrics-rank rank-${index + 1}`}>
                  {index + 1}
                </span>
                <div className="metrics-account">
                  <strong>{account.displayName ?? `UID ${account.uid}`}</strong>
                  <span>
                    UID {account.uid} · {timeFormat.format(account.judgedAtMs)}
                  </span>
                </div>
                <span className={`metrics-prob ${tone}`}>
                  {Math.round(account.probability)}%
                </span>
                <a
                  className="metrics-link"
                  href={`https://space.bilibili.com/${account.uid}`}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`打开 ${account.displayName ?? account.uid} 的主页`}
                >
                  <Icon name="external" />
                </a>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

type IconName =
  | "shield"
  | "layers"
  | "spark"
  | "flag"
  | "lock"
  | "refresh"
  | "trash"
  | "external";

/** 内联图标：统一 24 网格、描边风格，跟随父级颜色。 */
function Icon(props: { name: IconName }): React.JSX.Element {
  const paths: Record<IconName, React.JSX.Element> = {
    shield: (
      <>
        <path d="M12 3 5 6v5c0 4.4 3 7.4 7 8 4-.6 7-3.6 7-8V6l-7-3Z" />
        <path d="m9.2 12.1 1.9 1.9 3.7-3.8" />
      </>
    ),
    layers: (
      <>
        <path d="m12 3 9 4-9 4-9-4 9-4Z" />
        <path d="m3 12 9 4 9-4" />
        <path d="m3 17 9 4 9-4" />
      </>
    ),
    spark: (
      <>
        <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
        <path d="m6.3 6.3 2.8 2.8M14.9 14.9l2.8 2.8M17.7 6.3l-2.8 2.8M9.1 14.9l-2.8 2.8" />
      </>
    ),
    flag: <path d="M5 21V4m0 0h11l-2 4 2 4H5" />,
    lock: (
      <>
        <rect x="5" y="10" width="14" height="10" rx="2.5" />
        <path d="M8.5 10V7.5a3.5 3.5 0 0 1 7 0V10" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 11a8 8 0 1 0-2.3 5.7" />
        <path d="M20 4v7h-7" />
      </>
    ),
    trash: (
      <>
        <path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13" />
        <path d="M10 11v5M14 11v5" />
      </>
    ),
    external: (
      <>
        <path d="M14 4h6v6" />
        <path d="M20 4 11 13" />
        <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
      </>
    ),
  };
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[props.name]}
    </svg>
  );
}
