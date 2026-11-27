// 资源类工具：列页面已加载的资源清单，或按地址把资源存进附件区。
// 只读 / 观察类（不带 intent、不记回放）；清单外的地址要过与 browser_open 同一套站点授权。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AssetResult } from "../engine/types.js";
import { resolveTarget, type Target } from "../net/target.js";
import { guarded, pageIdArg, refArg, text, UNTRUSTED } from "./args.js";
import { assetFileName } from "./assets.js";
import {
  renderAssetList,
  renderSaveResult,
  type SaveRow,
} from "./assets-view.js";
import type { Kit } from "./kit.js";

/** 一次最多保存这么多个地址。 */
const URLS_MAX = 30;
/** 不带 type 时只列这两类（搜集资料用得最多）。 */
const DEFAULT_TYPES = ["image", "media"];

/** 可选的地址数组：不是数组、有非字符串、空数组、超过上限都直接报错。 */
function urlsArg(v: unknown): string[] | null {
  if (v === undefined) return null;
  if (!Array.isArray(v)) throw new Error("urls must be an array of addresses");
  if (v.length === 0)
    throw new Error(
      "urls must not be an empty array: give at least one address to fetch resources",
    );
  if (v.length > URLS_MAX)
    throw new Error(
      `urls takes at most ${URLS_MAX} addresses at once, now ${v.length}: fetch them in several calls`,
    );
  return v.map((u, i) => {
    if (typeof u !== "string" || u === "")
      throw new Error(
        `item ${i + 1} of urls must be a non-empty string (an address)`,
      );
    return u;
  });
}

/** 可选类型串：逗号分隔，不分大小写；不传就是缺省的 image、media。 */
function typesArg(v: unknown): string[] {
  if (v === undefined) return [...DEFAULT_TYPES];
  if (typeof v !== "string")
    throw new Error("type must be comma-separated types, e.g. image,media");
  const types = v
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== "");
  if (types.length === 0) throw new Error("type must not be empty");
  return [...new Set(types)];
}

/** 资源类工具：browser_assets（清单 / 保存）。 */
export function registerAssetTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const deps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_assets",
    label: "页面资源",
    description: `Save resources of the page (images, audio and video, scripts, styles, fonts and so on) into the attachments of this session. Without urls it first lists them (read-only): the resources the page has loaded right now with their addresses, sizes and image dimensions, so placeholders and real images are easy to tell apart; with urls it saves those resources by address. Addresses can come from the listing or from browser_dom and the snapshot. Saving prefers the browser cache (no new request, same identity as the page) and only falls back to one new request from this context (also with the page's login state and the same egress); addresses outside the listing (that the page never loaded) need the same site authorization as browser_open. The listing only contains resources the page has loaded: favicon and fetch / XHR requests are not in it (use the debugging tools to see network requests); inline data: images only appear as a note and cannot be fetched by address, save them with a ref screenshot of browser_screenshot.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        urls: {
          type: "array",
          items: { type: "string", minLength: 1 },
          maxItems: URLS_MAX,
          description: `the addresses to save (relative addresses are resolved against the page address), at most ${URLS_MAX}; giving them skips the listing`,
        },
        ref: {
          type: "string",
          description:
            "Optional: only list resources referenced in the subtree of this element (a snapshot id, e.g. e12); only used when listing, ignored when urls is given",
        },
        type: {
          type: "string",
          description:
            "Optional: only these types, comma-separated (e.g. script,stylesheet), default image,media; only used when listing, ignored when urls is given",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as {
        pageId?: unknown;
        urls?: unknown;
        ref?: unknown;
        type?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const urls = urlsArg(p.urls);
      // ref 与 type 只在列清单时用：给了 urls 就不解析它们（也不报错）。
      const types = urls === null ? typesArg(p.type) : null;
      const ref = urls !== null || p.ref === undefined ? null : refArg(p.ref);
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "observe");
        const title = (await handle.title()) || "(untitled)";
        const pageUrl = handle.url();

        // 清单外地址的站点授权：解析阶段被拒的、拒签的都记成该地址的失败原因。
        const permit = async (url: string): Promise<string | null> => {
          let target: Target;
          try {
            target = resolveTarget(url, deps.targetOptions());
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
          return kit.authorize(target, url);
        };

        if (urls === null) {
          const assets = await handle.assets(ref === null ? {} : { ref });
          return text(
            renderAssetList(assets, {
              title,
              url: pageUrl,
              ...(ref === null ? {} : { ref }),
              types: types ?? [],
            }),
          );
        }

        // 页面已加载的地址：清单内免审批（清单不受 type 限制）。
        const loaded = new Set((await handle.assets()).map((a) => a.url));
        const absolute = urls.map((u) => {
          try {
            return new URL(u, pageUrl).href;
          } catch {
            return null;
          }
        });
        const failures: { url: string; reason: string }[] = [];
        const fail = (url: string, reason: string) =>
          failures.push({ url, reason });
        const allowed: string[] = [];
        for (const [i, url] of absolute.entries()) {
          const raw = urls[i] ?? "";
          if (url === null) {
            fail(raw, "the address cannot be resolved to an absolute address");
            continue;
          }
          if (!loaded.has(url)) {
            if (!/^https?:/i.test(url)) {
              fail(
                url,
                "addresses outside the listing only support http and https",
              );
              continue;
            }
            const no = await permit(url);
            if (no !== null) {
              fail(url, no);
              continue;
            }
          }
          allowed.push(url);
        }

        const rows: SaveRow[] = [];
        let requested = 0;
        const onResult = async (r: AssetResult): Promise<void> => {
          if (!r.ok) {
            rows.push({ url: r.url, ok: false, reason: r.reason });
            return;
          }
          if (r.viaRequest) requested += 1;
          const saved = await deps.saveAsset({
            sessionId,
            name: assetFileName(r.url, r.mime),
            bytes: r.bytes,
          });
          rows.push({
            url: r.url,
            ok: true,
            marker: saved.marker,
            mime: r.mime,
            size: r.bytes.length,
            viaRequest: r.viaRequest,
          });
        };
        if (allowed.length > 0)
          await handle.fetchAssets(
            allowed,
            { referer: pageUrl, maxBytes: deps.fileMaxBytes() },
            onResult,
          );
        for (const f of failures)
          rows.push({ url: f.url, ok: false, reason: f.reason });

        // 有经代理的新请求才写审计：只写 origin 的 host，不写路径与查询串。
        if (requested > 0) {
          const hosts: string[] = [];
          for (const r of rows) {
            if (!r.ok || r.viaRequest !== true) continue;
            const host = new URL(r.url).hostname;
            if (!hosts.includes(host)) hosts.push(host);
          }
          deps.audit?.({
            tool: "browser_assets",
            pageId,
            summary: `保存 ${rows.filter((r) => r.ok).length} 个资源（其中 ${requested} 个新请求：${hosts.join("、")}）`,
          });
        }
        return text(renderSaveResult(rows));
      });
    },
  });
}
