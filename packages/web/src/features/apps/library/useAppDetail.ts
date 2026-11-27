import { useCallback, useEffect, useState } from "react";
import type { AppDetail } from "../../../api/apps";
import type { AppsStore } from "./store";

/** 任务与内容指纹没有推送流，靠轮询跟上。 */
const POLL_MS = 5000;

export type DetailState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; app: AppDetail };

/** 一个应用的详情（自述、挂着的任务）：切换应用时重读，之后定时静默刷新；reload 供动作之后立即重读。 */
export function useAppDetail(store: AppsStore, name: string) {
  const [state, setState] = useState<DetailState>({ phase: "loading" });
  const load = useCallback(async () => {
    const r = await store.detail(name);
    setState((s) =>
      r.ok
        ? { phase: "ready", app: r.data }
        : s.phase === "ready"
          ? s
          : { phase: "error", message: r.message },
    );
  }, [store, name]);

  useEffect(() => {
    setState({ phase: "loading" });
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  return { state, reload: load };
}
