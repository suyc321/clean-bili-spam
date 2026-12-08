// document_start 下 <html> 可能尚未创建：等待逻辑必须重试、只回调一次、
// 超过上限后停止，而不是一次判空就永久放弃。
import { describe, expect, it, vi } from "vitest";
import { waitForDocumentElement } from "../src/content/document-ready";

describe("等待页面根节点", () => {
  it("根节点已存在时立即回调，不排程", () => {
    const root = document.createElement("div");
    const onReady = vi.fn();
    const schedule = vi.fn();

    waitForDocumentElement(() => root, onReady, schedule);

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(root);
    expect(schedule).not.toHaveBeenCalled();
  });

  it("根节点稍后出现时重试，并且只回调一次", () => {
    const root = document.createElement("div");
    const tasks: (() => void)[] = [];
    const onReady = vi.fn();
    let reads = 0;

    waitForDocumentElement(
      () => {
        reads += 1;
        return reads >= 3 ? root : null;
      },
      onReady,
      (task) => {
        tasks.push(task);
      },
      { maxAttempts: 10, intervalMs: 10 },
    );

    expect(tasks).toHaveLength(1);
    tasks.shift()!();
    expect(onReady).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);

    tasks.shift()!();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(root);
    expect(tasks).toHaveLength(0);
  });

  it("超过上限后放弃，不无限轮询", () => {
    const tasks: (() => void)[] = [];
    const onGiveUp = vi.fn();

    waitForDocumentElement(
      () => null,
      vi.fn(),
      (task) => {
        tasks.push(task);
      },
      { maxAttempts: 2, intervalMs: 1, onGiveUp },
    );

    expect(tasks).toHaveLength(1);
    tasks.shift()!();
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);

    tasks.shift()!();
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(tasks).toHaveLength(0);
  });
});
