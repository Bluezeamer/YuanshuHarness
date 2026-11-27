// 应用的 git 来源（docs/model/apps.md §8）：认出用户写的仓库地址、把 git 的失败翻成给模型看的英文一句话。
// 与技能的来源识别同一套写法（skills/source.ts 的 detectSource），但应用只收 git 仓库根，不收 npm、本地目录与子目录。
// 来源不落库、也不进 app.yaml：装好之后它就是应用仓库里的 origin 与跟踪分支。

import { HttpError } from "../lib/http-error.js";
import { GitError } from "../skills/git-fetch.js";
import { detectSource, isSafeRef } from "../skills/source.js";

/** 安装请求：仓库地址（任何常见写法）加可选的分支或标签。 */
export interface SourceRequest {
  source: string;
  ref?: string;
}

/** 解析出来的来源：url 是 host/owner/repo（不带协议），ref 为 null 表示默认分支。 */
export interface ResolvedSource {
  url: string;
  ref: string | null;
}

/** 来源视图（读自应用仓库）：url 是 origin 的原样地址；branch 为 null = 固定在标签（没有更新）。 */
export interface AppSourceView {
  url: string;
  branch: string | null;
  /** 短提交号 */
  commit: string;
  pinned: boolean;
}

// host 段必须是普通域名：同时挡掉带凭据的地址（user:pw@host）与带端口的写法。
const HOST_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const bad = (message: string) => new HttpError("bad_source", message, 400);

/**
 * 把请求里的来源解析成真正会用到的地址与 ref；不合法抛 400 bad_source。
 * ref 与来源里自带的分支 / 标签都给且不同就拒绝，只给一个就用它。
 */
export function resolveSource(req: SourceRequest): ResolvedSource {
  const detected = detectSource(req.source);
  if ("error" in detected)
    throw bad(
      "That is not a repository address; write it as https://host/owner/repo.",
    );
  if (detected.kind !== "git")
    throw bad(
      "Only git repositories can be installed; npm packages and local directories cannot.",
    );
  if (detected.subdir !== undefined)
    throw bad(
      "An app is the root of its repository; a subdirectory cannot be installed.",
    );
  const inline = detected.ref ?? null;
  const asked = req.ref ?? null;
  if (inline !== null && asked !== null && inline !== asked)
    throw bad("The address and ref name different versions; keep one of them.");
  const ref = asked ?? inline;
  if (ref !== null && !isSafeRef(ref))
    throw bad(
      "The ref (branch or tag) is not valid: letters, digits, dot, dash, slash and underscore only.",
    );
  // detectSource 只去掉了网页地址与 scp 形式的 .git，host/owner/repo 写法可能还带着
  const url = detected.spec.replace(/\.git$/i, "");
  const host = url.split("/")[0] ?? "";
  if (!HOST_RE.test(host))
    throw bad(
      "The address must be a plain domain such as github.com/owner/repo: no user name or password, no port.",
    );
  return { url, ref };
}

/** git 的失败翻成给模型看的英文：地址写出来，连不上时写明用 git 自己的 insteadOf 换镜像。 */
export function gitProblem(err: unknown, url: string): HttpError {
  if (!(err instanceof GitError)) {
    const message = err instanceof Error ? err.message : String(err);
    return new HttpError("source_failed", message, 500);
  }
  switch (err.code) {
    case "network":
      return new HttpError(
        "source_unreachable",
        `Cannot reach ${url}. Check the network, or point git at a mirror with: git config --global url.<mirror>.insteadOf https://${url}`,
        502,
      );
    case "not_found":
      return new HttpError(
        "source_not_found",
        `No repository at ${url}, or it has no such branch or tag.`,
        404,
      );
    case "timeout":
      return new HttpError(
        "source_timeout",
        `Fetching ${url} timed out. Check the network, or try again later.`,
        504,
      );
    default:
      return new HttpError("source_failed", err.message, 500);
  }
}
