import path from "node:path";
import { McpFile } from "../../src/mcp/file.js";
import type { Db } from "../../src/store/db.js";
import { McpStore } from "../../src/store/mcp.js";
import { makeTmpDir } from "./tmp-registry.js";

/** 连接配置落在临时目录里的 mcp.json 的登记库。 */
export const testMcpStore = (db: Db): McpStore =>
  new McpStore(
    db,
    new McpFile(path.join(makeTmpDir("yuanshu-mcp-"), "mcp.json")),
  );
