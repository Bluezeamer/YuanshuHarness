// 应用的 git 来源：写法识别、拒绝（凭据、npm、本地路径、子目录、ref 冲突）与 git 失败的翻译。
import { describe, expect, test } from "vitest";
import { HttpError } from "../lib/http-error.js";
import { GitError } from "../skills/git-fetch.js";
import { gitProblem, resolveSource } from "./source.js";

const resolved = (source: string, ref?: string) =>
  resolveSource(ref === undefined ? { source } : { source, ref });

const problem = (source: string, ref?: string): HttpError => {
  try {
    resolved(source, ref);
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error(`expected ${source} to be rejected`);
};

describe("resolveSource：认得出的写法", () => {
  test.each([
    ["https://github.com/acme/news", "github.com/acme/news", null],
    ["http://github.com/acme/news/", "github.com/acme/news", null],
    ["github.com/acme/news", "github.com/acme/news", null],
    ["acme/news", "github.com/acme/news", null],
    ["https://github.com/acme/news.git", "github.com/acme/news", null],
    ["github.com/acme/news.git", "github.com/acme/news", null],
    ["https://git.corp.io/team/news", "git.corp.io/team/news", null],
    ["git@github.com:acme/news.git", "github.com/acme/news", null],
    ["github.com/acme/news@v1", "github.com/acme/news", "v1"],
    ["https://gitlab.com/group/sub/news", "gitlab.com/group/sub/news", null],
  ])("%s", (raw, url, ref) => {
    expect(resolved(raw)).toEqual({ url, ref });
  });

  test("ref 只给一处就用它；两处一样也行", () => {
    expect(resolved("github.com/acme/news", "main")).toEqual({
      url: "github.com/acme/news",
      ref: "main",
    });
    expect(resolved("github.com/acme/news@v1", "v1")).toEqual({
      url: "github.com/acme/news",
      ref: "v1",
    });
  });
});

describe("resolveSource：拒绝的写法", () => {
  test.each([
    // 带用户名口令的地址
    ["https://user:pw@github.com/acme/news", "user name or password"],
    ["https://user@github.com/acme/news", "user name or password"],
    // 带端口
    ["https://github.com:8443/acme/news", "plain domain"],
    // npm 包名与本地目录
    ["code-review", "git repositories"],
    ["@acme/pi-skills@1.5.0", "git repositories"],
    ["./apps/news", "git repositories"],
    ["/srv/apps/news", "git repositories"],
    // 子目录（应用是仓库根）
    ["https://github.com/acme/news/tree/main/apps", "root of its repository"],
    ["..", "repository address"],
    ["", "repository address"],
  ])("%s", (raw, fragment) => {
    const e = problem(raw);
    expect(e.status).toBe(400);
    expect(e.code).toBe("bad_source");
    expect(e.message).toContain(fragment);
  });

  test("ref 冲突、非法 ref", () => {
    expect(problem("github.com/acme/news@v1", "main").message).toContain(
      "different versions",
    );
    expect(
      problem("github.com/acme/news", "--upload-pack=sh").message,
    ).toContain("not valid");
  });
});

describe("gitProblem：四种错误码", () => {
  test("network 带镜像提示", () => {
    const e = gitProblem(new GitError("network", "boom"), "github.com/o/r");
    expect(e).toMatchObject({ code: "source_unreachable", status: 502 });
    expect(e.message).toContain("Cannot reach github.com/o/r");
    expect(e.message).toContain("git config --global url.<mirror>.insteadOf");
  });

  test("not_found / timeout / failed", () => {
    expect(
      gitProblem(new GitError("not_found", "nope"), "github.com/o/r"),
    ).toMatchObject({ code: "source_not_found", status: 404 });
    const timeout = gitProblem(new GitError("timeout", "慢"), "github.com/o/r");
    expect(timeout).toMatchObject({ code: "source_timeout", status: 504 });
    expect(timeout.message).toContain("github.com/o/r");
    const failed = gitProblem(
      new GitError("failed", "fatal: bad object"),
      "github.com/o/r",
    );
    expect(failed).toMatchObject({ code: "source_failed", status: 500 });
    expect(failed.message).toBe("fatal: bad object");
  });

  test("不是 GitError 的错误原样转成 500", () => {
    const e = gitProblem(new Error("git is not installed"), "github.com/o/r");
    expect(e).toMatchObject({
      code: "source_failed",
      status: 500,
      message: "git is not installed",
    });
  });
});
