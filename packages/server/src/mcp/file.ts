// mcp.json（`<ysHome>/mcp.json`，docs/model/ys-home.md §5）：MCP 连接配置的真源，通行的 mcpServers 形状。
// 这里管读（按修改戳缓存解析结果）与写（在原文件上改一条 / 删一条，别的条目与顶层键原样保留）；
// 条目怎么校验见 conf.ts，登记库的选项与状态见 store/mcp.ts。
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { HttpError } from "../lib/http-error.js";
import { isObject } from "../lib/validate.js";
import type { McpConfig } from "../store/mcp.js";
import { connectionConf, type McpFileParsed, parseMcpFile } from "./conf.js";

const EMPTY: McpFileParsed = { broken: null, entries: [], problems: [] };

/** 写进文件的那一条：http 带上 `type`（Claude Code 等读取方要它），stdio 与各家 README 一致。 */
const fileEntry = (c: McpConfig) =>
  c.transport === "http"
    ? { type: "http", ...connectionConf(c) }
    : connectionConf(c);

export class McpFile {
  private stamp: string | null = null;
  private parsed: McpFileParsed = EMPTY;

  constructor(readonly path: string) {}

  /**
   * 当前内容的解析结果；文件没变就是同一个对象（调用方靠它判断要不要重新对账）。
   * 读取时不核对密码库：引用的条目不在，到连接时才报。
   */
  read(force = false): McpFileParsed {
    let stamp: string;
    try {
      const st = statSync(this.path);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      stamp = "none";
    }
    if (!force && stamp === this.stamp) return this.parsed;
    this.stamp = stamp;
    this.parsed =
      stamp === "none"
        ? { ...EMPTY }
        : parseMcpFile(readFileSync(this.path, "utf8"), () => true);
    return this.parsed;
  }

  /** 新增或替换一条；别的条目照旧。 */
  put(name: string, config: McpConfig): void {
    const doc = this.document();
    (doc.mcpServers as Record<string, unknown>)[name] = fileEntry(config);
    this.write(doc);
  }

  drop(name: string): void {
    const doc = this.document();
    delete (doc.mcpServers as Record<string, unknown>)[name];
    this.write(doc);
  }

  // 原文件的 JSON；不存在当空文件，读不了就拒绝，不拿新内容盖掉别人写坏了的文件。
  private document(): Record<string, unknown> {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch {
      return { mcpServers: {} };
    }
    const invalid = (why: string) =>
      new HttpError(
        "mcp_file_invalid",
        `mcp.json 现在读不了（${why}），先修好它再改：它在 ys:/mcp.json`,
        409,
      );
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (e) {
      throw invalid(e instanceof Error ? e.message : String(e));
    }
    if (!isObject(doc) || !isObject(doc.mcpServers))
      throw invalid("顶层缺 mcpServers");
    return doc;
  }

  // 写临时文件再改名，读取方不会看到写了一半的内容；文件里可能有明文凭据，只给属主读写。
  private write(doc: Record<string, unknown>): void {
    mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.stamp = null;
  }
}
