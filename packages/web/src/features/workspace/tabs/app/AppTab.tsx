// 应用标签：把一个内部应用的转发地址嵌进窗格，能和对话并排（apps.md §6）。
// 应用页面在自己的源（独立端口、根路径）下，与控制台跨源：碰不到界面的 DOM，也读不到会话 Cookie，所以不加 sandbox。
// static 应用在 public/、data/ 或 APP.md 变化后自动重新载入。
import { useEffect, useRef, useState } from "react";
import { Button, Dot, Empty, IconButton, Loading } from "../../../../ui";
import { ExternalIcon, RefreshIcon } from "../../../../ui/icons";
import type { TabRenderProps } from "../registry";
import { forwardBlocked, forwardUrl } from "../web/model";
import { appStatusOf } from "./status";
import { useApp } from "./useApp";

export function AppTab({ tab, active, close }: TabRenderProps) {
  const name = tab.app ?? "";
  const state = useApp(name, active);
  // 换一个 key 就是让 iframe 重新载入
  const [reload, setReload] = useState(0);
  const lastRev = useRef<string | null>(null);

  const rev = state.phase === "ready" ? state.app.rev : null;
  const kind = state.phase === "ready" ? state.app.kind : null;
  useEffect(() => {
    if (rev === null) return;
    if (
      kind === "static" &&
      lastRev.current !== null &&
      lastRev.current !== rev
    )
      setReload((n) => n + 1);
    lastRev.current = rev;
  }, [rev, kind]);

  if (state.phase === "loading") return <Loading>正在读取应用…</Loading>;
  if (state.phase === "gone")
    return (
      <Empty
        compact
        title="这个应用已经删除"
        description={`没有名为 ${name} 的应用了，可以关掉这个标签。`}
        action={<Button onClick={close}>关闭标签</Button>}
      />
    );
  if (state.phase === "error")
    return (
      <Empty
        compact
        tone="danger"
        title="读取应用失败"
        description="检查网络后重新切回这个标签。"
      />
    );

  const { app } = state;
  const blocked = forwardBlocked(window.location.protocol);
  if (blocked)
    return <Empty compact title="这里打不开应用" description={blocked} />;
  const url = forwardUrl(app, window.location);
  const status = appStatusOf(app);

  return (
    <div className="ws-app">
      <div className="ws-app-bar">
        <span className="ws-app-name t-aux" title={app.description}>
          {app.name}
        </span>
        <Dot tone={status.tone} motion={status.motion} />
        <span className="t-aux">{status.text}</span>
        <span className="ws-app-gap" />
        {app.kind === "dynamic" && (
          <span className="ws-app-hint t-aux">
            页面空白？该应用可能不允许内嵌，请在新窗口打开
          </span>
        )}
        <IconButton
          label="刷新"
          size="sm"
          icon={<RefreshIcon size={14} />}
          onClick={() => setReload((n) => n + 1)}
        />
        <Button
          size="sm"
          variant="ghost"
          icon={<ExternalIcon size={12} />}
          onClick={() => window.open(url, "_blank", "noopener")}
        >
          在新窗口打开
        </Button>
      </div>
      <iframe
        key={reload}
        className="ws-app-frame"
        title={`应用 ${app.name}`}
        src={url}
      />
    </div>
  );
}
