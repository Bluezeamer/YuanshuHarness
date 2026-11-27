import type { AppView } from "../../../api/apps";
import { toast } from "../../../ui";
import { forwardBlocked, forwardUrl } from "../../workspace";

/** 应用在用户浏览器里的地址；控制台是 https 访问时转发端口不能用，返回原因。 */
export function appAddress(
  app: Pick<AppView, "localPort">,
): { url: string } | { blocked: string } {
  const blocked = forwardBlocked(window.location.protocol);
  return blocked ? { blocked } : { url: forwardUrl(app, window.location) };
}

/** 在新窗口打开应用；打不开时弹出原因。 */
export function openInNewWindow(app: Pick<AppView, "localPort">): void {
  const at = appAddress(app);
  if ("blocked" in at) toast(at.blocked, { tone: "danger" });
  else window.open(at.url, "_blank", "noopener");
}
