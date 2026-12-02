// 工具结果里的图的 blob URL：用到的组件挂载（= 那一行展开）时才按序号取，卸载时回收。
import { useEffect, useState } from "react";
import { loadToken } from "../../../api/http";
import { toolImageBlob } from "../../../api/toolImages";

export type ToolImageSrc =
  | { status: "loading" }
  | { status: "ready"; src: string }
  | { status: "failed"; message: string };

const LOADING: ToolImageSrc = { status: "loading" };

export function useToolImageSrcs(
  sessionId: string,
  toolCallId: string,
  count: number,
): readonly ToolImageSrc[] {
  const [srcs, setSrcs] = useState<readonly ToolImageSrc[]>([]);

  useEffect(() => {
    let alive = true;
    const urls: string[] = [];
    setSrcs(Array.from({ length: count }, () => LOADING));
    for (let i = 0; i < count; i++)
      void toolImageBlob(loadToken(), sessionId, toolCallId, i).then((r) => {
        if (!alive) return;
        let next: ToolImageSrc;
        if (r.ok) {
          const src = URL.createObjectURL(r.data);
          urls.push(src);
          next = { status: "ready", src };
        } else {
          next = { status: "failed", message: r.message };
        }
        setSrcs((prev) => prev.map((s, j) => (j === i ? next : s)));
      });
    return () => {
      alive = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [sessionId, toolCallId, count]);

  return srcs;
}
