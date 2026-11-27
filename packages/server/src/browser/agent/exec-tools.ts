// 开发调试类工具 browser_exec：在页面自己的 JS 环境里跑一段脚本，把结果取回来。
// 动作类骨架（租约 → 高敏感站点确认 → 做事 → 审计与回放），摘要里不放脚本。不带 intent、不经任何模型。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  guarded,
  pageIdArg,
  refArg,
  stringArg,
  text,
  UNTRUSTED,
} from "./args.js";
import type { BrowserToolsDeps } from "./deps.js";
import { renderExec } from "./exec-view.js";
import type { Kit } from "./kit.js";

/** 脚本长度上限（字符）。 */
const SCRIPT_MAX = 20_000;

/** 开发调试类工具：browser_exec。 */
export function registerExecTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const { confirmAction, acted } = kit;
  const deps: BrowserToolsDeps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_exec",
    label: "在页面里执行脚本",
    description: `Run a script in the JavaScript environment of the page and bring back the result, for reading page variables and state, calling page functions, reading IndexedDB, probing which framework the page uses, and changing the DOM to see the effect: everything the snapshot and browser_dom cannot reach goes through it. script is the body of an async function: you can await, and return gives the result (no return means undefined). With ref (an id from the most recent snapshot, e.g. e12, or f1e3 inside an iframe) the body gets an extra variable el, which is that element; without it there is no el. The result is serialized to JSON inside the page (indented by two spaces): functions become [Function name], DOM nodes [Element <tag#id.class>], cycles [Circular], Map and Set {"[Map]": [[k, v]...]} and {"[Set]": [v...]}, bigint 123n, and NaN / Infinity become strings. An exception thrown by the script does not fail the tool; it is reported as THREW: with name, message and the first lines of the stack. No return within 30 seconds counts as a timeout. The script can do as much as the page's own scripts (change page state, send requests, navigate), so re-read the snapshot after using it to change the page; the tool itself does not affect the comparison baseline of snapshots.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        script: {
          type: "string",
          maxLength: SCRIPT_MAX,
          description:
            "the async function body to run: you can await, return gives the result; with ref the variable el is available",
        },
        ref: {
          type: "string",
          description:
            "Optional: run on this element (an id from the most recent snapshot, e.g. e12); the body gets an extra el",
        },
      },
      required: ["pageId", "script"],
    } as never,
    async execute(_id, params) {
      const p = params as {
        pageId?: unknown;
        script?: unknown;
        ref?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const script = stringArg(
        p.script,
        "script",
        "the async function body to run, e.g. return document.title",
      );
      if (script.length > SCRIPT_MAX)
        throw new Error(
          `script allows at most ${SCRIPT_MAX} characters, now ${script.length}: split it into several runs`,
        );
      const ref = p.ref === undefined ? null : refArg(p.ref);
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        // 摘要只写长度：脚本内容可能带密码、令牌。
        const summary = `执行脚本（${script.length} 字符）`;
        await confirmAction(handle, "browser_exec", summary);
        const outcome = await handle.exec(script, ref);
        await acted("browser_exec", pageId, summary);
        // 脚本可能弹出对话框把页面卡住：这时不去读标题（会一直等），标题写固定说明。
        const title =
          handle.dialog() !== null
            ? "(page is waiting on a dialog)"
            : (await handle.title()) || "(untitled)";
        const view = renderExec(outcome, { title, url: handle.url() });
        if (!view.elided) return text(view.text);
        // 工具结果的文字有扩展统一遮罩，落文件的没有：这里自己遮一遍。
        const saved = await deps.saveAsset({
          sessionId,
          name: `exec-${pageId}.json`,
          bytes: Buffer.from(deps.mask(view.full), "utf8"),
        });
        return text(`${view.text}\nFULL RESULT: ${saved.marker}`);
      });
    },
  });
}
