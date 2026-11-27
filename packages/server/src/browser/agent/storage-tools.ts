// 开发调试类工具 browser_storage：读写 Cookie（含 HttpOnly 与各属性）与 localStorage / sessionStorage。
// get 只读观察；set / delete / clear 走动作骨架（租约 → 高敏感站点确认 → 做事 → 审计与回放），摘要里不放值。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { CookieInput } from "../engine/types.js";
import { guarded, pageIdArg, stringArg, text, UNTRUSTED } from "./args.js";
import type { Budgeted } from "./budget.js";
import type { BrowserToolsDeps } from "./deps.js";
import type { Kit } from "./kit.js";
import {
  renderCookies,
  renderStorageWrite,
  renderStore,
  type StorageWrite,
  storageName,
} from "./storage-view.js";

/** set 的值上限（字符）。 */
const VALUE_MAX = 100_000;

const KINDS = ["cookies", "local", "session"] as const;
const OPS = ["get", "set", "delete", "clear"] as const;
const SCOPES = ["page", "all"] as const;
const SAME_SITES = ["Strict", "Lax", "None"] as const;
type SameSite = (typeof SAME_SITES)[number];
type Store = "local" | "session";

/** Cookie 的属性：只对 cookies 的 set 有意义。 */
const COOKIE_ATTRS = [
  "domain",
  "path",
  "expires",
  "httpOnly",
  "secure",
  "sameSite",
] as const;

const COOKIE_ATTRS_TEXT =
  "domain, path, expires, httpOnly, secure and sameSite only matter for set with kind=cookies";

/** 枚举参数：不传用缺省，传了必须是给定值之一。 */
function enumArg<T extends string>(
  v: unknown,
  name: string,
  values: readonly T[],
  fallback: T,
  hint: string,
): T {
  if (v === undefined) return fallback;
  if (typeof v === "string" && (values as readonly string[]).includes(v))
    return v as T;
  throw new Error(`${name} must be ${hint}`);
}

/** Cookie 属性的可选参数；类型不对就报错。 */
function cookieAttrs(
  p: Record<string, unknown>,
): Omit<CookieInput, "name" | "value"> {
  if (p.domain !== undefined && typeof p.domain !== "string")
    throw new Error("domain must be a string, e.g. example.com");
  if (p.path !== undefined && typeof p.path !== "string")
    throw new Error("path must be a string, e.g. /app");
  if (
    p.expires !== undefined &&
    (typeof p.expires !== "number" || !Number.isFinite(p.expires))
  )
    throw new Error(
      "expires must be Unix seconds (a number); for a session cookie just leave it out",
    );
  if (p.httpOnly !== undefined && typeof p.httpOnly !== "boolean")
    throw new Error("httpOnly must be a boolean");
  if (p.secure !== undefined && typeof p.secure !== "boolean")
    throw new Error("secure must be a boolean");
  if (
    p.sameSite !== undefined &&
    !(
      typeof p.sameSite === "string" &&
      (SAME_SITES as readonly string[]).includes(p.sameSite)
    )
  )
    throw new Error("sameSite must be Strict, Lax or None");
  return {
    ...(p.domain === undefined ? {} : { domain: p.domain as string }),
    ...(p.path === undefined ? {} : { path: p.path as string }),
    ...(p.expires === undefined ? {} : { expires: p.expires as number }),
    ...(p.httpOnly === undefined ? {} : { httpOnly: p.httpOnly as boolean }),
    ...(p.secure === undefined ? {} : { secure: p.secure as boolean }),
    ...(p.sameSite === undefined ? {} : { sameSite: p.sameSite as SameSite }),
  };
}

/** 开发调试类工具：browser_storage。 */
export function registerStorageTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const { confirmAction, acted } = kit;
  const deps: BrowserToolsDeps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_storage",
    label: "读写 Cookie 与 Web 存储",
    description: `Read and write cookies (including HttpOnly, Secure, SameSite, expiry and other attributes: HttpOnly cookies that page scripts cannot read are readable here) and localStorage / sessionStorage (the current origin of the main frame). kind is cookies, local or session; op defaults to get: get lists everything (with name only that one is listed, for cookies and storage keys alike), set needs name and value, delete needs name, clear wipes the whole scope. The scope of cookies defaults to page (those the current page address would send), all is every cookie in the browser of this workspace; the domain of a set defaults to the current page address. Values are returned as they are, including sensitive content such as session tokens (for development and debugging). Read IndexedDB and Cache Storage with browser_exec.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        kind: {
          type: "string",
          enum: [...KINDS],
          description:
            "cookies, local (localStorage) or session (sessionStorage)",
        },
        op: {
          type: "string",
          enum: [...OPS],
          description:
            "Default get: get reads, set writes, delete removes one, clear wipes everything",
        },
        name: {
          type: "string",
          description:
            "Optional: cookie name or storage key; with get only that one is listed, set / delete require it, clear must not have it",
        },
        value: {
          type: "string",
          maxLength: VALUE_MAX,
          description:
            "the value set writes (may be an empty string, at most 100000 characters)",
        },
        scope: {
          type: "string",
          enum: [...SCOPES],
          description:
            "Optional: only matters for get / delete / clear of cookies; default page (those the current page address would send), all is every cookie in the browser of this workspace",
        },
        domain: {
          type: "string",
          description:
            "Optional: cookie domain (only matters for set of cookies); defaults to the current page address",
        },
        path: {
          type: "string",
          description:
            "Optional: cookie path (only matters for set of cookies)",
        },
        expires: {
          type: "number",
          description:
            "Optional: expiry time (Unix seconds); default is a session cookie",
        },
        httpOnly: {
          type: "boolean",
          description: "Optional: the HttpOnly flag of the cookie",
        },
        secure: {
          type: "boolean",
          description: "Optional: the Secure flag of the cookie",
        },
        sameSite: {
          type: "string",
          enum: [...SAME_SITES],
          description: "Optional: the SameSite flag of the cookie",
        },
      },
      required: ["pageId", "kind"],
    } as never,
    async execute(_id, params) {
      const p = params as Record<string, unknown> & { pageId?: unknown };
      const pageId = pageIdArg(p.pageId);
      const kind = enumArg(
        p.kind,
        "kind",
        KINDS,
        "cookies",
        "cookies, local or session (required)",
      );
      if (p.kind === undefined)
        throw new Error("kind is required: cookies, local or session");
      const op = enumArg(p.op, "op", OPS, "get", "get, set, delete or clear");
      const scope = enumArg(
        p.scope,
        "scope",
        SCOPES,
        "page",
        "page or all; only matters for cookies",
      );
      const name =
        p.name === undefined
          ? undefined
          : stringArg(p.name, "name", "cookie name or storage key");
      const value =
        p.value === undefined
          ? undefined
          : stringArg(p.value, "value", "the value set writes");

      if (op === "set" && name === undefined)
        throw new Error(
          "set needs name: which cookie or which storage key to write",
        );
      if (op === "delete" && name === undefined)
        throw new Error(
          "delete needs name: which cookie or which storage key to remove",
        );
      if (op === "set" && value === undefined)
        throw new Error(
          "set needs value (may be an empty string): the value to write",
        );
      if (op === "clear" && name !== undefined)
        throw new Error(
          "clear wipes the whole scope and takes no name; to remove one use delete",
        );
      const store: Store | null = kind === "cookies" ? null : kind;
      // 非 cookies 的 kind 给了 Cookie 与 scope 的字段就报错，不静默忽略。
      if (store !== null) {
        const given = COOKIE_ATTRS.filter((k) => p[k] !== undefined);
        if (given.length > 0)
          throw new Error(
            `${given.join(", ")} can only be given with kind=cookies: ${COOKIE_ATTRS_TEXT}, and ${storageName(store)} has no such attributes`,
          );
        if (p.scope !== undefined)
          throw new Error(
            "scope only matters for kind=cookies: cookies are split into those of the current page and those of the whole browser, web storage has no such distinction",
          );
      }
      const cookie: CookieInput | null =
        kind === "cookies" &&
        op === "set" &&
        name !== undefined &&
        value !== undefined
          ? { name, value, ...cookieAttrs(p) }
          : null;

      return guarded(async () => {
        // get 只读：不确认、不写审计与回放。
        if (op === "get") {
          const handle = await deps.registry.use(pageId, sessionId, "observe");
          const title = (await handle.title()) || "(untitled)";
          let view: Budgeted;
          if (store !== null) {
            const out = await handle.webStorage(
              store,
              name === undefined ? { op: "get" } : { op: "get", key: name },
            );
            view = renderStore(store, out.entries, {
              title,
              origin: originOf(handle.url()),
            });
          } else {
            const all = await handle.cookies(scope);
            const shown =
              name === undefined ? all : all.filter((c) => c.name === name);
            view = renderCookies(shown, { title, url: handle.url(), scope });
          }
          if (!view.elided) return text(view.text);
          // 工具结果的文字有扩展统一遮罩，落文件的没有：这里自己遮一遍。
          const saved = await deps.saveAsset({
            sessionId,
            name: `storage-${pageId}.txt`,
            bytes: Buffer.from(deps.mask(view.full), "utf8"),
          });
          return text(`${view.text}\nFULL LIST: ${saved.marker}`);
        }

        // 写操作：过租约、问高敏感站点、做事、记审计与回放。摘要里不放值。
        const handle = await deps.registry.use(pageId, sessionId, "act");
        let summary: string;
        let write: StorageWrite;
        if (store !== null) {
          const key = name ?? "";
          summary =
            op === "set"
              ? `写入 ${storageName(store)} 键 ${key}`
              : op === "delete"
                ? `删除 ${storageName(store)} 键 ${key}`
                : `清空 ${storageName(store)}`;
          await confirmAction(handle, "browser_storage", summary);
          const out = await handle.webStorage(
            store,
            op === "set"
              ? { op: "set", key, value: value ?? "" }
              : op === "delete"
                ? { op: "delete", key }
                : { op: "clear" },
          );
          await acted("browser_storage", pageId, summary);
          write =
            op === "set"
              ? { op: "set-store", kind: store, key }
              : op === "delete"
                ? { op: "del-store", kind: store, key, changed: out.changed }
                : { op: "clear-store", kind: store, changed: out.changed };
        } else if (cookie !== null) {
          summary = `写入 cookie ${cookie.name}`;
          await confirmAction(handle, "browser_storage", summary);
          await handle.setCookie(cookie);
          await acted("browser_storage", pageId, summary);
          write = { op: "set-cookie", cookie, pageUrl: handle.url() };
        } else {
          summary =
            name === undefined
              ? `清空 cookies（${scope}）`
              : `删除 cookie ${name}`;
          await confirmAction(handle, "browser_storage", summary);
          const removed = await handle.removeCookies(scope, name);
          await acted("browser_storage", pageId, summary);
          write = {
            op: "del-cookie",
            scope,
            removed,
          };
        }
        return text(renderStorageWrite(write));
      });
    },
  });
}

/** 主 frame 的源；解析不了就原样给地址。 */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
