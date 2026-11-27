// 把库里的 skill 同步到环境（ADR-0055）：项目级技能写进项目目录的约定位置；
// 全局技能的内容在 ys 里，只有带脚本 / 资源的才在 ssh 主机上留一份副本（ys-home.md §4）。
// 哈希一致跳过，库更新则覆盖，重名手写 skill 不覆盖。
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ExecEnv } from "../env/types.js";
import { pathOf } from "../permission/paths.js";
import type { SkillMeta, SkillScope } from "../store/skills.js";
import { NAMESPACE, readEnvSkillDir, rootDirs } from "./env.js";
import { hashFiles, SKILL_FILE, type SkillFile } from "./spec.js";

// 写在 skill 目录里的同步清单；点开头，读库、算哈希时都会被跳过。
const MANIFEST = ".yuanshu-sync.json";

export type SyncStatus =
  | "added"
  | "updated"
  | "unchanged"
  | "conflict"
  | "failed";

export interface SyncItem {
  name: string;
  scope: SkillScope;
  status: SyncStatus;
  // 该 skill 在环境里的目录；conflict、failed 时为空。
  dir: string | null;
  description: string;
  message?: string;
}

export interface SyncInput {
  // 同步只看这几项；version 随清单写到环境里，供分发达标度显示环境副本的版本。
  meta: Pick<SkillMeta, "name" | "description" | "scope" | "hash"> & {
    version?: string | null;
  };
  files: SkillFile[];
}

const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// 项目级 skill 放项目目录 *-agents 根下的元枢命名空间里。
export function targetDir(
  env: ExecEnv,
  directoryPath: string,
  name: string,
): string {
  return pathOf(env).join(directoryPath, ".agents", "skills", NAMESPACE, name);
}

// ssh 主机上 `$YS_SKILLS` 指向的目录：只放带脚本 / 资源的全局技能的副本。
export const hostSkillsDir = (env: ExecEnv, home: string): string =>
  pathOf(env).join(home, ".ys", "skills");

// 全局技能清单里有非 Markdown 的文件（脚本、资源）才要在 ssh 主机上留副本；纯文档的技能经 ys 读。
export const needsCopy = (files: readonly { path: string }[]): boolean =>
  files.some((f) => !/\.md$/i.test(f.path));

// 一个技能在 ys 上的目录：全局技能在提示词里的位置。
export const ysDirOf = (name: string): string => `/skills/${name}`;

// 目录里同步清单记录的哈希与版本；不是同步产物（没有清单）返回 null。
export async function readManifest(
  env: ExecEnv,
  dir: string,
): Promise<{ hash: string; version: string | null } | null> {
  try {
    const raw = await env.readFile(pathOf(env).join(dir, MANIFEST));
    const m = JSON.parse(raw.toString("utf8")) as {
      hash?: unknown;
      version?: unknown;
    };
    return typeof m.hash === "string"
      ? {
          hash: m.hash,
          version: typeof m.version === "string" ? m.version : null,
        }
      : null;
  } catch {
    return null;
  }
}

// 约定根目录下同名的非元枢 skill（只探测 <根>/<name>，不全树扫描：ssh 下逐目录往返太慢）。
async function findNative(
  env: ExecEnv,
  roots: { dir: string }[],
  name: string,
): Promise<string | null> {
  const p = pathOf(env);
  for (const r of roots) {
    const dir = p.join(r.dir, name);
    if ((await env.stat(p.join(dir, SKILL_FILE)))?.isFile) return dir;
  }
  return null;
}

// 写一个文件；带可执行位等非缺省权限的走流（writeFile 不带权限位）。
async function putFile(env: ExecEnv, target: string, f: SkillFile) {
  if (f.mode === undefined || f.mode === 0o644)
    return await env.writeFile(target, f.content);
  const out = await env.writeStream(target, { mode: f.mode });
  await pipeline(Readable.from(f.content), out);
}

// 在 dir 写出一份副本：清单哈希一致跳过，不一致整目录重写（库里删掉的文件也要清掉）；不是自己写的目录不覆盖。
async function copyTo(
  env: ExecEnv,
  home: string,
  dir: string,
  { meta, files }: SyncInput,
): Promise<Omit<SyncItem, "name" | "scope" | "description">> {
  const p = pathOf(env);
  const existing = await env.lstat(dir);
  if (existing) {
    const h = (await readManifest(env, dir))?.hash ?? null;
    if (h === null)
      return {
        status: "conflict",
        dir: null,
        message: `${dir} already exists and was not created by Yuanshu sync, so it was not overwritten`,
      };
    if (h === meta.hash && (await env.stat(p.join(dir, SKILL_FILE)))?.isFile)
      return { status: "unchanged", dir };
    // 目录名已由库名校验，且确认是自己的产物。
    const r = await env.exec(`rm -rf -- ${sq(dir)}`, home, {
      onData: () => {},
    });
    if (r.exitCode !== 0)
      throw new Error(`Could not clean up the old directory ${dir}`);
  }
  await env.mkdirp(dir);
  for (const f of files) {
    const target = p.join(dir, ...f.path.split("/"));
    await env.mkdirp(p.dirname(target));
    await putFile(env, target, f);
  }
  // 清单最后写：中途失败时下次同步会重来。
  await env.writeFile(
    p.join(dir, MANIFEST),
    JSON.stringify({ hash: meta.hash, version: meta.version ?? null }),
  );
  return { status: existing ? "updated" : "added", dir };
}

async function syncOne(
  env: ExecEnv,
  home: string,
  directoryPath: string,
  input: SyncInput,
  native: string | null,
): Promise<Omit<SyncItem, "name" | "scope" | "description">> {
  const { meta } = input;
  if (native) {
    // 环境里已有同名的非元枢 skill：内容一致就直接用它，否则不覆盖。
    const same = hashFiles(await readEnvSkillDir(env, native)) === meta.hash;
    return same
      ? {
          status: "unchanged",
          dir: native,
          message: "the environment already has the same content",
        }
      : {
          status: "conflict",
          dir: null,
          message: `the environment already has a skill of that name: ${native}, not overwritten`,
        };
  }
  return await copyTo(
    env,
    home,
    targetDir(env, directoryPath, meta.name),
    input,
  );
}

// 逐个 skill 独立同步：单个失败不影响其他，也不抛出。
export async function syncSkills(
  env: ExecEnv,
  directoryPath: string,
  inputs: SyncInput[],
): Promise<SyncItem[]> {
  if (inputs.length === 0) return [];
  let home: string;
  let roots: { dir: string }[];
  try {
    home = await env.homedir();
    roots = await rootDirs(env, directoryPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return inputs.map(({ meta }) => ({
      name: meta.name,
      scope: meta.scope,
      description: meta.description,
      status: "failed",
      dir: null,
      message,
    }));
  }
  const out: SyncItem[] = [];
  for (const input of inputs) {
    const { meta } = input;
    const base = {
      name: meta.name,
      scope: meta.scope,
      description: meta.description,
    };
    try {
      const r = await syncOne(
        env,
        home,
        directoryPath,
        input,
        await findNative(env, roots, meta.name),
      );
      out.push({ ...base, ...r });
    } catch (err) {
      out.push({
        ...base,
        status: "failed",
        dir: null,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

// 全局技能在 ssh 主机上的副本（只传带脚本 / 资源的）：dir 恒为技能在 ys 上的目录；
// 副本没写成（failed、conflict）时技能照常可读，只是脚本在这台主机上不可用。
export async function syncGlobalCopies(
  env: ExecEnv,
  inputs: SyncInput[],
): Promise<SyncItem[]> {
  const out: SyncItem[] = [];
  for (const { meta, files } of inputs) {
    const base = {
      name: meta.name,
      scope: meta.scope,
      description: meta.description,
      dir: ysDirOf(meta.name),
    };
    try {
      const home = await env.homedir();
      const r = await copyTo(
        env,
        home,
        pathOf(env).join(hostSkillsDir(env, home), meta.name),
        { meta, files },
      );
      out.push({
        ...base,
        status: r.status,
        ...(r.message ? { message: r.message } : {}),
      });
    } catch (err) {
      out.push({
        ...base,
        status: "failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}
