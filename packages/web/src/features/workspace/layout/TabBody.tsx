import type { CSSProperties, ReactNode } from "react";
import { isZoomable } from "../model/tabKinds";
import type { Tab } from "../model/types";
import { TabFocusProvider } from "../tabs/tabFocus";
import { TabZoomBadge, TabZoomProvider, useTabZoom } from "../tabs/tabZoom";

// 标签的内容区：撑满窗格，并给能缩放的类型接上 Ctrl+滚轮缩放（--tab-zoom 由 ui/type.css 的内容族字号乘上）。
// hidden：保活的标签切走后只藏起来（PaneBodies）。
export function TabBody({
  tab,
  label,
  hidden = false,
  children,
}: {
  tab: Tab;
  label: string;
  hidden?: boolean;
  children: ReactNode;
}) {
  const zoomable = isZoomable(tab.type);
  const { ref, scale, reset } = useTabZoom(tab.id, zoomable);
  const style =
    scale === 1 ? undefined : ({ "--tab-zoom": scale } as CSSProperties);
  return (
    <div
      ref={ref}
      className="ws-tabbody"
      role="tabpanel"
      data-tid={tab.id}
      aria-label={label}
      hidden={hidden || undefined}
      style={style}
    >
      <TabFocusProvider value={tab.id}>
        <TabZoomProvider value={scale}>{children}</TabZoomProvider>
      </TabFocusProvider>
      {zoomable && <TabZoomBadge scale={scale} onReset={reset} />}
    </div>
  );
}
