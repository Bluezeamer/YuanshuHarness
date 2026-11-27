// dynamic 应用的启动规格（docs/model/apps.md §7）：每次（重）启动前按 app.yaml 现读，所以改了启动命令下次启动就生效。
// env 里的密码库引用在这里取出明文；明文值原样给，不展开 `${VAR}`：应用的环境不从 Server 的环境里取任何东西。

import path from "node:path";
import type { Reveal } from "../mcp/resolve.js";
import type { LaunchSpec } from "./process.js";
import { readAppSpec } from "./spec.js";

export interface LaunchDeps {
  /** ysHome 的真实路径；应用在 `<home>/apps/<名>/`。 */
  home: string;
  reveal: Reveal;
}

/** 返回规格，或一句话的问题（app.yaml 读不了 / 不是 dynamic 应用 / 引用的密码库条目没了）。 */
export function appLaunch(
  deps: LaunchDeps,
): (name: string) => LaunchSpec | string {
  return (name) => {
    const dir = path.join(deps.home, "apps", name);
    const parsed = readAppSpec(dir, name);
    if ("problem" in parsed) return parsed.problem;
    const { manifest } = parsed.spec;
    if (manifest.type !== "dynamic")
      return "app.yaml type is not dynamic, so there is nothing to run.";
    const { run } = manifest;
    const env: Record<string, string> = {};
    for (const e of run.env) {
      if (e.secretId === undefined) {
        env[e.key] = e.value ?? "";
        continue;
      }
      const value = deps.reveal(e.secretId);
      if (value === null)
        return `env ${e.key}: the secret "${e.secretId}" does not exist.`;
      env[e.key] = `${e.prefix ?? ""}${value}`;
    }
    return {
      command: "sh",
      args: ["-c", run.start],
      cwd: run.cwd === null ? dir : path.join(dir, run.cwd),
      env,
      dataDir: path.join(dir, "data"),
      // 就绪条件来自 app.yaml 的 health（path、timeout 的缺省值在 manifest.ts 里填好）
      ready: {
        path: manifest.health.path,
        timeoutMs: manifest.health.timeoutMs,
      },
    };
  };
}
