/**
 * syncStatus.ts — "正在从云端拿最新数据"的状态（2026-12-12）。
 *
 * 手机 / iPad 从后台切回来或重新打开时，页面先显示本机缓存，云端最新的要等拉取完成才换上。
 * 拉取期间顶栏的小圆点换成"同步中"，让人知道眼前这页可能还不是最新的、稍等一下再勾。
 * 所有拉取（打开时那次、Realtime、回前台、定时兜底）都用 trackSync 包起来。
 */
import { useEffect, useState } from "react";

let running = 0;
const listeners = new Set<(syncing: boolean) => void>();

function emit(): void {
  const syncing = running > 0;
  for (const listener of listeners) listener(syncing);
}

/** 把一次拉取登记为"同步中"，结束（成功或失败）后自动撤掉 */
export function trackSync<T>(work: Promise<T>): Promise<T> {
  running++;
  if (running === 1) emit();
  return work.finally(() => {
    running = Math.max(0, running - 1);
    if (running === 0) emit();
  });
}

export function isSyncing(): boolean {
  return running > 0;
}

export function subscribeSyncing(listener: (syncing: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 同步超过 delayMs 才显示（很快就完成的拉取不闪一下） */
export function useSyncing(delayMs = 400): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const update = (syncing: boolean) => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!syncing) { setVisible(false); return; }
      timer = setTimeout(() => setVisible(true), delayMs);
    };
    update(isSyncing());
    const unsubscribe = subscribeSyncing(update);
    return () => { unsubscribe(); if (timer) clearTimeout(timer); };
  }, [delayMs]);
  return visible;
}
