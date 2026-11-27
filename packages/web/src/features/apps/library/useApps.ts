import { useEffect, useState, useSyncExternalStore } from "react";
import { type AppsStore, createAppsStore } from "./store";

/** 应用的状态靠轮询跟上：应用没有推送流。 */
const POLL_MS = 5000;

/** 页面级 store：首次挂载时加载，之后定时静默刷新。`injected` 仅测试注入。 */
export function useApps(injected?: AppsStore) {
  const [store] = useState(() => injected ?? createAppsStore());
  useEffect(() => {
    void store.load();
    const timer = setInterval(() => {
      if (!document.hidden) void store.refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [store]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { store, state };
}
