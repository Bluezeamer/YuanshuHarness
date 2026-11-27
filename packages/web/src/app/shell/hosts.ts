import type { ConnectionList } from "../../api/connections";
import type { HostInfo } from "../../features/workspace/layoutContext";

// 主机 id 约定：布局模型里 Server 本机叫 "server"，其余主机用连接 id；
// 服务端的环境 id 里 Server 本机叫 "local"（与连接 id 同一命名空间）。壳是两套 id 的唯一翻译处。
export const SERVER_HOST = "server";
export const LOCAL_ENV = "local";

export const hostIdOf = (environmentId: string | null | undefined): string =>
  !environmentId || environmentId === LOCAL_ENV ? SERVER_HOST : environmentId;

export const environmentIdOf = (hostId: string): string =>
  hostId === SERVER_HOST ? LOCAL_ENV : hostId;

/** 环境 id 在界面上的主机名（连接名；Server 本机是它的标签）；不认识的原样给 */
export const hostLabelOf = (
  hosts: readonly HostInfo[],
  environmentId: string,
): string =>
  hosts.find((h) => h.id === hostIdOf(environmentId))?.name ?? environmentId;

/**
 * 主机清单：Server 本机加上所有登记过的连接。没激活的带 inactive——它们不能开文件 / 终端标签，
 * 但名字照样要认得：工作区、窗格、对话页脚引用着的主机断线、或还没等到清单刷新时，不能退回显示一串 id。
 */
export function hostsOf(list: ConnectionList | null): HostInfo[] {
  const server: HostInfo = {
    id: SERVER_HOST,
    name: list?.server.label || SERVER_HOST,
  };
  const rest = (list?.connections ?? []).map(
    (c): HostInfo =>
      c.status === "active"
        ? { id: c.id, name: c.label }
        : { id: c.id, name: c.label, inactive: true },
  );
  return [server, ...rest];
}
