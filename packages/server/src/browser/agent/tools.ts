// agent 看得见的浏览器工具（动作类在 act-tools.ts，资源类在 assets-tools.ts，观察类在 observe-tools.ts，检查类在 inspect-tools.ts，开发调试类在 exec-tools.ts / storage-tools.ts / emulate-tools.ts / cdp-tools.ts，接管与展示在 handoff-tools.ts）。页面归工作区、操作权与休眠都在 pages/registry，这里只做
// 「翻译模型参数 → 注册表调用 → 压缩层的快照」这一层；权限与站点授权由注入的 access / approveOpen 决定。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { denyText } from "../net/proxy.js";
import { resolveTarget, type Target } from "../net/target.js";
import type { PageView } from "../pages/types.js";
import { registerActTools } from "./act-tools.js";
import {
  DOWNLOAD_HINT,
  guarded,
  INTENT_DESCRIPTION,
  intentArg,
  pageIdArg,
  stringArg,
  text,
  UNTRUSTED,
} from "./args.js";
import { registerAssetTools } from "./assets-tools.js";
import { registerCdpTools } from "./cdp-tools.js";
import type { BrowserToolsDeps } from "./deps.js";
import { registerEmulateTools } from "./emulate-tools.js";
import { registerExecTools } from "./exec-tools.js";
import { registerHandoffTools } from "./handoff-tools.js";
import { registerInspectTools } from "./inspect-tools.js";
import { createKit } from "./kit.js";
import { registerObserveTools } from "./observe-tools.js";
import { registerRequestTools } from "./request-tools.js";
import { registerRouteTools } from "./route-tools.js";
import { registerStorageTools } from "./storage-tools.js";

/** 工具名与顺序即权限层与目录里的名单，S5 切换时用它替换旧名单。 */
export const BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_pages",
  "browser_close",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_dialog",
  "browser_move",
  "browser_scroll",
  "browser_drag",
  "browser_nav",
  "browser_upload",
  "browser_screenshot",
  "browser_console",
  "browser_assets",
  "browser_dom",
  "browser_network",
  "browser_exec",
  "browser_storage",
  "browser_request",
  "browser_route",
  "browser_emulate",
  "browser_cdp",
  "browser_handoff",
  "browser_show",
] as const;

// 一行一个页面：编号、标题、地址、状态、操作者、与本会话的关系。
function pageLine(page: PageView, sessionId: string): string {
  const flags = [
    page.state === "active" ? "active" : "sleeping",
    page.controller === "user" ? "user control" : "agent control",
    ...(page.handoffPending ? ["waiting for user handoff"] : []),
    ...(page.dialog === null ? [] : [`DIALOG: ${page.dialog.type}`]),
    ...(page.usedBy.includes(sessionId) ? ["used by this session"] : []),
  ];
  const title = page.title === "" ? "(untitled)" : page.title;
  return `${page.id} · ${title} · ${page.url} (${flags.join(", ")})`;
}

export function browserTools(
  deps: BrowserToolsDeps,
  sessionId: string,
): ExtensionFactory {
  const openNew = async (workspaceKey: string, url: string) => {
    const { page, status, deny } = await deps.registry.open({
      workspaceKey,
      actor: sessionId,
      url,
    });
    return { pageId: page.id, status, deny };
  };

  const navigate = async (pageId: string, url: string) => {
    const handle = await deps.registry.use(pageId, sessionId, "act");
    const res = await handle.goto(url);
    return { pageId, status: res.status, deny: res.deny };
  };

  // 动作类工具在 act-tools.ts，共用同一个 kit（审计、下载窗口、确认）。
  const kit = createKit(deps, sessionId);
  const { acted, authorize, content, withDownloads } = kit;

  return (pi) => {
    pi.registerTool({
      name: "browser_open",
      label: "打开网页",
      description: `Open an address in the browser and return the page content (an overview by default). target can be a URL (must include http:// or https://), an absolute file path, or host:port (a service of this workspace or one of its environments). host is a host name from list_directories, local is the host holding the home directory; a bare localhost:port is not accepted. With pageId, navigate that page; without it, open a new page. Opening an external site, or a port service that has not shown up in command output, needs user approval.${UNTRUSTED}${DOWNLOAD_HINT}`,
      parameters: {
        type: "object",
        properties: {
          target: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description:
              "A URL, an absolute file path, or host:port (host as in list_directories; local is the host holding the home directory)",
          },
          pageId: {
            type: "string",
            description:
              "Optional: navigate inside this existing page; without it a new page is opened",
          },
          intent: {
            type: "string",
            maxLength: 500,
            description: INTENT_DESCRIPTION,
          },
        },
        required: ["target"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as {
          target?: unknown;
          pageId?: unknown;
          intent?: unknown;
        };
        const raw = stringArg(
          p.target,
          "target",
          "A URL must include http:// or https://; a file needs an absolute path or host:/absolute/path; a service is written host:port (host as in list_directories; a bare localhost is not accepted)",
        );
        const pageId = p.pageId === undefined ? null : pageIdArg(p.pageId);
        const intent = intentArg(p.intent);
        return guarded(async () => {
          const target: Target = resolveTarget(raw, deps.targetOptions());

          // 目标解析阶段就被拒的地址已经抛错（TargetError 原样给模型），这里只管站点授权。
          const workspaceKey = deps.workspaceKey();
          const no = await authorize(target, raw);
          if (no !== null) return text(no);

          // 卡片里的「来源页面」：导航时是导航前的地址，新开页面时是刚开出来的地址。
          let pageUrl = pageId
            ? (deps.registry.get(pageId)?.url ?? target.url)
            : target.url;
          const { value: opened, lines } = await withDownloads(
            pageId,
            () => pageUrl,
            async () => {
              const res = pageId
                ? await navigate(pageId, target.url)
                : await openNew(workspaceKey, target.url);
              if (pageId === null)
                pageUrl = deps.registry.get(res.pageId)?.url ?? target.url;
              return res;
            },
          );
          // 新开的页面若是下载地址：goto 返回 status 为 null 且收到了下载，说明它是文件不是网页。
          // 把刚开的这个页面关掉，不给 pageId 也不要快照。
          if (pageId === null && opened.status === null && lines.length > 0) {
            await deps.registry.close(opened.pageId, { session: sessionId });
            return text(
              [
                `${target.url} is a file download, not a web page; no page was opened.`,
                ...lines,
              ].join("\n"),
            );
          }
          await acted(
            "browser_open",
            opened.pageId,
            `${pageId ? "导航到" : "打开"} ${target.url}`,
          );
          // 被网络层拒绝的那一支仍给现有的拒绝文字：页面上没有内容可以读。
          if (opened.deny !== null)
            return text(
              `Page ${opened.pageId} opened (HTTP ${opened.status ?? "no response"})\n${denyText(opened.deny)}.${lines.length === 0 ? "" : `\n${lines.join("\n")}`}`,
            );
          const handle = await deps.registry.use(
            opened.pageId,
            sessionId,
            "observe",
          );
          return text(
            await content({
              pageId: opened.pageId,
              handle,
              action: `open ${target.url}`,
              ...(intent === undefined ? {} : { intent }),
              notes: [
                `PAGE ID: ${opened.pageId} · HTTP ${opened.status ?? "none"}`,
                ...lines,
              ],
              ...(signal ? { signal } : {}),
            }),
          );
        });
      },
    });

    pi.registerTool({
      name: "browser_pages",
      label: "浏览器页面列表",
      description:
        "List all browser pages of this workspace: page id, title, address, whether it is active, who is controlling it, and whether this session has used it. Sleeping pages are listed too (using one reloads it, and unsaved content in the page is lost).",
      parameters: { type: "object", properties: {} } as never,
      async execute() {
        return guarded(async () => {
          const pages = deps.registry.list(deps.workspaceKey());
          if (pages.length === 0)
            return text(
              "This workspace has no browser pages yet; open one with browser_open.",
            );
          return text(
            pages.map((page) => pageLine(page, sessionId)).join("\n"),
          );
        });
      },
    });

    pi.registerTool({
      name: "browser_close",
      label: "关闭页面",
      description:
        "Close a browser page and delete its record. Only pages you opened or claimed, and that are not being controlled by the user, can be closed.",
      parameters: {
        type: "object",
        properties: { pageId: { type: "string", minLength: 1 } },
        required: ["pageId"],
      } as never,
      async execute(_id, params) {
        const pageId = pageIdArg((params as { pageId?: unknown }).pageId);
        return guarded(async () => {
          await deps.registry.close(pageId, { session: sessionId });
          deps.audit?.({ tool: "browser_close", pageId, summary: "关闭页面" });
          return text(`Page ${pageId} closed.`);
        });
      },
    });

    pi.registerTool({
      name: "browser_snapshot",
      label: "页面快照",
      description: `Read the page again. By default you get an overview of the page (with element ids); with intent, relevant content is extracted from the page according to it; with raw set to true you get the full raw snapshot (the fallback for when the compression or extraction misses key information such as captchas or errors). This tool always takes the full path, never skips content because the page did not change, and resets the comparison baseline of later actions. For addresses of images / videos / iframes, data-* attributes, form actions or the raw HTML, use browser_dom.${UNTRUSTED}`,
      parameters: {
        type: "object",
        properties: {
          pageId: { type: "string", minLength: 1 },
          intent: {
            type: "string",
            maxLength: 500,
            description: INTENT_DESCRIPTION,
          },
          raw: {
            type: "boolean",
            description: "true returns the full raw snapshot (fallback)",
          },
        },
        required: ["pageId"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as {
          pageId?: unknown;
          intent?: unknown;
          raw?: unknown;
        };
        const pageId = pageIdArg(p.pageId);
        const intent = intentArg(p.intent);
        return guarded(async () => {
          const handle = await deps.registry.use(pageId, sessionId, "observe");
          if (p.raw === true) {
            const raw = await handle.snapshot();
            deps.cleaner.rebase(sessionId, pageId, raw, handle.url());
            return text(`(raw snapshot, uncompressed)\n${raw}`);
          }
          return text(
            await content({
              pageId,
              handle,
              explicit: true,
              ...(intent === undefined ? {} : { intent }),
              ...(signal ? { signal } : {}),
            }),
          );
        });
      },
    });

    // 动作类：点击、输入、按键、移动、滚动、拖拽、后退 / 前进 / 刷新、上传。
    registerActTools(pi, kit);

    // 观察类：截图、读控制台。
    registerObserveTools(pi, kit);

    // 资源类：列页面资源清单、按地址存进附件区。
    registerAssetTools(pi, kit);

    // 检查类：读页面原始 DOM。
    registerInspectTools(pi, kit);

    // 开发调试类：在页面里跑脚本、读写 Cookie 与 Web 存储、以页面的身份发请求、改环境模拟、发 CDP 命令。
    registerExecTools(pi, kit);
    registerStorageTools(pi, kit);
    registerRequestTools(pi, kit);
    registerRouteTools(pi, kit);
    registerEmulateTools(pi, kit);
    registerCdpTools(pi, kit);

    // 接管与展示：browser_handoff、browser_show。
    registerHandoffTools(pi, kit);
  };
}
