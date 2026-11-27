import "./workspace.css";
import "./workspace.pane.css";

export { beginDrag, endDrag } from "./layout/drag";
export { appStatusOf } from "./tabs/app/status";
export type { TabDef, TabRenderProps } from "./tabs/registry";
export { getTabDef, registerTab } from "./tabs/registry";
export { sweepStaleTabViews } from "./tabs/tabView";
export { registerTerminalTab } from "./tabs/terminal/wiring";
export { forwardBlocked, forwardUrl } from "./tabs/web/model";
export { WorkspacePage } from "./WorkspacePage";
