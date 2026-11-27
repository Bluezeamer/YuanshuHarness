// 对话标签的滚动位置（设备相关，存浏览器本地，经 useTabView）。记录带着会话 id：
// 临时标签换绑会话后标签 id 不变，对不上就不还原。
import { useMemo, useRef } from "react";
import { useTabView } from "../../workspace/tabs/useTabView";
import type { ScrollMemo } from "./scroll";

interface Rec {
  sid: string;
  top: number | null;
}

const parse = (v: unknown): Rec | null => {
  const r = v as Partial<Rec> | null;
  if (typeof r?.sid !== "string") return null;
  return {
    sid: r.sid,
    top: typeof r.top === "number" && r.top > 0 ? r.top : null,
  };
};

export function useScrollMemo(
  tabId: string,
  sessionId: string,
): Pick<ScrollMemo, "top" | "save"> {
  const { initial, save } = useTabView(tabId, parse);
  // 最新的位置：对话流在对话 / 审计视图间切换也会重挂载，要还原的是最近一次记下的，不是标签挂载时读到的
  const last = useRef(initial?.sid === sessionId ? initial.top : null);
  return useMemo(
    () => ({
      get top() {
        return last.current;
      },
      save: (top: number | null) => {
        last.current = top;
        save({ sid: sessionId, top });
      },
    }),
    [save, sessionId],
  );
}
