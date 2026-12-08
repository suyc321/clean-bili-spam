/**
 * 等待 `<html>` 出现。
 *
 * 内容脚本以 `document_start` 注入，Chrome 文档说明此时「其他 DOM 尚未
 * 构建」。大多数版本里 `document.documentElement` 已经存在，但这不是
 * 可以依赖的保证；一旦为空，MutationObserver 就没有可观察的根，路由
 * 监听和兜底轮询也不会挂上——启动时那次空扫描之后再也不会扫描。
 *
 * 因此这里做有限次重试，而不是一次判空就放弃。回调只在根节点出现后
 * 执行一次；超过上限（默认约 3 秒）则调用 `onGiveUp`，不无限轮询。
 */
export function waitForDocumentElement(
  read: () => HTMLElement | null,
  onReady: (root: HTMLElement) => void,
  schedule: (task: () => void, delayMs: number) => void,
  options: {
    /** 最多检查多少次（含第一次）。默认 300 次（约 3 秒）。 */
    maxAttempts?: number;
    /** 每次检查的间隔。默认 10ms。 */
    intervalMs?: number;
    /** 达到上限仍没有根节点时调用。 */
    onGiveUp?: () => void;
  } = {},
): void {
  const initial = read();
  if (initial !== null) {
    onReady(initial);
    return;
  }
  const maxAttempts = options.maxAttempts ?? 300;
  const intervalMs = options.intervalMs ?? 10;
  let attempts = 1;
  const check = (): void => {
    const root = read();
    if (root !== null) {
      onReady(root);
      return;
    }
    if (attempts >= maxAttempts) {
      options.onGiveUp?.();
      return;
    }
    attempts += 1;
    schedule(check, intervalMs);
  };
  schedule(check, intervalMs);
}
