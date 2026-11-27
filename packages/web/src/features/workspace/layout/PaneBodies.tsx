// 窗格的内容区：当前标签渲染出来；保活类型（TAB_KINDS.keepAlive：画布、应用）去过一次就一直挂着，切走只是藏起来，
// 画布的视口与没存的编辑、应用 iframe 里的页面都原样还在。其余类型切走就卸载（切回是新实例），要保留的状态各自存。
import { useEffect, useState } from "react";
import { useAnchorSession, useLayoutStore } from "../layoutContext";
import { hasHost, isKeepAlive } from "../model/tabKinds";
import type { Pane, Tab } from "../model/types";
import { getTabDef, type TabRenderProps } from "../tabs/registry";
import { useCloseActions } from "../tabs/terminal/wiring";
import { TabBody } from "./TabBody";

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

export function PaneBodies({ pane }: { pane: Pane }) {
  const store = useLayoutStore();
  const { closeTab } = useCloseActions();
  const anchor = useAnchorSession();
  const activeId = (pane.tabs.find((t) => t.id === pane.active) ?? pane.tabs[0])
    ?.id;
  // 去过的保活标签；关掉、移走的标签在下一次提交后从这里清掉
  const [visited, setVisited] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setVisited((prev) => {
      const next = new Set<string>();
      for (const t of pane.tabs)
        if (isKeepAlive(t.type) && (t.id === activeId || prev.has(t.id)))
          next.add(t.id);
      return sameSet(prev, next) ? prev : next;
    });
  }, [pane.tabs, activeId]);

  const shown = pane.tabs.filter(
    (t) => t.id === activeId || (isKeepAlive(t.type) && visited.has(t.id)),
  );
  return (
    <>
      {shown.map((tab) => (
        <PaneBody
          // 按标签 id 做 key：同类型的两个标签（两个终端、两个文件管理器）必须是两个独立实例，
          // 否则切换标签只是换 props，第二个终端会复用第一个终端的连接与状态。
          key={tab.id}
          pane={pane}
          tab={tab}
          active={tab.id === activeId}
          anchor={anchor}
          patchTab={(patch) => store.patchTab(tab.id, patch)}
          patchAfx={(patch) => store.patchAfx(tab.id, patch)}
          close={() => void closeTab(pane.pid, tab.id)}
        />
      ))}
    </>
  );
}

function PaneBody({
  pane,
  tab,
  active,
  anchor,
  patchTab,
  patchAfx,
  close,
}: {
  pane: Pane;
  tab: Tab;
  active: boolean;
  anchor: string | null;
  patchTab: TabRenderProps["patchTab"];
  patchAfx: TabRenderProps["patchAfx"];
  close: TabRenderProps["close"];
}) {
  const def = getTabDef(tab.type);
  // 带主机的标签没有自己的会话，借工作区的锚点会话
  const sessionId = tab.sid ?? (hasHost(tab.type) ? anchor : null);
  return (
    <TabBody tab={tab} label={def.title(tab)} hidden={!active}>
      {def.render({
        tab,
        pane,
        sessionId,
        active,
        patchTab,
        patchAfx,
        close,
      })}
    </TabBody>
  );
}
