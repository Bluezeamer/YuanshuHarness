// 开发调试类工具 browser_route：拦截并改写页面发出的网络请求（屏蔽、造假响应、改请求、改真实响应）。
// 规则挂在单个页面上、不持久化；add / remove / clear 走动作骨架（站点授权 → 高敏感站点确认 → 做事 → 审计）。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { RouteAction, RouteRule } from "../engine/types.js";
import { resolveTarget } from "../net/target.js";
import {
  guarded,
  intArg,
  pageIdArg,
  stringArg,
  text,
  UNTRUSTED,
} from "./args.js";
import type { BrowserToolsDeps } from "./deps.js";
import type { Kit } from "./kit.js";
import { renderRoutes, routeSummary } from "./route-view.js";

const PATTERN_MAX = 500;
const BODY_MAX = 200_000;
/** replace 最多几项，每项的 find / with 各多长。 */
const REPLACE_MAX = 20;
const PIECE_MAX = 10_000;
/** 与引擎的 DELAY_MAX_MS 一致（引擎也会再校验一次）。 */
const DELAY_MAX_MS = 10_000;

const OPS = ["add", "list", "remove", "clear"] as const;
type Op = (typeof OPS)[number];
const ACTIONS = ["block", "mock", "modify", "patch"] as const;
type ActionKind = (typeof ACTIONS)[number];

/** add 认的全部参数：其余 op 给了就报错（不静默忽略）。 */
const ADD_PARAMS = [
  "pattern",
  "action",
  "method",
  "type",
  "delayMs",
  "error",
  "status",
  "headers",
  "body",
  "url",
  "modifyMethod",
  "replace",
] as const;

/** 每种动作自己的参数：别处给的就是错，报错时按这里说明它归谁。 */
const OWNER: Record<string, string> = {
  error: "error is only for block (Playwright errorCode)",
  status: "status is only for mock and patch",
  headers: "headers is only for mock, modify and patch",
  body: "body is only for mock (the response body to fake) and modify (the request body to rewrite)",
  url: "url is only for modify (redirect the request to another address)",
  modifyMethod: "modifyMethod is only for modify (rewrite the request method)",
  replace:
    "replace is only for patch (literal replacement in the real response body)",
};

const ALLOWED: Record<ActionKind, ReadonlySet<string>> = {
  block: new Set(["error"]),
  mock: new Set(["status", "headers", "body"]),
  modify: new Set(["url", "modifyMethod", "body", "headers"]),
  patch: new Set(["status", "headers", "replace"]),
};

function opArg(v: unknown): Op {
  if (v === undefined) return "list";
  if (typeof v === "string" && (OPS as readonly string[]).includes(v))
    return v as Op;
  throw new Error(`op must be one of ${OPS.join(", ")}, default list`);
}

function actionArg(v: unknown): ActionKind {
  if (v === undefined)
    throw new Error(`add needs action: one of ${ACTIONS.join(", ")}`);
  if (typeof v === "string" && (ACTIONS as readonly string[]).includes(v))
    return v as ActionKind;
  throw new Error(`action must be one of ${ACTIONS.join(", ")}`);
}

function patternArg(v: unknown): string {
  const raw = stringArg(
    v,
    "pattern",
    "the address glob to intercept, e.g. **/api/**",
  );
  if (raw === "")
    throw new Error(
      "pattern must not be empty: write the address glob to intercept, e.g. **/api/**",
    );
  if (raw.length > PATTERN_MAX)
    throw new Error(
      `pattern allows at most ${PATTERN_MAX} characters, now ${raw.length}`,
    );
  return raw;
}

function delayArg(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (
    typeof v !== "number" ||
    !Number.isInteger(v) ||
    v < 0 ||
    v > DELAY_MAX_MS
  )
    throw new Error(
      `delayMs must be an integer between 0 and ${DELAY_MAX_MS} (milliseconds)`,
    );
  return v;
}

function statusArg(v: unknown, fallback?: number): number | undefined {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 100 || v > 599)
    throw new Error("status must be an integer between 100 and 599, e.g. 500");
  return v;
}

function bodyArg(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error("body must be a string");
  if (v.length > BODY_MAX)
    throw new Error(
      `body allows at most ${BODY_MAX} characters, now ${v.length}`,
    );
  return v;
}

/** 请求头 / 响应头：值都是字符串。 */
function plainHeaders(v: unknown): Record<string, string> {
  if (v === undefined) return {};
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new Error(
      'headers must be an object, e.g. {"Content-Type": "application/json"}',
    );
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(v)) {
    if (name === "")
      throw new Error("a header name in headers must not be empty");
    if (typeof value !== "string")
      throw new Error(
        `header ${name} in headers must be a string: the headers of a mock are the response headers to fake`,
      );
    out[name] = value;
  }
  return out;
}

/** 要改的头：值为 null 表示删掉这个头（只有 modify 与 patch 允许）。 */
function headerChanges(v: unknown): Record<string, string | null> | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new Error(
      'headers must be an object, e.g. {"X-Trace-ID": "t1", "X-Debug": null}',
    );
  const out: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(v)) {
    if (name === "")
      throw new Error("a header name in headers must not be empty");
    if (value !== null && typeof value !== "string")
      throw new Error(
        `header ${name} in headers must be a string, or null to remove that header`,
      );
    out[name] = value;
  }
  return out;
}

function replaceArg(v: unknown): { find: string; with: string }[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v))
    throw new Error(
      'replace must be an array, e.g. [{"find": "old text", "with": "new text"}]',
    );
  if (v.length > REPLACE_MAX)
    throw new Error(
      `replace allows at most ${REPLACE_MAX} items, now ${v.length}`,
    );
  return v.map((item, at) => {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      throw new Error(
        `replace item ${at + 1} must be a {"find": "...", "with": "..."} object`,
      );
    const { find, with: to } = item as { find?: unknown; with?: unknown };
    const from = stringArg(
      find,
      `replace item ${at + 1} find`,
      "the text to replace",
    );
    const into = stringArg(
      to,
      `replace item ${at + 1} with`,
      "the replacement text (may be an empty string)",
    );
    if (from.length > PIECE_MAX || into.length > PIECE_MAX)
      throw new Error(
        `find and with of each replace item allow at most ${PIECE_MAX} characters; item ${at + 1} is too long`,
      );
    return { find: from, with: into };
  });
}

/** 动作参数 → RouteAction；缺的项按动作的缺省补齐，不许给无关的项。 */
function actionOf(kind: ActionKind, p: Record<string, unknown>): RouteAction {
  const extra = Object.keys(OWNER).filter(
    (k) => !ALLOWED[kind].has(k) && p[k] !== undefined,
  );
  if (extra.length > 0)
    throw new Error(
      `${kind} does not take ${extra.join(", ")}: ${extra.map((k) => OWNER[k]).join("; ")}`,
    );
  if (kind === "block") {
    const error =
      p.error === undefined
        ? undefined
        : stringArg(
            p.error,
            "error",
            "e.g. failed, blockedbyclient, connectionrefused",
          );
    return { kind, ...(error === undefined ? {} : { error }) };
  }
  if (kind === "mock")
    return {
      kind,
      status: statusArg(p.status, 200) ?? 200,
      headers: plainHeaders(p.headers),
      body: bodyArg(p.body) ?? "",
    };
  if (kind === "modify") {
    const url =
      p.url === undefined
        ? undefined
        : stringArg(
            p.url,
            "url",
            "the new address to send the request to, a full http(s) address",
          );
    const method =
      p.modifyMethod === undefined
        ? undefined
        : stringArg(
            p.modifyMethod,
            "modifyMethod",
            "the method to change to, e.g. POST",
          )
            .trim()
            .toUpperCase();
    if (method === "") throw new Error("modifyMethod must not be empty");
    const body = bodyArg(p.body);
    const headers = headerChanges(p.headers);
    if (
      url === undefined &&
      method === undefined &&
      body === undefined &&
      headers === undefined
    )
      throw new Error(
        "modify has nothing to change: give at least one of url, modifyMethod, body, headers",
      );
    return {
      kind,
      ...(method === undefined ? {} : { method }),
      ...(url === undefined ? {} : { url }),
      ...(body === undefined ? {} : { body }),
      ...(headers === undefined ? {} : { headers }),
    };
  }
  const status = statusArg(p.status);
  const headers = headerChanges(p.headers);
  const replace = replaceArg(p.replace);
  if (status === undefined && headers === undefined && replace === undefined)
    throw new Error(
      "patch has nothing to change: give at least one of status, headers, replace",
    );
  return {
    kind,
    ...(status === undefined ? {} : { status }),
    ...(headers === undefined ? {} : { headers }),
    ...(replace === undefined ? {} : { replace }),
  };
}

/** 开发调试类工具：browser_route。 */
export function registerRouteTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const { confirmAction, acted } = kit;
  const deps: BrowserToolsDeps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_route",
    label: "拦截并改写网络请求",
    description: `Intercept and rewrite the network requests this page issues (for development and debugging): block third-party scripts and images, make an API return 500 / time out / return fake data to see how the page reacts, add or remove request headers (auth headers, X-Forwarded-For) or rewrite the request body, and do text replacement on real responses (e.g. strip Content-Security-Policy). Rules hang on this page and match by URL glob (** crosses paths, * does not cross /), optionally narrowed by method and resource type (type); delayMs (0-10000) waits that long before handling, to fake slow responses. op defaults to list: add adds one, remove removes one, list lists all (with how many requests each matched), clear wipes them. Four kinds of action: block makes the request fail (error defaults to failed, and can be a Playwright errorCode such as blockedbyclient / connectionrefused); mock sends no request and answers with a faked response (status defaults to 200, plus headers, body); modify rewrites the request and sends it (modifyMethod changes the method, url sends it to another address of the same protocol, body changes the request body, a null value in headers removes that header and unlisted headers stay as they are; headers the browser manages itself such as Cookie and Host are not guaranteed to change, use browser_storage for cookies); patch sends the request as usual and rewrites the real response (status changes the status code, null in headers removes a header, replace is a literal [{find, with}] replacement that only applies to text response bodies and replaces every occurrence). With several rules, the later one matches first, and once a request is handled it is not passed on. Rules only live as long as this page: they are gone when the page closes or after it sleeps and wakes up (not persisted), at most 20 per page. While rules are active the browser HTTP cache for this page stops working (a Playwright limitation). Use browser_network to see the effect (hits in list is the number of matches).${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        op: {
          type: "string",
          enum: [...OPS],
          description:
            "Default list: add adds one, remove removes one, list lists the existing ones, clear wipes them",
        },
        pattern: {
          type: "string",
          maxLength: PATTERN_MAX,
          description:
            "Required for add: the address glob to intercept (Playwright syntax), e.g. **/api/**, https://x.test/*.png",
        },
        action: {
          type: "string",
          enum: [...ACTIONS],
          description:
            "Required for add: block makes the request fail, mock fakes a response, modify rewrites the request, patch rewrites the real response",
        },
        method: {
          type: "string",
          description:
            "Optional: only intercept this method (e.g. GET, POST), any by default",
        },
        type: {
          type: "string",
          description:
            "Optional: only intercept this resource type (Playwright resourceType: document / script / xhr / fetch / image ...), any by default",
        },
        delayMs: {
          type: "integer",
          minimum: 0,
          maximum: DELAY_MAX_MS,
          description:
            "Optional: wait this many milliseconds before handling (0-10000), to fake slow responses",
        },
        error: {
          type: "string",
          description: "For block: the Playwright errorCode, default failed",
        },
        status: {
          type: "integer",
          minimum: 100,
          maximum: 599,
          description:
            "For mock: the status code of the faked response (default 200); for patch: change the status code to this",
        },
        headers: {
          type: "object",
          description:
            "For mock: the response headers (all values are strings); for modify / patch: the headers to set, a null value removes that header",
        },
        body: {
          type: "string",
          maxLength: BODY_MAX,
          description:
            "For mock: the faked response body (default empty); for modify: the request body to change to",
        },
        url: {
          type: "string",
          description:
            "For modify: send the request to another address (a full http(s) address, same protocol)",
        },
        modifyMethod: {
          type: "string",
          description:
            "For modify: change the request method to this (e.g. POST)",
        },
        replace: {
          type: "array",
          maxItems: REPLACE_MAX,
          description:
            "For patch: literal replacement in the real response body (every occurrence), e.g. [{find, with}]",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as Record<string, unknown> & { pageId?: unknown };
      const pageId = pageIdArg(p.pageId);
      const op = opArg(p.op);

      if (op === "list" || op === "clear") {
        const given = [...ADD_PARAMS, "id"].filter((k) => p[k] !== undefined);
        if (given.length > 0)
          throw new Error(
            `${op} does not take ${given.join(", ")}: ${op === "list" ? "list only shows existing rules, use op=add to add one" : "clear wipes all rules, use op=remove to remove one"}`,
          );
      }
      if (op === "add" && p.id !== undefined)
        throw new Error(
          "add only takes rule parameters: the id is assigned by the engine, use op=remove to remove a rule",
        );
      if (op === "remove") {
        const given = ADD_PARAMS.filter((k) => p[k] !== undefined);
        if (given.length > 0)
          throw new Error(
            `remove only takes id: ${given.join(", ")} is not used, use op=add to add a rule`,
          );
      }
      if (op === "remove" && p.id === undefined)
        throw new Error(
          "remove needs id: use op=list first to see the rule ids",
        );
      const rule: RouteRule | null =
        op === "add"
          ? {
              pattern: patternArg(p.pattern),
              action: actionOf(actionArg(p.action), p),
              ...(p.method === undefined
                ? {}
                : {
                    method: stringArg(
                      p.method,
                      "method",
                      "e.g. GET, POST",
                    ).toUpperCase(),
                  }),
              ...(p.type === undefined
                ? {}
                : {
                    type: stringArg(p.type, "type", "e.g. xhr, image, script"),
                  }),
              ...(p.delayMs === undefined
                ? {}
                : { delayMs: delayArg(p.delayMs) as number }),
            }
          : null;
      const removeId =
        op === "remove" ? (intArg(p.id, "id", 1) as number) : undefined;

      // 改地址的规则把请求发到别处：与 browser_request 走同一套站点授权。
      const targetUrl =
        rule?.action.kind === "modify" ? rule.action.url : undefined;
      if (targetUrl !== undefined && !/^https?:\/\//i.test(targetUrl))
        throw new Error("the url of modify must be a full http(s) address");

      return guarded(async () => {
        if (op === "list") {
          // 规则表是内存里的，不碰页面线程，对话框挂着也能读。
          const handle = await deps.registry.use(pageId, sessionId, "observe", {
            allowDialog: true,
          });
          return text(
            renderRoutes(handle.routeList(), {
              title: (await handle.title()) || "(untitled)",
              url: handle.url(),
            }),
          );
        }

        const handle = await deps.registry.use(pageId, sessionId, "act");
        if (op === "add" && rule !== null) {
          if (targetUrl !== undefined) {
            // 解析阶段就被拒的地址原样抛给模型；过不了站点授权就不登记规则。
            const target = resolveTarget(targetUrl, deps.targetOptions());
            const no = await kit.authorize(target, targetUrl);
            if (no !== null) throw new Error(no);
          }
          const summary = `添加拦截规则 ${rule.action.kind} ${rule.pattern}`;
          await confirmAction(handle, "browser_route", summary);
          const info = await handle.routeAdd(rule);
          await acted("browser_route", pageId, summary);
          return text(`ADDED rule #${info.id}: ${routeSummary(info)}`);
        }
        if (op === "remove" && removeId !== undefined) {
          const summary = `删除拦截规则 #${removeId}`;
          await confirmAction(handle, "browser_route", summary);
          if (!(await handle.routeRemove(removeId)))
            throw new Error(`There is no rule with id ${removeId}`);
          await acted("browser_route", pageId, summary);
          return text(`REMOVED rule #${removeId}`);
        }
        const summary = "清空拦截规则";
        await confirmAction(handle, "browser_route", summary);
        const cleared = await handle.routeClear();
        await acted("browser_route", pageId, summary);
        return text(`CLEARED ${cleared} rules`);
      });
    },
  });
}
