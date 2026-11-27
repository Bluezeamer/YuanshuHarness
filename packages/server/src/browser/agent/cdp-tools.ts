// 开发调试类工具 browser_cdp：直接向页面的 Chrome DevTools Protocol 发一条命令。
// 其它调试工具覆盖不到的东西（性能追踪、堆快照、覆盖率、证书信息、设备尺寸模拟）都从这里走。
// 动作类骨架（租约 → 高敏感站点确认 → 做事 → 审计与回放），摘要里只放方法名、不放 params。不带 intent、不经任何模型。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { guarded, pageIdArg, stringArg, text, UNTRUSTED } from "./args.js";
import { renderCdp } from "./cdp-view.js";
import type { BrowserToolsDeps } from "./deps.js";
import type { Kit } from "./kit.js";

/** method 的长度上限与形状：Domain.method。 */
const METHOD_MAX = 100;
const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;
/** params 序列化后的长度上限（字符）。 */
const PARAMS_MAX = 100_000;
/** 一条命令最多等多久。 */
const CDP_TIMEOUT_MS = 30_000;

const NO_RETURN = (method: string) =>
  new Error(
    `CDP command ${method} did not return within ${CDP_TIMEOUT_MS / 1000} seconds`,
  );

/** 开发调试类工具：browser_cdp。 */
export function registerCdpTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const { confirmAction, acted } = kit;
  const deps: BrowserToolsDeps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_cdp",
    label: "发送 CDP 命令",
    description: `Send one command directly to the Chrome DevTools Protocol of this page and bring back the result; it is the escape hatch when the other debugging tools do not cover something: performance traces, heap snapshots, coverage, certificate and security state, device size emulation (Emulation.setDeviceMetricsOverride) and so on. method is written Domain.method, e.g. Network.getCookies; params is the parameter object of the command. It only sends commands and receives no events (subscribe inside the page yourself to get events). Some commands need Domain.enable first. It can do as much as DevTools: it can change page and browser state and may conflict with how this system uses the page (for example after Emulation.setDeviceMetricsOverride click coordinates drift and the viewport is no longer the fixed 1280×800), so close and reopen the page when something goes wrong. No return within 30 seconds counts as a timeout.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        method: {
          type: "string",
          maxLength: METHOD_MAX,
          description: "Domain.method, e.g. Network.getCookies",
        },
        params: {
          type: "object",
          description: "Optional: the parameter object of the command",
        },
      },
      required: ["pageId", "method"],
    } as never,
    async execute(_id, params) {
      const p = params as {
        pageId?: unknown;
        method?: unknown;
        params?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const method = stringArg(
        p.method,
        "method",
        "in the form Domain.method, e.g. Network.getCookies",
      );
      if (!METHOD_PATTERN.test(method))
        throw new Error(
          "method must be written Domain.method, e.g. Network.getCookies",
        );
      if (method.length > METHOD_MAX)
        throw new Error(
          `method allows at most ${METHOD_MAX} characters, now ${method.length}`,
        );
      if (
        p.params !== undefined &&
        (typeof p.params !== "object" ||
          p.params === null ||
          Array.isArray(p.params))
      )
        throw new Error(
          'params must be an object, e.g. {"url": "https://x.test"}',
        );
      const command = p.params as Record<string, unknown> | undefined;
      if (command !== undefined) {
        const size = JSON.stringify(command).length;
        if (size > PARAMS_MAX)
          throw new Error(
            `params allows at most ${PARAMS_MAX} characters after serialization, now ${size}: split it into several commands`,
          );
      }

      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        // 摘要只写方法名：params 里可能有令牌与要写进页面的内容。
        const summary = `发送 CDP 命令 ${method}`;
        await confirmAction(handle, "browser_cdp", summary);
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, fail) => {
          timer = setTimeout(() => fail(NO_RETURN(method)), CDP_TIMEOUT_MS);
          timer.unref();
        });
        let result: unknown;
        try {
          result = await Promise.race([handle.cdp(method, command), timeout]);
        } finally {
          clearTimeout(timer);
        }
        await acted("browser_cdp", pageId, `CDP ${method}`);
        const json = JSON.stringify(result ?? {}, null, 2);
        const view = renderCdp(json, {
          method,
          title: (await handle.title()) || "(untitled)",
          url: handle.url(),
        });
        if (!view.elided) return text(view.text);
        // 工具结果的文字有扩展统一遮罩，落文件的没有：这里自己遮一遍。
        const saved = await deps.saveAsset({
          sessionId,
          name: `cdp-${pageId}.json`,
          bytes: Buffer.from(deps.mask(view.full), "utf8"),
        });
        return text(`${view.text}\nFULL RESULT: ${saved.marker}`);
      });
    },
  });
}
