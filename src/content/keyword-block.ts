/**
 * 关键词屏蔽：标题或 UP 主昵称命中用户规则的卡片，直接从页面隐藏。
 *
 * 纯本地，不发请求，也不依赖 AI。规则写法（每行一条）：
 * - 普通文字：包含即命中，不分大小写，全角半角视为相同；
 * - `/正则/flags`：按正则匹配，缺省 flags 为 `i`；写错的正则忽略；
 * - 空行和 `#` 开头的行忽略，可当注释。
 *
 * 隐藏方式：在卡片所在的网格/列表槽位上打 `data-kcf-keyword-hidden`，由一条
 * 注入的样式表 `display: none`。不用 inline style，是因为广告逻辑会对非广告
 * 槽位执行 `setCardHidden(slot, false)`，两边共用 inline style 会互相恢复。
 * 隐藏槽位而不是卡片内层：内层隐藏后外层网格项还占着一格，会留下空位。
 *
 * 各页面卡片结构来自 2026-12-19 对真实页面的抓取：
 * - 首页：`.feed-card > .bili-feed-card > .bili-video-card`，网格项是 `.feed-card`；
 *   滚动加载的批次直接是 `.bili-feed-card`；
 * - 搜索页：`.video-list > .col_3 > .bili-video-card`，网格项是 `.col_3`；
 * - 播放页右侧推荐：`.video-page-card-small` 本身就是列表项；
 * - 热门页：`ul.card-list > .video-card`。
 * UP 主主页不处理：用户主动打开某个 UP 的主页，看到的都是这个 UP 的投稿。
 */

/** 打在被隐藏槽位上的标记属性。 */
export const KEYWORD_HIDDEN_ATTR = "data-kcf-keyword-hidden";
/** 注入样式表的 id。 */
export const KEYWORD_STYLE_ID = "kcf-keyword-block-style";

const KEYWORD_CSS = `[${KEYWORD_HIDDEN_ATTR}] { display: none !important; }`;

/** 一条解析后的规则；`source` 是用户写的原文，用于调试与提示。 */
export interface KeywordRule {
  source: string;
  test(text: string): boolean;
}

/** 统一全角半角与大小写，让「ＡＢＣ」「abc」「ABC」互相命中。 */
function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** `/正则/flags` 形式；flags 只接受 JS 合法字符，由 RegExp 构造再校验。 */
const REGEX_RULE = /^\/(.+)\/([a-z]*)$/u;

/**
 * 解析用户写的规则文本。写错的正则直接跳过，不影响其他规则。
 */
export function parseKeywordRules(text: string): KeywordRule[] {
  const rules: KeywordRule[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const regexMatch = REGEX_RULE.exec(line);
    if (regexMatch !== null) {
      const [, pattern = "", flags = ""] = regexMatch;
      try {
        const regex = new RegExp(pattern, flags === "" ? "iu" : flags.replace(/[gy]/gu, ""));
        rules.push({ source: line, test: (value) => regex.test(value) });
      } catch {
        // 写错的正则忽略。
      }
      continue;
    }
    const needle = normalizeText(line);
    rules.push({
      source: line,
      test: (value) => normalizeText(value).includes(needle),
    });
  }
  return rules;
}

/** 返回第一条命中的规则；都不命中返回 undefined。 */
export function findKeywordHit(
  rules: readonly KeywordRule[],
  texts: ReadonlyArray<string | undefined>,
): KeywordRule | undefined {
  const values = texts.filter(
    (value): value is string => value !== undefined && value.trim() !== "",
  );
  if (values.length === 0) {
    return undefined;
  }
  return rules.find((rule) => values.some((value) => rule.test(value)));
}

/** 一类卡片：怎么找、隐藏哪一层、标题和昵称从哪读。 */
interface KeywordCardKind {
  selector: string;
  appliesTo(url: URL): boolean;
  slotOf(card: HTMLElement): HTMLElement;
  titleOf(card: HTMLElement): string | undefined;
  ownerOf(card: HTMLElement): string | undefined;
}

/** 读元素的 title 属性，没有再读文本。 */
function readText(root: HTMLElement, selector: string): string | undefined {
  const element = root.querySelector<HTMLElement>(selector);
  if (element === null) {
    return undefined;
  }
  const value = element.getAttribute("title") ?? element.textContent ?? "";
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

const CARD_KINDS: readonly KeywordCardKind[] = [
  {
    // 首页推荐流、搜索结果的通用视频卡。
    selector: ".bili-video-card",
    appliesTo: (url) =>
      url.hostname === "search.bilibili.com" ||
      (url.hostname === "www.bilibili.com" &&
        (url.pathname === "/" || url.pathname === "/index.html")),
    slotOf: (card) =>
      card.closest<HTMLElement>(".feed-card") ??
      card.closest<HTMLElement>(".bili-feed-card") ??
      card.closest<HTMLElement>(".video-list > *") ??
      card,
    titleOf: (card) => readText(card, ".bili-video-card__info--tit"),
    ownerOf: (card) => readText(card, ".bili-video-card__info--author"),
  },
  {
    // 播放页右侧推荐列。
    selector: ".video-page-card-small",
    appliesTo: (url) =>
      url.hostname === "www.bilibili.com" && url.pathname.startsWith("/video/"),
    slotOf: (card) => card,
    titleOf: (card) => readText(card, ".info .title"),
    ownerOf: (card) => readText(card, ".upname .name"),
  },
  {
    // 热门页（综合热门 / 每周必看等共用的卡片列表）。
    selector: ".video-card",
    appliesTo: (url) =>
      url.hostname === "www.bilibili.com" &&
      url.pathname.startsWith("/v/popular"),
    slotOf: (card) => card,
    titleOf: (card) => readText(card, ".video-name"),
    ownerOf: (card) => readText(card, ".up-name"),
  },
];

/** 收集 root 自身及后代中匹配的卡片。 */
function collectCards(root: ParentNode, selector: string): HTMLElement[] {
  const cards: HTMLElement[] = [];
  if (root instanceof HTMLElement && root.matches(selector)) {
    cards.push(root);
  }
  cards.push(...root.querySelectorAll<HTMLElement>(selector));
  return cards;
}

/** 卡片所在槽位是否已被关键词隐藏（内容脚本据此跳过入库与 AI 判定）。 */
export function isKeywordHidden(element: HTMLElement): boolean {
  return element.closest(`[${KEYWORD_HIDDEN_ATTR}]`) !== null;
}

/** 本页适用的卡片选择器（监听新增节点时用来向上找卡片）。 */
export const KEYWORD_CARD_SELECTOR = CARD_KINDS.map((kind) => kind.selector).join(", ");

/**
 * 按规则同步 root 范围内卡片的隐藏状态。
 *
 * 槽位被 B 站复用成别的视频、不再命中时会恢复显示；规则清空时恢复全部。
 *
 * @returns 本次新隐藏的卡片数
 */
export function syncKeywordBlock(
  root: ParentNode,
  rules: readonly KeywordRule[],
  url: URL,
  doc: Document = root instanceof Document ? root : (root.ownerDocument ?? document),
): number {
  syncKeywordStyle(doc, rules.length > 0);
  if (rules.length === 0) {
    for (const slot of doc.querySelectorAll(`[${KEYWORD_HIDDEN_ATTR}]`)) {
      slot.removeAttribute(KEYWORD_HIDDEN_ATTR);
    }
    return 0;
  }
  let newlyHidden = 0;
  for (const kind of CARD_KINDS) {
    if (!kind.appliesTo(url)) {
      continue;
    }
    for (const card of collectCards(root, kind.selector)) {
      const slot = kind.slotOf(card);
      const hit = findKeywordHit(rules, [kind.titleOf(card), kind.ownerOf(card)]);
      if (hit !== undefined) {
        if (!slot.hasAttribute(KEYWORD_HIDDEN_ATTR)) {
          newlyHidden += 1;
        }
        slot.setAttribute(KEYWORD_HIDDEN_ATTR, hit.source.slice(0, 100));
      } else {
        slot.removeAttribute(KEYWORD_HIDDEN_ATTR);
      }
    }
  }
  return newlyHidden;
}

/** 需要时注入隐藏样式，不需要时移除。幂等。 */
function syncKeywordStyle(doc: Document, enabled: boolean): void {
  const existing = doc.getElementById(KEYWORD_STYLE_ID);
  if (!enabled) {
    existing?.remove();
    return;
  }
  if (existing !== null || doc.documentElement === null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = KEYWORD_STYLE_ID;
  style.textContent = KEYWORD_CSS;
  doc.documentElement.append(style);
}
