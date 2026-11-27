// 虚拟主机 ys 的环境（docs/model/ys-home.md §3）：一棵虚拟的文件树，路径按 ys-map 的挂载表翻译到真实目录；
// 工具与权限层看到的永远是 `/skills/x/SKILL.md` 这样的虚拟路径，不暴露真实位置。命令一律不执行。
// 符号链接逃出挂载范围的一律当不存在；写入只许可写的挂载（要不要授权由权限层判，这里只拦只读）。
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { isInside } from "../permission/paths.js";
import { YS_ENV_ID } from "../store/environments.js";
import { LocalFs } from "./local.js";
import type {
  DirEntry,
  ExecEnv,
  ExecOptions,
  FileStat,
  WriteOptions,
} from "./types.js";
import {
  APP_STATUS_FILE,
  isBuiltinSkill,
  normalizeYs,
  ROOT_DIRS,
  ROOT_FILES,
  resolveYs,
  type YsLayout,
  type YsMount,
  ysAccessOf,
} from "./ys-map.js";

const DIR_STAT: FileStat = {
  isDirectory: true,
  isFile: false,
  isSymlink: false,
  size: 0,
  mtimeMs: 0,
  mode: 0o40555,
};

// 改名前要过写前校验的文件的体量上限（校验对象是 SKILL.md、mcp.json 这类小文本）
const CHECKED_MAX = 1024 * 1024;

const FILE_STAT: FileStat = {
  isDirectory: false,
  isFile: true,
  isSymlink: false,
  size: 0,
  mtimeMs: 0,
  mode: 0o100444,
};

const fsError = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });
const notFound = (p: string): Error =>
  fsError("ENOENT", `ENOENT: no such file or directory, '${p}'`);

/**
 * 最近已存在祖先的真实路径再拼回尾部（尚不存在的写入目标也能判）；
 * 悬空链接、循环链接等解析不了的返回 null（调用方按越界处理）。
 */
async function realOrAncestor(fs: LocalFs, p: string): Promise<string | null> {
  const tail: string[] = [];
  let head = p;
  while ((await fs.lstat(head)) === null) {
    const up = path.dirname(head);
    if (up === head) return p;
    tail.unshift(path.basename(head));
    head = up;
  }
  const real = await fs.realpath(head);
  return real === null ? null : path.join(real, ...tail);
}

/** 经 ys 成功改动了 /skills 下的东西（写完一个文件、删除、改名）；路径是 ys 上的虚拟路径。 */
export interface YsChange {
  op: "write" | "remove" | "rename";
  path: string;
  /** 改名的目标。 */
  to?: string;
}

/** 技能库在 ys 视图里的样子（ys-home.md §4）：清单之外的文件不是内容，不出现在视图里。 */
export interface YsSkillView {
  /** 已登记的（用户目录里的）技能名。 */
  names(): string[];
  /** 一个技能清单里的文件（相对路径）；没登记返回 null。 */
  files(name: string): string[] | null;
}

/** 应用在 ys 视图里的样子（apps.md §4）：只有登记过的应用看得见。 */
export interface YsAppView {
  names(): string[];
}

export interface YsHooks {
  skills?: YsSkillView;
  apps?: YsAppView;
  /** 合成的只读文件（ys-map 的 SYNTHETIC_FILES）：文件名 → 现算的内容。 */
  files?: Record<string, () => string>;
  /** `ys:/apps/<名>/.status.json` 的内容（也是合成的）；应用不存在返回 null。 */
  appStatus?: (app: string) => string | null;
  /** 整文件写入之前的校验（SKILL.md 的前置信息、mcp.json）：返回问题就拒绝写入，agent 当场看到原因。 */
  check?: (path: string, data: Buffer | string) => string | null;
  /** 哪些路径要过上面的校验：它们不能流式直写（流没法先校验），也不能大到不给校验。 */
  checked?: (path: string) => boolean;
  /** 改动完成之后调用；它出错不能让原来的写入失败。 */
  onChange?: (c: YsChange) => void;
}

/** 把几组钩子并成一组：视图与合成文件各取有的，写前校验取第一个报问题的，改动通知都发。 */
export function mergeYsHooks(...all: YsHooks[]): YsHooks {
  return {
    ...(all.some((h) => h.skills)
      ? { skills: all.find((h) => h.skills)?.skills as YsSkillView }
      : {}),
    ...(all.some((h) => h.apps)
      ? { apps: all.find((h) => h.apps)?.apps as YsAppView }
      : {}),
    ...(all.some((h) => h.appStatus)
      ? {
          appStatus: all.find((h) => h.appStatus)?.appStatus as (
            app: string,
          ) => string | null,
        }
      : {}),
    files: Object.assign({}, ...all.map((h) => h.files)),
    check: (p, data) => {
      for (const h of all) {
        const problem = h.check?.(p, data);
        if (problem) return problem;
      }
      return null;
    },
    checked: (p) => all.some((h) => h.checked?.(p)),
    onChange: (c) => {
      for (const h of all) h.onChange?.(c);
    },
  };
}

const SKILL_PATH = /^\/skills\/([^/]+)(?:\/(.+))?$/;
const APP_PATH = /^\/apps\/([^/]+)(?:\/(.+))?$/;
/** 应用目录本身（`/apps/<名>`）：它的列表里多一个合成的状态文件。 */
const APP_DIR = /^\/apps\/[^/]+$/;
// 改动通知只给登记库关心的路径：技能目录、mcp.json 与应用目录
const WATCHED = (p: string): boolean =>
  SKILL_PATH.test(p) || p === "/mcp.json" || APP_PATH.test(p);

export class YsEnv implements ExecEnv {
  readonly id = YS_ENV_ID;
  readonly kind = "virtual" as const;
  readonly os = "posix" as const;
  private readonly fs = new LocalFs();

  constructor(
    private readonly layout: YsLayout,
    private readonly hooks: YsHooks = {},
  ) {}

  /** 用户目录里的技能：只有清单里的文件（和通向它们的目录）看得见；别的路径都看得见。 */
  private listed(p: string): boolean {
    const app = APP_PATH.exec(normalizeYs(p));
    if (app) {
      // 只有登记过的应用看得见；仓库（.git）永远不可见
      if (!this.hooks.apps?.names().includes(app[1] as string)) return false;
      return !(app[2] ?? "").split("/").includes(".git");
    }
    const skills = this.hooks.skills;
    const m = SKILL_PATH.exec(normalizeYs(p));
    if (!skills || !m || isBuiltinSkill(m[1] as string)) return true;
    const files = skills.files(m[1] as string);
    if (files === null) return false;
    const rel = m[2];
    return (
      rel === undefined ||
      files.some((f) => f === rel || f.startsWith(`${rel}/`))
    );
  }

  private changed(c: YsChange): void {
    if (!WATCHED(normalizeYs(c.path)) && !WATCHED(normalizeYs(c.to ?? "")))
      return;
    try {
      this.hooks.onChange?.({
        ...c,
        path: normalizeYs(c.path),
        ...(c.to === undefined ? {} : { to: normalizeYs(c.to) }),
      });
    } catch {}
  }

  homedir = async () => "/";

  /** 挂载里的真实路径；落在范围外（含符号链接逃出、悬空）返回 null。follow=false 时不跟随最后一段。 */
  private async inside(m: YsMount, follow: boolean): Promise<string | null> {
    const fence = await realOrAncestor(this.fs, m.fence);
    if (fence === null) return null;
    let target: string | null;
    if (follow) target = await realOrAncestor(this.fs, m.real);
    else {
      const parent = await realOrAncestor(this.fs, path.dirname(m.real));
      target =
        parent === null ? null : path.join(parent, path.basename(m.real));
    }
    return target !== null && isInside(fence, target) ? m.real : null;
  }

  private async realOf(p: string, follow = true): Promise<string | null> {
    const r = resolveYs(this.layout, p);
    if (r.kind !== "mount" || !this.listed(p)) return null;
    return await this.inside(r.mount, follow);
  }

  /** 可写的目标：只读挂载与未知路径抛错（权限层先拦过，这是第二道）。 */
  private async writable(p: string, follow = true): Promise<string> {
    const access = ysAccessOf(p);
    if (access.kind === "readonly") throw fsError("EACCES", access.why);
    if (!this.listed(p) && APP_PATH.test(normalizeYs(p)))
      throw fsError(
        "EACCES",
        `${normalizeYs(p)} is not in a registered app. Create one with app_create or app_register.`,
      );
    const r = resolveYs(this.layout, p);
    const real =
      r.kind === "mount" || r.kind === "skills"
        ? await this.inside(r.mount, follow)
        : null;
    if (real === null) throw fsError("EACCES", `${normalizeYs(p)} leaves ys.`);
    return real;
  }

  // 合成文件的内容；没有提供者（钩子没接）按不存在。
  private synthetic(p: string): Buffer | null {
    const r = resolveYs(this.layout, p);
    if (r.kind !== "synthetic") return null;
    // 应用里的状态文件（`apps/<名>/.status.json`）按应用现算，根上的按文件名
    const text = r.name.startsWith("apps/")
      ? this.hooks.appStatus?.(r.name.split("/")[1] as string)
      : this.hooks.files?.[r.name]?.();
    return text == null ? null : Buffer.from(text);
  }

  async stat(p: string): Promise<FileStat | null> {
    const r = resolveYs(this.layout, p);
    if (
      r.kind === "root" ||
      r.kind === "skills" ||
      r.kind === "apps" ||
      r.kind === "attachments"
    )
      return DIR_STAT;
    if (r.kind === "synthetic") {
      const data = this.synthetic(p);
      return data === null
        ? null
        : { ...FILE_STAT, size: data.length, mtimeMs: Date.now() };
    }
    const real = await this.realOf(p);
    return real === null ? null : this.fs.stat(real);
  }

  async lstat(p: string): Promise<FileStat | null> {
    const r = resolveYs(this.layout, p);
    if (r.kind === "synthetic") return await this.stat(p);
    if (
      r.kind === "root" ||
      r.kind === "skills" ||
      r.kind === "apps" ||
      r.kind === "attachments"
    )
      return DIR_STAT;
    const real = await this.realOf(p, false);
    return real === null ? null : this.fs.lstat(real);
  }

  async realpath(p: string): Promise<string | null> {
    const v = normalizeYs(p);
    const r = resolveYs(this.layout, v);
    if (
      r.kind === "root" ||
      r.kind === "skills" ||
      r.kind === "apps" ||
      r.kind === "attachments"
    )
      return v;
    if (r.kind === "synthetic") return this.synthetic(v) === null ? null : v;
    if (r.kind !== "mount" || !this.listed(v)) return null;
    const real = await this.inside(r.mount, true);
    if (real === null) return null;
    const target = await this.fs.realpath(real);
    const root = await realOrAncestor(this.fs, r.mount.root);
    if (target === null || root === null) return null;
    return path.posix.join(r.mount.prefix, path.relative(root, target));
  }

  // 链接目标原文是真实路径，不给。
  readlink = async (_p: string): Promise<string | null> => null;

  async readdir(p: string): Promise<DirEntry[]> {
    const r = resolveYs(this.layout, p);
    if (r.kind === "root") return await this.rootEntries();
    if (r.kind === "attachments") return [];
    if (r.kind === "skills") return await this.skillEntries();
    if (r.kind === "apps") return await this.appEntries();
    const real = await this.realOf(p);
    if (real === null) throw notFound(p);
    const v = normalizeYs(p);
    // 应用目录里多一个合成的状态文件：它不在磁盘上，应用存在时才有（并遮住磁盘上的同名文件）
    const syntheticStatus =
      APP_DIR.test(v) &&
      this.synthetic(path.posix.join(v, APP_STATUS_FILE)) !== null;
    const entries = (await this.fs.readdir(real)).filter(
      (e) =>
        this.listed(path.posix.join(v, e.name)) &&
        !(syntheticStatus && e.name === APP_STATUS_FILE),
    );
    if (syntheticStatus)
      entries.push({
        name: APP_STATUS_FILE,
        isDirectory: false,
        isSymlink: false,
      });
    return entries;
  }

  // 顶层：目录一律列出，文件只在真实文件存在时列。
  private async rootEntries(): Promise<DirEntry[]> {
    const files: DirEntry[] = [];
    for (const name of ROOT_FILES)
      if ((await this.stat(`/${name}`))?.isFile)
        files.push({ name, isDirectory: false, isSymlink: false });
    return [
      ...files,
      ...ROOT_DIRS.map((name) => ({
        name,
        isDirectory: true,
        isSymlink: false,
      })),
    ];
  }

  // 只列已登记且目录还在的应用
  private async appEntries(): Promise<DirEntry[]> {
    const names = this.hooks.apps?.names() ?? [];
    const entries = await this.fs
      .readdir(path.join(this.layout.home, "apps"))
      .catch(() => []);
    return entries
      .filter((e) => e.isDirectory && names.includes(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // 内置技能（随包）叠在全局技能（用户目录）上；用户目录里占用保留名的不显示。
  private async skillEntries(): Promise<DirEntry[]> {
    const read = async (dir: string): Promise<DirEntry[]> =>
      await this.fs.readdir(dir).catch(() => []);
    const builtin = await read(path.join(this.layout.packageDir, "skills"));
    const registered = this.hooks.skills?.names();
    const user = (await read(path.join(this.layout.home, "skills"))).filter(
      (e) =>
        !isBuiltinSkill(e.name) &&
        (registered === undefined || registered.includes(e.name)),
    );
    return [...builtin, ...user].sort((a, b) => a.name.localeCompare(b.name));
  }

  async readFile(p: string): Promise<Buffer> {
    const synthetic = this.synthetic(p);
    if (synthetic) return synthetic;
    const real = await this.realOf(p);
    if (real === null) throw notFound(p);
    return await this.fs.readFile(real);
  }

  async readStream(
    p: string,
    range?: { start: number; end: number },
  ): Promise<Readable> {
    const synthetic = this.synthetic(p);
    if (synthetic)
      return Readable.from([
        range ? synthetic.subarray(range.start, range.end + 1) : synthetic,
      ]);
    const real = await this.realOf(p);
    if (real === null) throw notFound(p);
    return await this.fs.readStream(real, range);
  }

  async writeFile(p: string, data: Buffer | string): Promise<void> {
    const real = await this.writable(p);
    const problem = this.hooks.check?.(normalizeYs(p), data);
    if (problem) throw fsError("EINVAL", problem);
    await this.fs.writeFile(real, data);
    this.changed({ op: "write", path: p });
  }

  async writeStream(p: string, opts?: WriteOptions): Promise<Writable> {
    const real = await this.writable(p);
    if (this.hooks.checked?.(normalizeYs(p)))
      return await this.checkedStream(p, real, opts);
    const stream = await this.fs.writeStream(real, opts);
    stream.once("finish", () => this.changed({ op: "write", path: p }));
    return stream;
  }

  // 要整文件校验的路径（SKILL.md、mcp.json）：先在内存里收齐，校验通过才落盘，同 writeFile
  private async checkedStream(
    p: string,
    real: string,
    opts?: WriteOptions,
  ): Promise<Writable> {
    if (opts?.exclusive && (await this.fs.lstat(real)))
      throw fsError("EEXIST", `${p} already exists.`);
    const chunks: Buffer[] = [];
    let size = 0;
    return new Writable({
      write: (chunk: Buffer, _enc, done) => {
        size += chunk.length;
        if (size > CHECKED_MAX)
          return done(
            fsError("EINVAL", `${p} is larger than ${CHECKED_MAX} bytes.`),
          );
        chunks.push(chunk);
        done();
      },
      final: (done) => {
        this.writeFile(p, Buffer.concat(chunks)).then(() => done(), done);
      },
    });
  }

  async mkdirp(p: string, mode?: number): Promise<void> {
    // 合成的目录本来就在：write 工具写文件前会先 mkdir 它的父目录。写 /AGENTS.md 时父目录是 /，
    // 它背后的 ysHome 在全新安装上还没有，在这里建出来。
    const r = resolveYs(this.layout, p);
    if (r.kind === "root") return await this.fs.mkdirp(this.layout.home);
    if (r.kind === "attachments") return;
    await this.fs.mkdirp(await this.writable(p), mode);
  }

  async rename(from: string, to: string): Promise<void> {
    const a = resolveYs(this.layout, from);
    const b = resolveYs(this.layout, to);
    // 只在同一个可写子树内改名：跨子树等于绕过各自的授权
    if (
      a.kind !== "mount" ||
      b.kind !== "mount" ||
      a.mount.access.kind !== "grant" ||
      b.mount.access.kind !== "grant" ||
      a.mount.access.grant !== b.mount.access.grant
    )
      throw fsError(
        "EACCES",
        "Rename needs both paths in the same writable part of ys.",
      );
    const source = await this.writable(from, false);
    const target = await this.writable(to);
    // transfer 先写临时文件再 rename 过来：校验要在挪进来之前做，同整文件写入一样
    const st = await this.fs.lstat(source);
    if (st?.isFile && this.hooks.checked?.(normalizeYs(to))) {
      if (st.size > CHECKED_MAX)
        throw fsError("EINVAL", `${to} is larger than ${CHECKED_MAX} bytes.`);
      const problem = this.hooks.check?.(
        normalizeYs(to),
        await this.fs.readFile(source),
      );
      if (problem) throw fsError("EINVAL", problem);
    }
    await this.fs.rename(source, target);
    this.changed({ op: "rename", path: from, to });
  }

  async remove(p: string, recursive = false): Promise<void> {
    const real = await this.writable(p, false);
    // 子树的根（整个技能库、整个工作流目录）与 mcp.json（删了等于清空所有 MCP 登记，要清空就写空的 mcpServers）不许一把删掉
    if (["/skills", "/workflows", "/mcp.json"].includes(normalizeYs(p)))
      throw fsError("EACCES", `${normalizeYs(p)} itself cannot be removed.`);
    // 应用只在界面里删（连带它的任务怎么处理要用户定）
    if (/^\/apps\/[^/]+$/.test(normalizeYs(p)))
      throw fsError(
        "EACCES",
        `${normalizeYs(p)} is an app: apps are deleted by the user in the Apps page, not by agents.`,
      );
    await this.fs.remove(real, recursive);
    this.changed({ op: "remove", path: p });
  }

  async exec(
    _command: string,
    _cwd: string,
    _opts: ExecOptions,
  ): Promise<{ exitCode: number }> {
    throw new Error("This virtual environment does not run commands.");
  }
}
