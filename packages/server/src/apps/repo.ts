// 应用目录的 git 仓库（docs/model/apps.md §2）：运行时数据、依赖与本地配置不进仓库（Server 的固定排除写在
// .git/info/exclude 里）；agent 改应用时由服务去抖提交，提交信息带来源会话，用户在界面里看历史并回退。
// 应用总在 Server 本机，所以直接 execFile，不经 ExecEnv。
// git 不可用或不是仓库时一律退化成「没有历史」，不抛错。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  type CanvasCommit,
  formatSubject,
  parseSubject,
} from "../canvas/git.js";
import { SERVER_EXCLUDES } from "./fileset.js";

export { formatSubject, parseSubject };
export type AppCommit = CanvasCommit;

const run = promisify(execFile);
const TIMEOUT_MS = 15_000;
const SHA_RE = /^[0-9a-f]{7,40}$/;

/** 传给 git 的 rev（`origin/<分支>` 这类）：字符集受限、不以 - 开头、不含 ..，避免选项注入。 */
const safeRev = (rev: string): boolean =>
  /^[\w./-]+$/.test(rev) && !rev.startsWith("-") && !rev.includes("..");
/** 传给 git 的仓库内路径：不许为空、不许以 - 开头。 */
const safeFile = (file: string): boolean =>
  file !== "" && !file.startsWith("-") && !file.includes("\0");

/** 不依赖机器上的 git 配置：提交者身份、路径引号、签名都固定。 */
const CONFIG = [
  "-c",
  "user.name=Yuanshu Apps",
  "-c",
  "user.email=apps@yuanshu.local",
  "-c",
  "core.quotepath=off",
  "-c",
  "commit.gpgsign=false",
];

export class AppRepo {
  constructor(private readonly dir: string) {}

  private async git(args: string[]): Promise<{ ok: boolean; out: string }> {
    try {
      const { stdout } = await run(
        "git",
        ["-C", this.dir, ...CONFIG, ...args],
        {
          timeout: TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      return { ok: true, out: stdout };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  }

  /** 目录自己的仓库（不是往上找到的别人的）。 */
  isRepo(): boolean {
    return existsSync(path.join(this.dir, ".git"));
  }

  /** init，并写 .git/info/exclude；返回是否可用。 */
  async init(extra?: readonly string[]): Promise<boolean> {
    if (!this.isRepo()) {
      const r = await this.git(["init", "-q"]);
      if (!r.ok) return false;
    }
    this.writeExclude(extra);
    return true;
  }

  /**
   * Server 的固定排除加调用方补的行（构建产物等），写进 .git/info/exclude：
   * .gitignore 是 agent 写的、进仓库的；这一份只在本地，不跟着应用走。
   */
  writeExclude(extra?: readonly string[]): void {
    const dir = path.join(this.dir, ".git", "info");
    mkdirSync(dir, { recursive: true });
    const lines = [
      "# The harness wrote this file; edit .gitignore instead.",
      ...SERVER_EXCLUDES,
      ...(extra ?? []),
    ];
    writeFileSync(path.join(dir, "exclude"), `${lines.join("\n")}\n`);
  }

  /** add -A 后提交；没有改动返回 null，成功返回短 sha。合并停在冲突上时不提交（否则会把标记记进历史）。 */
  async commitAll(message: string): Promise<string | null> {
    if (!this.isRepo() || this.merging()) return null;
    const added = await this.git(["add", "-A"]);
    if (!added.ok) return null;
    const done = await this.git(["commit", "-q", "-m", message]);
    if (!done.ok) return null;
    const head = await this.git(["rev-parse", "--short", "HEAD"]);
    return head.ok ? head.out.trim() || null : null;
  }

  async dirty(): Promise<boolean> {
    if (!this.isRepo()) return false;
    const r = await this.git(["status", "--porcelain=v1", "-z"]);
    return r.ok && r.out !== "";
  }

  // ---- 来源与更新（docs/model/apps.md §8）：来源就是仓库里的 origin 与跟踪分支，库与 app.yaml 都不记它 ----

  /** 合并停在冲突上（.git/MERGE_HEAD 存在）：自动提交暂停，回退与 apply 拒绝。同步。 */
  merging(): boolean {
    return (
      this.isRepo() && existsSync(path.join(this.dir, ".git", "MERGE_HEAD"))
    );
  }

  /** HEAD 的完整提交号。 */
  async headSha(): Promise<string | null> {
    const r = await this.git(["rev-parse", "HEAD"]);
    const sha = r.ok ? r.out.trim() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /** remote.origin.url 的原样地址；本机创建的应用没有 origin，为 null。 */
  async originUrl(): Promise<string | null> {
    const r = await this.git(["config", "--get", "remote.origin.url"]);
    return r.ok ? r.out.trim() || null : null;
  }

  /** 当前分支；detached 时为 null。 */
  async branch(): Promise<string | null> {
    const r = await this.git(["symbolic-ref", "--short", "-q", "HEAD"]);
    return r.ok ? r.out.trim() || null : null;
  }

  /** 跟踪分支（`origin/<分支>`）；没有跟踪分支为 null。 */
  async upstream(): Promise<string | null> {
    const r = await this.git([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{u}",
    ]);
    return r.ok ? r.out.trim() || null : null;
  }

  /** 某个 rev 的完整提交号；不合法或不存在为 null。 */
  async revSha(rev: string): Promise<string | null> {
    if (!safeRev(rev)) return null;
    const r = await this.git(["rev-parse", "--verify", `${rev}^{commit}`]);
    const sha = r.ok ? r.out.trim() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /** 上游有、本地没有的提交，新到旧。 */
  async incoming(upstream: string, limit: number): Promise<AppCommit[]> {
    if (!safeRev(upstream)) return [];
    const r = await this.git([
      "log",
      "-n",
      String(Math.max(1, Math.floor(limit))),
      "--format=%H%x00%ct%x00%s",
      `HEAD..${upstream}`,
    ]);
    if (!r.ok) return [];
    const out: AppCommit[] = [];
    for (const line of r.out.split("\n")) {
      const [sha, secs, subject] = line.split("\0");
      if (sha && secs)
        out.push({ sha, ts: Number(secs) * 1000, subject: subject ?? "" });
    }
    return out;
  }

  /** 本地有、上游没有的提交数。 */
  async ahead(upstream: string): Promise<number> {
    if (!safeRev(upstream)) return 0;
    const r = await this.git(["rev-list", "--count", `${upstream}..HEAD`]);
    return r.ok ? Number(r.out.trim()) || 0 : 0;
  }

  /** 合并会改动的文件数。 */
  async changedFiles(upstream: string): Promise<number> {
    if (!safeRev(upstream)) return 0;
    const r = await this.git(["diff", "--name-only", `HEAD...${upstream}`]);
    return r.ok ? r.out.split("\n").filter((l) => l.trim() !== "").length : 0;
  }

  /** 某个 rev 里的文件内容（`git show rev:file`）；不存在为 null。 */
  async fileAt(rev: string, file: string): Promise<string | null> {
    if (!safeRev(rev) || !safeFile(file)) return null;
    const r = await this.git(["show", `${rev}:${file}`]);
    return r.ok ? r.out : null;
  }

  /** 仓库跟踪的文件（相对仓库根的 posix 路径）。 */
  async tracked(): Promise<string[]> {
    if (!this.isRepo()) return [];
    const r = await this.git(["ls-files", "-z"]);
    return r.ok ? r.out.split("\0").filter((f) => f !== "") : [];
  }

  /** 合并上游：成功、冲突（停在半途）或失败；output 带 git 的原话。 */
  async mergeUpstream(
    upstream: string,
    message: string,
  ): Promise<{ result: "merged" | "conflict" | "failed"; output: string }> {
    if (!safeRev(upstream)) return { result: "failed", output: "bad upstream" };
    const r = await this.git(["merge", "--no-edit", "-m", message, upstream]);
    if (r.ok) return { result: "merged", output: r.out };
    return {
      result: this.merging() ? "conflict" : "failed",
      output: r.out,
    };
  }

  /** 仍是未合并状态的路径（`--diff-filter=U`）。 */
  async conflicts(): Promise<string[]> {
    const r = await this.git(["diff", "--name-only", "--diff-filter=U", "--"]);
    return r.ok ? r.out.split("\n").filter((l) => l.trim() !== "") : [];
  }

  /** 这些文件里仍含冲突标记（以 <<<<<<< 或 >>>>>>> 开头的行）；文件不在了算没有。 */
  async withMarkers(files: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(path.join(this.dir, file), "utf8");
      } catch {
        continue;
      }
      if (/^(<<<<<<<|>>>>>>>)/m.test(text)) out.push(file);
    }
    return out;
  }

  /** 收尾一次合并：add -A 后提交；返回短 sha。 */
  async finishMerge(message: string): Promise<string | null> {
    if (!this.isRepo()) return null;
    const added = await this.git(["add", "-A"]);
    if (!added.ok) return null;
    const done = await this.git(["commit", "-m", message]);
    if (!done.ok) return null;
    const head = await this.git(["rev-parse", "--short", "HEAD"]);
    return head.ok ? head.out.trim() || null : null;
  }

  /** 放弃合并，回到合并之前。 */
  async abortMerge(): Promise<boolean> {
    if (!this.isRepo()) return false;
    return (await this.git(["merge", "--abort"])).ok;
  }

  /** 回到某个提交（工作区与 HEAD 一起）。 */
  async resetHard(rev: string): Promise<boolean> {
    if (!this.isRepo()) return false;
    return (await this.git(["reset", "--hard", rev])).ok;
  }

  async log(limit = 50): Promise<AppCommit[]> {
    if (!this.isRepo()) return [];
    const r = await this.git([
      "log",
      "-n",
      String(Math.max(1, Math.floor(limit))),
      "--format=%H%x00%ct%x00%s",
    ]);
    if (!r.ok) return [];
    const out: AppCommit[] = [];
    for (const line of r.out.split("\n")) {
      const [sha, secs, subject] = line.split("\0");
      if (sha && secs)
        out.push({ sha, ts: Number(secs) * 1000, subject: subject ?? "" });
    }
    return out;
  }

  /**
   * 把文件回退到某个提交的样子，并作为一个新提交记下来（历史不改写）；
   * 与当前一样没有变化返回 null，sha 不合法或不存在返回 false。
   */
  async restore(sha: string, message: string): Promise<string | null | false> {
    if (!SHA_RE.test(sha) || !this.isRepo()) return false;
    const known = await this.git(["cat-file", "-e", `${sha}^{commit}`]);
    if (!known.ok) return false;
    // 先把没提交的改动记下来，回退才不会丢它们
    await this.commitAll(formatSubject({ kind: "external" }, ""));
    const r = await this.git(["read-tree", "-u", "--reset", sha]);
    if (!r.ok) return false;
    return this.commitAll(message);
  }
}
