// script 任务的运行（schedule.md §4）：在目标主机上经 ExecEnv 执行，输出落到只留尾部的日志，退出码 0 为成功。
// 运行时没有审批：命令是创建时批准过的。
import { mkdirSync } from "node:fs";
import path from "node:path";
import { shq } from "../env/ssh.js";
import type { ExecEnv } from "../env/types.js";
import { type Reveal, resolveEntries } from "../mcp/resolve.js";
import type { RunContextOf, RunResult } from "./scheduler.js";
import { TailLog } from "./tail-log.js";

const SUMMARY_MAX = 500;

export interface ScriptRunnerDeps {
  /** 环境 id（`server` 已在创建时换成 `local`）→ 执行环境；不存在返回 null。 */
  env(hostId: string): ExecEnv | null;
  reveal: Reveal;
  dataDir: string;
  /** 应用的真实目录；挂在应用上的任务缺省在这里跑，并带上 APP_DATA。 */
  appDir?(name: string): string | null;
}

// command 原样交给 shell（可以写管道与重定向），args 逐个加引号追加在后面。
export function commandLine(command: string, args: string[]): string {
  return [command, ...args.map(shq)].join(" ");
}

export function scriptRunner(deps: ScriptRunnerDeps) {
  return async (ctx: RunContextOf<"script">): Promise<RunResult> => {
    const { task, run, signal } = ctx;
    const { spec } = task;
    const env = deps.env(spec.host);
    if (!env) throw new Error(`Host "${spec.host}" does not exist.`);
    const appDir = task.app === null ? null : (deps.appDir?.(task.app) ?? null);
    const vars = {
      ...resolveEntries(spec.env, deps.reveal),
      // 应用的数据目录：任务写、页面读
      ...(appDir === null ? {} : { APP_DATA: path.join(appDir, "data") }),
    };
    if (appDir !== null)
      mkdirSync(path.join(appDir, "data"), { recursive: true });
    // 本机的 exec 用给定的环境整个替换进程环境；ssh 的在登录环境之上叠加
    const merged =
      env.kind === "local"
        ? ({ ...process.env, ...vars } as Record<string, string>)
        : vars;
    const cwd = spec.cwd ?? appDir ?? (await defaultCwd(deps, env, task.id));
    const log = new TailLog(
      path.join(deps.dataDir, "schedule", "runs", `${run.id}.log`),
    );
    ctx.patch({ logPath: log.file });
    try {
      const { exitCode } = await env.exec(
        commandLine(spec.command, spec.args),
        cwd,
        {
          onData: (d) => log.write(d),
          signal,
          timeout: spec.timeoutSec,
          env: merged,
        },
      );
      return {
        status: exitCode === 0 ? "succeeded" : "failed",
        exitCode,
        logPath: log.file,
        summary: log.text(SUMMARY_MAX) || `exited with code ${exitCode}`,
      };
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("timeout:"))
        return {
          status: "timeout",
          exitCode: null,
          logPath: log.file,
          summary: `timed out after ${spec.timeoutSec}s`,
        };
      throw e;
    } finally {
      log.close();
    }
  };
}

// 没给 cwd：本机用任务自己的目录，远端用登录目录。
async function defaultCwd(
  deps: ScriptRunnerDeps,
  env: ExecEnv,
  taskId: string,
): Promise<string> {
  if (env.kind !== "local") return env.homedir();
  const dir = path.join(deps.dataDir, "schedule", "work", taskId);
  await env.mkdirp(dir);
  return dir;
}
