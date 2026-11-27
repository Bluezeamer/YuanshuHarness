// MCP 与 ys 的接线（docs/model/ys-home.md §5）：agent 写 /mcp.json 之前当场校验，不合规整次写入报错、
// 不落盘；写完对账进登记库，再交给运行时在后台检测改动的条目；/mcp.status.json 是合成的状态文件。
import type { YsHooks } from "../env/ys-env.js";
import type { McpStore, McpSync } from "../store/mcp.js";
import { parseMcpFile } from "./conf.js";

export function ysMcpHooks(o: {
  store: McpStore;
  /** 密码库里是否有这个条目：引用了不存在的，这次写入就失败。 */
  secretExists: (id: string) => boolean;
  /** 状态文件的内容。 */
  status: () => string;
  /** 对账之后的变化；检测在后台做，这里不等。 */
  synced: (r: McpSync) => void;
}): YsHooks {
  return {
    files: { "mcp.status.json": o.status },
    checked: (p) => p === "/mcp.json",
    check: (p, data) => {
      if (p !== "/mcp.json") return null;
      const r = parseMcpFile(data.toString(), o.secretExists);
      if (r.broken !== null) return `Invalid mcp.json: ${r.broken}`;
      return r.problems.length > 0
        ? `Invalid mcp.json: ${r.problems.map((x) => `${x.name}: ${x.messages.join("; ")}`).join(" | ")}`
        : null;
    },
    onChange: (c) => {
      if (c.path === "/mcp.json" || c.to === "/mcp.json")
        o.synced(o.store.sync(true));
    },
  };
}
