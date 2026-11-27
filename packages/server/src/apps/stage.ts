// 登记前对草稿目录的检查（docs/model/apps.md §3）：两个声明文件合法、static 要有页面、总大小有上限，
// 以及「哪些文件算应用」——草稿根目录的 .gitignore（必需）与 Server 的固定排除合并成同一个文件集，
// 它同时决定这里计数的范围与登记时拷什么。草稿可以在任何主机上，一律经 ExecEnv 读。
import { TRANSFER_MAX_ENTRIES } from "../env/transfer.js";
import type { ExecEnv } from "../env/types.js";
import { HttpError } from "../lib/http-error.js";
import { pathOf } from "../permission/paths.js";
import { fileSetOf } from "./fileset.js";
import { MANIFEST_FILE } from "./manifest.js";
import { APP_FILE } from "./meta.js";
import { type AppSpec, parseAppSpec } from "./spec.js";

/** 草稿的位置：某个环境里的一个绝对路径。 */
export interface Draft {
  env: ExecEnv;
  path: string;
}

export interface DraftReport {
  /** 目录里读到的声明：名字、描述与「怎么运行」。 */
  spec: AppSpec;
  files: number;
  bytes: number;
  /** 被排除的顶层条目名（给批准卡片写「不会带过去」）；.git 不列，它总是被跳过。 */
  excluded: string[];
  /** 登记时交给 transfer 的过滤：与计数用的是同一个文件集，保证所见即所拷。 */
  skip: (rel: string, isDirectory: boolean) => boolean;
}

/** 草稿总大小上限（只计带得过去的部分）。 */
export const SIZE_MAX = 100 * 1024 * 1024;

export const GITIGNORE_FILE = ".gitignore";

const bad = (message: string): never => {
  throw new HttpError("bad_app", message, 400);
};

const NO_GITIGNORE = `The draft has no ${GITIGNORE_FILE}: write one that lists build outputs, caches, local config and anything private (an empty file says you checked), then register again.`;

export async function inspectDraft(draft: Draft): Promise<DraftReport> {
  const { env } = draft;
  const p = pathOf(env);
  const root = await env.lstat(draft.path);
  if (root === null) return bad(`The draft ${draft.path} does not exist.`);
  if (root.isSymlink || !root.isDirectory)
    return bad(`The draft ${draft.path} must be a real directory.`);

  const read = async (file: string, missing: string): Promise<string> => {
    try {
      return (await env.readFile(p.join(draft.path, file))).toString("utf8");
    } catch {
      return bad(missing);
    }
  };
  const appMd = await read(
    APP_FILE,
    `The draft has no ${APP_FILE}: write it first (see the yuanshu-apps skill).`,
  );
  const appYaml = await read(
    MANIFEST_FILE,
    `The draft has no ${MANIFEST_FILE}: write it next to ${APP_FILE} — type, and for dynamic the start command (see the yuanshu-apps skill).`,
  );
  const parsed = parseAppSpec(appMd, appYaml);
  if ("problem" in parsed) return bad(parsed.problem);
  const { spec } = parsed;

  // .gitignore 是登记的前提：它决定拷什么，也决定应用自己的 git 里有什么
  const ignoreFile = await env.lstat(p.join(draft.path, GITIGNORE_FILE));
  if (ignoreFile === null || ignoreFile.isSymlink || !ignoreFile.isFile)
    return bad(NO_GITIGNORE);
  const set = fileSetOf(
    (await env.readFile(p.join(draft.path, GITIGNORE_FILE))).toString("utf8"),
  );
  for (const file of [APP_FILE, MANIFEST_FILE])
    if (set.excluded(file, false))
      bad(
        `The draft's ${GITIGNORE_FILE} excludes ${file}; it must stay part of the app.`,
      );

  // 有 build 时页面由构建产生，清单里声明的产物目录此时还不存在也正常
  if (spec.manifest.type === "static" && spec.manifest.build === null) {
    const index = await env.lstat(
      p.join(draft.path, spec.manifest.output, "index.html"),
    );
    if (index === null || !index.isFile)
      bad(
        `A static app needs ${spec.manifest.output}/index.html (the page the app opens on).`,
      );
  }

  let count = 0;
  let bytes = 0;
  let entries = 0;
  const excluded: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await env.readdir(dir)) {
      const here = rel === "" ? e.name : `${rel}/${e.name}`;
      // 被排除的条目整个不碰：不遍历、不计数，也不检查符号链接
      if (set.excluded(here, e.isDirectory)) {
        if (rel === "" && e.name !== ".git") excluded.push(e.name);
        continue;
      }
      if (e.isSymlink)
        bad(`${here} is a symbolic link; apps cannot contain symbolic links.`);
      if (++entries > TRANSFER_MAX_ENTRIES)
        bad(`The draft has more than ${TRANSFER_MAX_ENTRIES} entries.`);
      const full = p.join(dir, e.name);
      if (e.isDirectory) {
        await walk(full, here);
        continue;
      }
      const st = await env.lstat(full);
      if (st === null) continue;
      count++;
      bytes += st.size;
      if (bytes > SIZE_MAX)
        bad(`The draft is larger than ${SIZE_MAX / 1024 / 1024} MB.`);
    }
  };
  await walk(draft.path, "");
  return {
    spec,
    files: count,
    bytes,
    excluded,
    skip: set.excluded,
  };
}
