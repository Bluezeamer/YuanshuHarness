import { useEffect, useState } from "react";
import { type AppDetail, fetchApp } from "../../../../api/apps";
import { ApiError, loadToken } from "../../../../api/http";

/** 应用内容的变化靠轮询跟上：应用没有推送流。 */
const POLL_MS = 3000;

export type AppState =
  | { phase: "loading" }
  | { phase: "gone" }
  | { phase: "error" }
  | { phase: "ready"; app: AppDetail };

/** 读一个应用的详情并在标签当前显示时轮询；应用被删了是 gone（标签留着，提示后可以关）。 */
export function useApp(name: string, active: boolean): AppState {
  const [state, setState] = useState<AppState>({ phase: "loading" });
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const load = async () => {
      try {
        const app = await fetchApp(loadToken(), name);
        if (!stopped) setState({ phase: "ready", app });
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.status === 404)
          setState({ phase: "gone" });
        // 临时的网络失败：已经有内容就留着，下一轮再试
        else setState((s) => (s.phase === "ready" ? s : { phase: "error" }));
      }
    };
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [name, active]);
  return state;
}
