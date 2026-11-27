// 壳要补的外部数据：主机清单（连接列表）。工作区、会话、布局都由 features/workspace 自己的库层管。
// 连接的状态随时会变（首次连上、掉线又恢复、在设置页里改了名）：挂载时取一次，之后回到页面、联网、
// 设置页改了连接（refreshHosts）与定时轮询都重取，清单没变就不动，免得整个壳跟着重渲染。
import { useEffect, useMemo, useRef, useState } from "react";
import { type ConnectionList, listConnections } from "../../api/connections";
import { loadToken } from "../../api/http";
import type { HostInfo } from "../../features/workspace/layoutContext";
import { hostsOf } from "./hosts";

const POLL_MS = 15_000;

const reloaders = new Set<() => void>();

/** 连接登记或状态变了（设置页里的操作之后）：让壳里的主机清单马上重取 */
export const refreshHosts = (): void => {
  for (const reload of reloaders) reload();
};

export function useShellHosts(): readonly HostInfo[] {
  const [conns, setConns] = useState<ConnectionList | null>(null);
  useEffect(() => {
    let alive = true;
    let issued = 0;
    // 后发的请求先回来时，先发的那份已经过时，丢掉
    const reload = () => {
      const mine = ++issued;
      // 连接列表取失败不挡界面：保留上一份（一开始就没有时只有 Server 本机一个主机）
      listConnections(loadToken()).then(
        (c) => {
          if (alive && mine === issued) setConns(c);
        },
        () => {},
      );
    };
    const wake = () => {
      if (document.visibilityState === "visible") reload();
    };
    reload();
    reloaders.add(reload);
    const timer = setInterval(wake, POLL_MS);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => {
      alive = false;
      reloaders.delete(reload);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, []);
  const hosts = useMemo(() => hostsOf(conns), [conns]);
  // 轮询取回来的是新对象，清单本身没变就沿用旧引用
  const stable = useRef(hosts);
  if (JSON.stringify(stable.current) !== JSON.stringify(hosts))
    stable.current = hosts;
  return stable.current;
}
