// IM 设置页的纯逻辑：渠道状态怎么显示、聊天对端怎么缩写、凭据表单是否填完、失败怎么说。
import type {
  ImChannelView,
  ImChatView,
  ImCredentialField,
} from "../../../api/im";
import type { Workspace } from "../../../api/workspaces";

export interface ChannelState {
  label: string;
  tone: "live" | "warn" | "danger" | "idle" | "accent";
  motion?: "breathe" | "pulse";
}

/** 渠道的状态点：开关关着就是「已停用」，其余看网关给的状态。 */
export function channelState(c: ImChannelView): ChannelState {
  if (!c.enabled) return { label: "已停用", tone: "idle" };
  switch (c.status.state) {
    case "running":
      return { label: "已连接", tone: "live", motion: "breathe" };
    case "starting":
      return { label: "连接中", tone: "accent", motion: "pulse" };
    case "error":
      return { label: "连接失败", tone: "danger" };
    case "stopped":
      return { label: "未运行", tone: "idle" };
  }
}

/** 对端 id 是平台给的一长串，列表里只认个头尾。 */
export const shortPeer = (peerId: string): string =>
  peerId.length <= 10 ? peerId : `${peerId.slice(0, 4)}…${peerId.slice(-4)}`;

/** 聊天行的副标题：绑定的工作区与最近一条消息。 */
export const chatSub = (chat: ImChatView, rel: (iso: string) => string) =>
  `${chat.workspaceName ?? "工作区已删除"} · ${
    chat.lastInboundAt
      ? `最近消息 ${rel(chat.lastInboundAt)}`
      : "还没有发过消息"
  }`;

export type CredentialValues = Record<string, string>;

export const emptyCredentials = (
  fields: readonly ImCredentialField[],
): CredentialValues => Object.fromEntries(fields.map((f) => [f.key, ""]));

/** 每个字段都填了（去空白后非空）才能提交。 */
export const credentialsReady = (
  fields: readonly ImCredentialField[],
  values: CredentialValues,
): boolean => fields.every((f) => (values[f.key] ?? "").trim() !== "");

/** 能绑定的工作区：没归档的。 */
export const openWorkspaces = (all: readonly Workspace[]): Workspace[] =>
  all.filter((w) => !w.archived);

const FAILURE_TEXT: Record<string, string> = {
  bad_request: "输入有误，检查名称与凭据",
  not_found: "对象已经不存在，稍后刷新再试",
  unauthorized: "登录已失效，刷新页面重新登录",
  forbidden: "没有权限",
  rate_limited: "请求太频繁，稍后再试",
  network: "网络出错，请重试",
  server: "服务端出错，请重试",
};

/** 失败类型 → 一句话；`conflict` 只出现在生成配对码时（待用码已满）。 */
export const failureText = (kind: string): string =>
  kind === "conflict"
    ? "待使用的配对码已满（最多 3 个），等它们过期或被用掉再生成"
    : (FAILURE_TEXT[kind] ?? "操作失败，请重试");
