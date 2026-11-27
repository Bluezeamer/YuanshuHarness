// 应用目录的 git 仓库（docs/model/apps.md §2）：运行时数据、依赖与本地配置不进仓库（Server 的固定排除写在
// .git/info/exclude 里）；agent 改应用时由服务去抖提交，提交信息带来源会话，用户在界面里看历史并回退。
// 应用总在 Server 本机，所以直接 execFile，不经 ExecEnv。
// git 不可用或不是仓库时一律退化成「没有历史」，不抛错。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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

  /** add -A 后提交；没有改动返回 null，成功返回短 sha。 */
  async commitAll(message: string): Promise<string | null> {
    if (!this.isRepo()) return null;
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
