// 应用清单 app.yaml（docs/model/apps.md §2）：Server 只读这个文件来决定「怎么运行」。
// 每次按文件重读，库里不另存一份；问题都是英文一句话，带 app.yaml 前缀，直接给 agent 看。
// agent 手写这个文件，所以拼错的键、放错位置的键一律给问题，不能悄悄忽略。
import { parse } from "yaml";
import { isObject, str } from "../lib/validate.js";
import { type McpEntry, parseEntries } from "../store/mcp.js";

export const MANIFEST_FILE = "app.yaml";
export const DEFAULT_STATIC_OUTPUT = "public";

export interface Health {
  /** null = 只检查端口能连上。 */
  path: string | null;
  timeoutMs: number;
}

/** dynamic 应用的启动方式：一整条命令经 sh -c 执行，$PORT 由 Server 注入。 */
export interface DynamicRun {
  start: string;
  /** 相对应用目录；null = 应用目录。 */
  cwd: string | null;
  env: McpEntry[];
}

export type Manifest = { build: { command: string } | null } & (
  | { type: "static"; output: string }
  | { type: "dynamic"; run: DynamicRun; health: Health }
);

const HEALTH_TIMEOUT_DEFAULT = 30_000;
const HEALTH_TIMEOUT_MIN = 1_000;
const HEALTH_TIMEOUT_MAX = 600_000;
const START_REQUIRED =
  "dynamic.start is required for type: dynamic (a shell command)";

/** 一句话的问题（补上 app.yaml 前缀）。 */
const bad = (message: string) => ({ problem: `app.yaml ${message}` });

/** 相对应用目录的子目录：去掉 ./ 与前导斜杠、归一化；绝对路径或含 .. 返回 null。 */
function subdir(v: unknown, max: number): string | null {
  const s = str(v, max);
  if (s === null || s.startsWith("/")) return null;
  const parts = s.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

/** 时长：15s / 2m / 纯数字（秒），1 秒到 10 分钟；看不懂或越界返回 null。 */
function durationMs(v: unknown): number | null {
  let ms: number | null = null;
  if (typeof v === "number" && Number.isInteger(v)) ms = v * 1000;
  else if (typeof v === "string") {
    const m = /^(\d+)(s|m)?$/.exec(v.trim());
    if (m) ms = Number(m[1]) * (m[2] === "m" ? 60_000 : 1000);
  }
  return ms !== null && ms >= HEALTH_TIMEOUT_MIN && ms <= HEALTH_TIMEOUT_MAX
    ? ms
    : null;
}

// YAML 里 env 写成 { name, value | secret, description? }，换成启动用的 { key, value | secretId }。
// description 只给人看（分享时说明变量用途），解析后丢掉；value 写成数字 / 布尔时转成字符串。
function parseEnv(raw: unknown): McpEntry[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw))
    return "env must be a list of { name, value } or { name, secret }";
  const mapped: unknown[] = [];
  for (const it of raw) {
    if (!isObject(it))
      return "each env entry must be { name, value } or { name, secret }";
    const value =
      typeof it.value === "number" || typeof it.value === "boolean"
        ? String(it.value)
        : it.value;
    mapped.push({
      key: it.name,
      ...(value === undefined ? {} : { value }),
      ...(it.secret === undefined ? {} : { secretId: it.secret }),
    });
  }
  const parsed = parseEntries(mapped);
  return typeof parsed === "string" ? `env: ${parsed}` : parsed;
}

const BUILD_KEYS = ["command"];
const STATIC_KEYS = ["output"];
const DYNAMIC_KEYS = ["start", "cwd", "env"];
const HEALTH_KEYS = ["path", "timeout"];
const TOP_KEYS = ["type", "build", "static", "dynamic", "health"];

/** 未知键给问题；返回问题或 null。 */
function unknownKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  prefix = "",
): string | null {
  for (const key of Object.keys(raw))
    if (!allowed.includes(key)) return `unknown key ${prefix}${key}`;
  return null;
}

function parseBuild(raw: unknown): { command: string } | string | null {
  if (raw === undefined) return null;
  if (!isObject(raw)) return "build must be a mapping with command";
  const unknown = unknownKeys(raw, BUILD_KEYS, "build.");
  if (unknown) return unknown;
  const command = str(raw.command, 4096);
  if (command === null) return "build.command is required (a shell command)";
  return { command };
}

function parseHealth(raw: unknown): Health | string {
  const health: Health = { path: null, timeoutMs: HEALTH_TIMEOUT_DEFAULT };
  if (raw === undefined) return health;
  if (!isObject(raw)) return "health must be a mapping";
  const unknown = unknownKeys(raw, HEALTH_KEYS, "health.");
  if (unknown) return unknown;
  if (raw.path !== undefined) {
    const p = str(raw.path, 512);
    if (p === null || !p.startsWith("/") || /\s/.test(p))
      return "health.path must start with / and contain no whitespace (at most 512 characters)";
    health.path = p;
  }
  if (raw.timeout !== undefined) {
    const ms = durationMs(raw.timeout);
    if (ms === null)
      return "health.timeout must be seconds such as 15s, 2m or 30 (between 1s and 10m)";
    health.timeoutMs = ms;
  }
  return health;
}

function parseDynamic(raw: unknown): DynamicRun | string {
  if (raw === undefined) return START_REQUIRED;
  if (!isObject(raw)) return "dynamic must be a mapping";
  const unknown = unknownKeys(raw, DYNAMIC_KEYS, "dynamic.");
  if (unknown) return unknown;
  const start = str(raw.start, 4096);
  if (start === null) return START_REQUIRED;
  let cwd: string | null = null;
  if (raw.cwd !== undefined) {
    cwd = subdir(raw.cwd, 512);
    if (cwd === null)
      return "dynamic.cwd must be a relative path inside the app directory";
  }
  const env = parseEnv(raw.env);
  if (typeof env === "string") return env;
  return { start, cwd, env };
}

function parseStatic(raw: unknown): { output: string } | string {
  if (raw === undefined) return { output: DEFAULT_STATIC_OUTPUT };
  if (!isObject(raw)) return "static must be a mapping";
  const unknown = unknownKeys(raw, STATIC_KEYS, "static.");
  if (unknown) return unknown;
  if (raw.output === undefined) return { output: DEFAULT_STATIC_OUTPUT };
  const output = subdir(raw.output, 512);
  if (output === null || output === "data" || output === ".git")
    return "static.output must be a relative directory inside the app (not data or .git)";
  return { output };
}

export function parseManifest(
  text: string,
): { manifest: Manifest } | { problem: string } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    // yaml 的报错带代码片段，只留第一行
    const detail = (err instanceof Error ? err.message : String(err)).split(
      "\n",
    )[0];
    return bad(`cannot be parsed: ${detail}`);
  }
  if (!isObject(raw)) return bad("must be a YAML mapping with a type");
  const unknown = unknownKeys(raw, TOP_KEYS);
  if (unknown) return bad(unknown);
  if (raw.type === undefined)
    return bad("type is required (static or dynamic)");
  if (raw.type !== "static" && raw.type !== "dynamic")
    return bad("type must be static or dynamic");

  const build = parseBuild(raw.build);
  if (typeof build === "string") return bad(build);

  if (raw.type === "static") {
    if (raw.dynamic !== undefined)
      return bad("dynamic is only allowed for type: dynamic");
    if (raw.health !== undefined)
      return bad("health is only allowed for type: dynamic");
    const st = parseStatic(raw.static);
    if (typeof st === "string") return bad(st);
    return { manifest: { type: "static", output: st.output, build } };
  }

  if (raw.static !== undefined)
    return bad("static is only allowed for type: static");
  const run = parseDynamic(raw.dynamic);
  if (typeof run === "string") return bad(run);
  const health = parseHealth(raw.health);
  if (typeof health === "string") return bad(health);
  return { manifest: { type: "dynamic", run, health, build } };
}
