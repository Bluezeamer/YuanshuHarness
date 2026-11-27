// 检查类工具：读页面原始 DOM、看页面发出的网络请求，给快照查漏补缺。确定性读取、不经任何模型，因此不带 intent，也不写审计与回放。
// 以后的只读检查类工具（样式表一类）也放这里。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { DomTarget } from "../engine/types.js";
import {
  guarded,
  intArg,
  pageIdArg,
  refArg,
  stringArg,
  text,
  UNTRUSTED,
} from "./args.js";
import { presentBody } from "./body.js";
import type { BrowserToolsDeps } from "./deps.js";
import { renderDom } from "./dom-view.js";
import type { Kit } from "./kit.js";
import {
  filterNetwork,
  type NetworkFilters,
  renderBody,
  renderNetwork,
  renderRequest,
} from "./network-view.js";

/** 检查类工具：读页面原始 DOM、看页面发出的网络请求。 */
export function registerInspectTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const deps: BrowserToolsDeps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_dom",
    label: "读取页面 DOM",
    description: `Read the raw DOM of the page (the original HTML), for what the snapshot cannot give you: addresses of images / videos / audio / iframes, data-* attributes (the real address of lazy loading is often here), form actions, <area> hot spots, the download attribute, hidden elements. The snapshot is good for navigating and acting (roles, names, states, link addresses); this tool fills in the gaps. Give either selector (CSS; pierces open shadow DOM and is tried inside every iframe) or ref (a snapshot id, for the subtree of that element); with neither you get the whole document (usually large, saved as an attachment to analyse with the file and search tools). One line per element with all its attributes, indentation shows nesting; attribute values longer than 300 characters and data: addresses are cut short or described instead. Values starting with @ are computed by the browser: @box is the viewport box (usable directly as the x, y of browser_click / browser_move), @natural is the natural size of an image (1×1 or 0×0 is usually a placeholder), @src is the address actually in effect. Script bodies, style bodies, the inside of svg and template content only get a length note, comments are dropped, and iframe content is not followed. Does not affect the comparison baseline of snapshots.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        selector: {
          type: "string",
          maxLength: 500,
          description:
            "Optional: a CSS selector, e.g. img, a[download] (either this or ref)",
        },
        ref: {
          type: "string",
          description:
            "Optional: look at the subtree of this element (an id from the most recent snapshot, e.g. e12)",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as {
        pageId?: unknown;
        selector?: unknown;
        ref?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const raw = p.selector === undefined ? null : p.selector;
      if (raw !== null && (typeof raw !== "string" || raw.trim() === ""))
        throw new Error("selector must be a non-empty CSS selector string");
      const selector: string | null = raw;
      const ref = p.ref === undefined ? null : refArg(p.ref);
      if (selector !== null && ref !== null)
        throw new Error(
          "Only one of selector and ref can be given: give selector to look for a class of elements, ref to look at the subtree of a snapshot element",
        );
      const target: DomTarget =
        selector !== null ? { selector } : ref !== null ? { ref } : null;
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "observe");
        const capture = await handle.dom(target);
        const view = renderDom(capture, {
          title: (await handle.title()) || "(untitled)",
          url: handle.url(),
          target,
        });
        if (!view.elided) return text(view.text);
        // 工具结果的文字有扩展统一遮罩，落文件的没有：这里自己遮一遍。
        const saved = await deps.saveAsset({
          sessionId,
          name: `dom-${pageId}.txt`,
          bytes: Buffer.from(deps.mask(view.full), "utf8"),
        });
        return text(`${view.text}\nFULL DOM: ${saved.marker}`);
      });
    },
  });

  pi.registerTool({
    name: "browser_network",
    label: "页面网络请求",
    description: `See which network requests this page has issued (read-only observation; no request is sent or modified). Use it to see what the page loaded after scrolling / clicking (lazy images, media, API calls), which requests failed or returned 4xx / 5xx, and which API the page talks to behind the scenes. Only the latest 500 requests per page are kept, in ascending start order, each with an id. Filter by type (xhr / fetch / image / media / document / script / stylesheet / font / websocket / other), url (substring), failed (only failures and 4xx / 5xx), and after (the last id from the previous result header, only newer requests); give id for the details of one request (full request and response headers), or id plus body (request / response) to fetch the request or response body (text is previewed inline, oversized and binary bodies are saved as attachments). When there is a lot of content the full text is saved to the attachments of this session.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        type: {
          type: "string",
          description:
            "Optional: only this resource type, e.g. xhr, fetch, image, media, document, script, stylesheet, font, websocket, other",
        },
        url: {
          type: "string",
          maxLength: 300,
          description:
            "Optional: only requests whose address contains this text (case-insensitive)",
        },
        failed: {
          type: "boolean",
          description:
            "true keeps only failed requests and those returning 4xx / 5xx",
        },
        after: {
          type: "integer",
          minimum: 0,
          description:
            "Optional: only requests with a greater id (pass the last id from the previous result header)",
        },
        id: {
          type: "integer",
          minimum: 1,
          description:
            "Optional: the details of this request (the other filters are ignored)",
        },
        body: {
          type: "string",
          enum: ["request", "response"],
          description:
            "Optional: fetch the request or response body of this request (give it together with id)",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as {
        pageId?: unknown;
        type?: unknown;
        url?: unknown;
        failed?: unknown;
        after?: unknown;
        id?: unknown;
        body?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      if (p.body !== undefined && p.body !== "request" && p.body !== "response")
        throw new Error(
          "body must be request or response: give request for the request body, response for the response body",
        );
      const which: "request" | "response" | undefined =
        p.body === undefined ? undefined : p.body;
      const id = intArg(p.id, "id", 1);
      if (which !== undefined && id === undefined)
        throw new Error(
          "body must be given together with id: find the request id in the list first",
        );
      const type =
        p.type === undefined
          ? undefined
          : stringArg(p.type, "type", "e.g. xhr, image, document");
      const url =
        p.url === undefined
          ? undefined
          : stringArg(p.url, "url", "an address fragment to match, e.g. api");
      if (p.failed !== undefined && typeof p.failed !== "boolean")
        throw new Error(
          "failed must be a boolean: true keeps only failed requests and those returning 4xx / 5xx",
        );
      const failed = p.failed === true ? true : undefined;
      const after = intArg(p.after, "after", 0);
      const filters: NetworkFilters = {
        ...(type === undefined ? {} : { type }),
        ...(url === undefined ? {} : { url }),
        ...(failed === undefined ? {} : { failed }),
        ...(after === undefined ? {} : { after }),
      };
      return guarded(async () => {
        // 不碰页面线程：对话框挂着时照常能读。
        const handle = await deps.registry.use(pageId, sessionId, "observe", {
          allowDialog: true,
        });
        const title = (await handle.title()) || "(untitled)";
        const where = { title, url: handle.url() };
        if (id !== undefined) {
          if (which !== undefined) {
            const content = await handle.networkBody(id, which);
            if (content === null)
              throw new Error(
                `There is no request with id ${id}: it may have been pushed out of the buffer (only the latest 500 per page are kept)`,
              );
            if (!content.ok) throw new Error(content.reason);
            const info = await presentBody(deps, sessionId, {
              bytes: content.bytes,
              mime: content.mime,
              name: `network-${pageId}-${id}-${which}`,
            });
            return text(
              renderBody({ ...info, id, which, mime: content.mime }, where),
            );
          }
          const detail = await handle.networkDetail(id);
          if (detail === null)
            throw new Error(
              `There is no request with id ${id}: it may have been pushed out of the buffer (only the latest 500 per page are kept)`,
            );
          return text(renderRequest(detail, where));
        }
        const entries = handle.network();
        const view = renderNetwork(filterNetwork(entries, filters), {
          ...where,
          total: entries.length,
          lastId: entries.at(-1)?.id ?? 0,
          evicted: handle.networkEvicted(),
          filters,
        });
        if (!view.elided) return text(view.text);
        // 工具结果的文字有扩展统一遮罩，落文件的没有：这里自己遮一遍。
        const saved = await deps.saveAsset({
          sessionId,
          name: `network-${pageId}.txt`,
          bytes: Buffer.from(deps.mask(view.full), "utf8"),
        });
        return text(`${view.text}\nFULL LOG: ${saved.marker}`);
      });
    },
  });
}
