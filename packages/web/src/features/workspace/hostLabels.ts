// 主机在界面上的叫法，与模型侧一致（server 的 session/address.ts 的 hostLabel）：
// 工作区主目录所在的主机叫 local；Server 机器不是它时叫 server；其余是连接名。
import type { HostInfo } from "./layoutContext";

export const LOCAL_HOST_LABEL = "local";

/** hosts 里的 name 是连接名（Server 机器是 server）；primary 是工作区主目录所在的主机 id。 */
export const labelHosts = (
  hosts: readonly HostInfo[],
  primary: string | undefined,
): HostInfo[] =>
  hosts.map((h) => ({
    id: h.id,
    name: h.id === primary ? LOCAL_HOST_LABEL : h.name,
  }));
