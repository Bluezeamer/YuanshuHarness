// 开发调试类工具 browser_emulate：模拟页面的运行环境（弱网 / 离线、CPU 变慢、深色模式与减少动效、
// 换 UA、换语言与时区、关缓存）。什么都不给就是只读当前状态。
// 写的时候走动作骨架（租约 → 高敏感站点确认 → 做事 → 审计与回放），摘要只列项名。不带 intent、不经任何模型。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { EmulationPatch } from "../engine/types.js";
import { guarded, pageIdArg, stringArg, text, UNTRUSTED } from "./args.js";
import type { BrowserToolsDeps } from "./deps.js";
import { renderEmulation } from "./emulate-view.js";
import type { Kit } from "./kit.js";

const UA_MAX = 1_000;
const LOCALE_MAX = 35;
const TIMEZONE_MAX = 64;
const COLOR_SCHEMES = ["light", "dark", "no-preference"] as const;
const REDUCED_MOTIONS = ["reduce", "no-preference"] as const;

/** 撤销全部模拟的那一份 patch：每一项都写回默认值。 */
const RESET: EmulationPatch = {
  offline: false,
  throttle: null,
  cpuSlowdown: null,
  colorScheme: null,
  reducedMotion: null,
  userAgent: null,
  locale: null,
  timezone: null,
  cacheDisabled: false,
};

/** 可选布尔参数：不传返回 undefined。 */
function boolArg(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Error(`${name} must be a boolean`);
  return v;
}

/** 可选数字参数：不传返回 undefined；传了必须是 ≥ min 的有限数。 */
function numberArg(
  v: unknown,
  name: string,
  min: number,
  hint: string,
): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min)
    throw new Error(`${name} must be a number >= ${min}: ${hint}`);
  return v;
}

/** 可选枚举参数：不传返回 undefined。 */
function enumArg<T extends string>(
  v: unknown,
  name: string,
  values: readonly T[],
): T | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string" && (values as readonly string[]).includes(v))
    return v as T;
  throw new Error(`${name} must be one of ${values.join(", ")}`);
}

/** 可选字符串参数：不传返回 undefined；传了必须非空且不超过上限。 */
function limitedArg(
  v: unknown,
  name: string,
  max: number,
  hint: string,
): string | undefined {
  if (v === undefined) return undefined;
  const s = stringArg(v, name, hint);
  if (s === "") throw new Error(`${name} must not be empty: ${hint}`);
  if (s.length > max)
    throw new Error(
      `${name} allows at most ${max} characters, now ${s.length}`,
    );
  return s;
}

/** 开发调试类工具：browser_emulate。 */
export function registerEmulateTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const { confirmAction, acted } = kit;
  const deps: BrowserToolsDeps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_emulate",
    label: "模拟页面运行环境",
    description: `Emulate the runtime environment of this page, to test how it behaves on a slow / offline network, with a slower CPU, in dark mode and with reduced motion, with another UA, another language and timezone, and with caching turned off. Only the given items change, everything else stays; reset: true undoes all emulation first and then applies the other items of the same call; with nothing given you just look at the current state (no confirmation, no audit). To undo one item: cpuSlowdown: 1, colorScheme: "no-preference", reducedMotion: "no-preference", or simply reset. The viewport is fixed at 1280×800 and the device size cannot be changed here: to emulate a device size send Emulation.setDeviceMetricsOverride with browser_cdp, but that makes screenshot and click coordinates disagree, so undo it afterwards. Overrides only live as long as this page: they are gone when the page closes or after it sleeps and wakes up.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        offline: {
          type: "boolean",
          description: "true goes offline, false restores the network",
        },
        latencyMs: {
          type: "number",
          description:
            "network latency of the slow network (milliseconds, >= 0); giving any of these applies the whole throttle group",
        },
        downloadKbps: {
          type: "number",
          description:
            "download bandwidth of the slow network (kbit/s, >= 0); a direction that is not given is unlimited",
        },
        uploadKbps: {
          type: "number",
          description:
            "upload bandwidth of the slow network (kbit/s, >= 0); a direction that is not given is unlimited",
        },
        cpuSlowdown: {
          type: "number",
          description: "CPU slowdown factor (>= 1, 1 means unlimited)",
        },
        colorScheme: {
          type: "string",
          enum: [...COLOR_SCHEMES],
          description: "light / dark mode; no-preference undoes it",
        },
        reducedMotion: {
          type: "string",
          enum: [...REDUCED_MOTIONS],
          description: "reduced motion; no-preference undoes it",
        },
        userAgent: {
          type: "string",
          maxLength: UA_MAX,
          description: "the UA to switch to (at most 1000 characters)",
        },
        locale: {
          type: "string",
          maxLength: LOCALE_MAX,
          description:
            "language, BCP 47 such as ja-JP (at most 35 characters); affects both navigator.language and Accept-Language",
        },
        timezone: {
          type: "string",
          maxLength: TIMEZONE_MAX,
          description: "IANA timezone, e.g. Asia/Tokyo (at most 64 characters)",
        },
        cacheDisabled: {
          type: "boolean",
          description: "true turns off the browser HTTP cache",
        },
        reset: {
          type: "boolean",
          description:
            "true: undo all emulation first, then apply the other items of the same call",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as Record<string, unknown> & { pageId?: unknown };
      const pageId = pageIdArg(p.pageId);
      if (p.reset !== undefined && p.reset !== true)
        throw new Error(
          "reset can only be true: give reset: true to undo all emulation, or leave it out to change nothing",
        );
      const offline = boolArg(p.offline, "offline");
      const cacheDisabled = boolArg(p.cacheDisabled, "cacheDisabled");
      const latencyMs = numberArg(
        p.latencyMs,
        "latencyMs",
        0,
        "network latency of the slow network (milliseconds); leave it out for no latency",
      );
      const downloadKbps = numberArg(
        p.downloadKbps,
        "downloadKbps",
        0,
        "download bandwidth of the slow network (kbit/s); leave it out for unlimited",
      );
      const uploadKbps = numberArg(
        p.uploadKbps,
        "uploadKbps",
        0,
        "upload bandwidth of the slow network (kbit/s); leave it out for unlimited",
      );
      const cpuSlowdown = numberArg(
        p.cpuSlowdown,
        "cpuSlowdown",
        1,
        "CPU slowdown factor, e.g. 4; give 1 for unlimited",
      );
      const colorScheme = enumArg(p.colorScheme, "colorScheme", COLOR_SCHEMES);
      const reducedMotion = enumArg(
        p.reducedMotion,
        "reducedMotion",
        REDUCED_MOTIONS,
      );
      const userAgent = limitedArg(
        p.userAgent,
        "userAgent",
        UA_MAX,
        "the UA string to switch to",
      );
      const locale = limitedArg(
        p.locale,
        "locale",
        LOCALE_MAX,
        "a BCP 47 language tag, e.g. ja-JP",
      );
      const timezone = limitedArg(
        p.timezone,
        "timezone",
        TIMEZONE_MAX,
        "an IANA timezone, e.g. Asia/Tokyo",
      );

      const throttle =
        latencyMs === undefined &&
        downloadKbps === undefined &&
        uploadKbps === undefined
          ? undefined
          : {
              ...(latencyMs === undefined ? {} : { latencyMs }),
              ...(downloadKbps === undefined ? {} : { downloadKbps }),
              ...(uploadKbps === undefined ? {} : { uploadKbps }),
            };
      const patch: EmulationPatch = {
        ...(offline === undefined ? {} : { offline }),
        ...(throttle === undefined ? {} : { throttle }),
        ...(cpuSlowdown === undefined ? {} : { cpuSlowdown }),
        ...(colorScheme === undefined ? {} : { colorScheme }),
        ...(reducedMotion === undefined ? {} : { reducedMotion }),
        ...(userAgent === undefined ? {} : { userAgent }),
        ...(locale === undefined ? {} : { locale }),
        ...(timezone === undefined ? {} : { timezone }),
        ...(cacheDisabled === undefined ? {} : { cacheDisabled }),
      };
      const reset = p.reset === true;
      const names = [
        ...(reset ? ["reset"] : []),
        ...(offline === undefined ? [] : ["offline"]),
        ...(throttle === undefined ? [] : ["throttle"]),
        ...(cpuSlowdown === undefined ? [] : ["cpuSlowdown"]),
        ...(colorScheme === undefined ? [] : ["colorScheme"]),
        ...(reducedMotion === undefined ? [] : ["reducedMotion"]),
        ...(userAgent === undefined ? [] : ["userAgent"]),
        ...(locale === undefined ? [] : ["locale"]),
        ...(timezone === undefined ? [] : ["timezone"]),
        ...(cacheDisabled === undefined ? [] : ["cacheDisabled"]),
      ];

      return guarded(async () => {
        // 什么都没给：只读当前状态，不确认、不记审计与回放。
        if (names.length === 0) {
          const handle = await deps.registry.use(pageId, sessionId, "observe");
          return text(
            renderEmulation(handle.emulation(), {
              title: (await handle.title()) || "(untitled)",
              url: handle.url(),
            }),
          );
        }
        const handle = await deps.registry.use(pageId, sessionId, "act");
        // 摘要只列项名：UA、语言这些值可能带个人信息。
        const summary = `环境模拟：${names.join("、")}`;
        await confirmAction(handle, "browser_emulate", summary);
        // reset 与新增项合成一次 patch：一次落地，状态不会中途两样。
        const state = await handle.emulate(
          reset ? { ...RESET, ...patch } : patch,
        );
        await acted("browser_emulate", pageId, summary);
        return text(
          renderEmulation(state, {
            title: (await handle.title()) || "(untitled)",
            url: handle.url(),
          }),
        );
      });
    },
  });
}
