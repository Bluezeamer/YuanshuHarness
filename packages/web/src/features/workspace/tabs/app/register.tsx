import { BlocksIcon } from "../../../../ui/icons";
import { registerTab, tabTypeLabel } from "../registry";
import { AppTab } from "./AppTab";

/** 把 app 标签注册进标签注册表；应用启动时调用一次 */
export function registerAppTab(): void {
  registerTab("app", {
    icon: <BlocksIcon size={11} />,
    title: (tab) => tab.app || tabTypeLabel("app"),
    tip: (tab) => `${tabTypeLabel("app")} · ${tab.app ?? ""}`,
    render: (props) => <AppTab {...props} />,
  });
}
