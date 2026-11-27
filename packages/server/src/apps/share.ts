// 安装预览与更新的形状与纯函数（docs/model/apps.md §8）：确认的内容必须是真正会执行的内容，
// 所以预览把「装好之后 app.yaml 会跑什么」原样列出来；命令变化逐项比较，没变的不列。
import type { Manifest } from "./manifest.js";
import type { AppCommit } from "./repo.js";
import type { AppSpec } from "./spec.js";
import type { AppKind } from "./types.js";

/** 安装前给用户确认的内容：就是装好之后会执行的内容。 */
export interface InstallPreview {
  name: string;
  description: string;
  type: AppKind;
  /** 构建命令 */
  build: string | null;
  /** 以下几项只有 dynamic 有。 */
  start: string | null;
  cwd: string | null;
  /** 只列名字与「明文 / 密码库」，明文的值不进预览。 */
  env: { name: string; secret: boolean }[];
  /** health.path */
  health: string | null;
  source: { url: string; ref: string | null; commit: string };
  files: number;
  bytes: number;
}

export interface CommandChange {
  field: "build" | "start" | "cwd" | "env" | "health";
  from: string | null;
  to: string | null;
}

export interface UpdateInfo {
  updatable: boolean;
  /** updatable=false 的原因：没有 origin（本机创建）/ 固定在标签。 */
  reason: "no_source" | "pinned" | null;
  upToDate: boolean;
  /** 上游当前尖端（完整提交号）；update() 要原样带回。 */
  to: string | null;
  /** 上游有、本地没有的提交，新到旧，最多 50。 */
  incoming: AppCommit[];
  /** 本地有、上游没有的提交数。 */
  ahead: number;
  /** 合并会改动的文件数。 */
  files: number;
  /** 上游清单里变了的命令；没变的不列。 */
  changes: CommandChange[];
  /** 上游 app.yaml / APP.md 不合法时的一句话。 */
  upstreamProblem: string | null;
  merging: boolean;
  /** merging 时仍未解决的文件。 */
  conflicts: string[];
}

export type UpdateResult =
  | { status: "up_to_date" }
  | { status: "updated" }
  | { status: "conflict"; files: string[] };

export function previewOf(
  spec: AppSpec,
  source: InstallPreview["source"],
  files: number,
  bytes: number,
): InstallPreview {
  const { manifest } = spec;
  const run = manifest.type === "dynamic" ? manifest.run : null;
  return {
    name: spec.name,
    description: spec.description,
    type: manifest.type,
    build: manifest.build?.command ?? null,
    start: run?.start ?? null,
    cwd: run?.cwd ?? null,
    // 只留名字与「明文还是密码库」：明文的值不进预览
    env: (run?.env ?? []).map((e) => ({
      name: e.key,
      secret: e.secretId !== undefined,
    })),
    health: manifest.type === "dynamic" ? manifest.health.path : null,
    source,
    files,
    bytes,
  };
}

/** 命令项的比较值：static 没有 start / cwd / env / health，当 null。 */
const commandOf = (
  manifest: Manifest,
  field: CommandChange["field"],
): string | null => {
  if (field === "build") return manifest.build?.command ?? null;
  if (manifest.type !== "dynamic") return null;
  switch (field) {
    case "start":
      return manifest.run.start;
    case "cwd":
      return manifest.run.cwd;
    case "env":
      return manifest.run.env.length === 0
        ? null
        : manifest.run.env
            .map((e) =>
              e.secretId === undefined
                ? `${e.key}=${e.value ?? ""}`
                : `${e.key}（密码库：${e.secretId}）`,
            )
            .sort()
            .join(", ");
    case "health":
      return manifest.health.path;
  }
};

const FIELDS: readonly CommandChange["field"][] = [
  "build",
  "start",
  "cwd",
  "env",
  "health",
];

/** 逐项比较两份清单里的命令；type 变化不单列（预览里的类型已经写了）。 */
export function commandChanges(from: Manifest, to: Manifest): CommandChange[] {
  const out: CommandChange[] = [];
  for (const field of FIELDS) {
    const before = commandOf(from, field);
    const after = commandOf(to, field);
    if (before !== after) out.push({ field, from: before, to: after });
  }
  return out;
}
