// 构建（docs/model/apps.md §7）：只管「跑一次 app.yaml 的 build.command」，不认识应用服务、不碰进程与转发。
// 经 sh -c 在应用目录里执行，独立进程组、全局一次只跑一个（排队 FIFO）；日志覆盖写到调用方给的路径，超时按组杀。
import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { TailLog } from "../schedule/tail-log.js";
import { duration, REAL_CLOCK } from "./health.js";
import { baseEnv, type Clock, KILL_AFTER_MS } from "./process.js";

export interface BuildSpec {
  command: string;
  /** 应用目录（绝对路径）。 */
  cwd: string;
  /** 注入为 APP_DATA；构建不拿应用的 env 与密码库变量。 */
  dataDir: string;
  /** 日志文件的绝对路径，每次构建覆盖。 */
  logFile: string;
  /** 缺省 BUILD_TIMEOUT_MS。 */
  timeoutMs?: number;
}

export interface BuildResult {
  ok: boolean;
  /** 英文一句话；ok 时为 null。 */
  error: string | null;
  /** 日志末尾约 2KB。 */
  logTail: string;
}

export const BUILD_TIMEOUT_MS = 15 * 60_000;
const LOG_BYTES = 1024 * 1024;
const TAIL_BYTES = 2048;

/** 排队或正在跑的一个构建。 */
interface Job {
  name: string;
  spec: BuildSpec;
  resolve(result: BuildResult): void;
  cancelled: boolean;
  /** 正在跑时：对进程组发 SIGTERM，KILL_AFTER_MS 后仍在就 SIGKILL；还在排队时为 null。 */
  stop: (() => void) | null;
}

const fail = (error: string, logTail = ""): BuildResult => ({
  ok: false,
  error,
  logTail,
});

/** 日志对象：应用在构建期间被删掉时，写盘与落尾静默失败，不让异常抛到事件循环里。 */
function tailLog(file: string): TailLog {
  const log = new TailLog(file, LOG_BYTES);
  const quiet =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args);
      } catch {
        // 应用目录已经删了
      }
    };
  log.write = quiet(log.write.bind(log));
  log.sync = quiet(log.sync.bind(log));
  log.close = quiet(log.close.bind(log));
  return log;
}

/** 日志末尾 max 字节；读不了返回空串。 */
function tailOf(file: string, max = TAIL_BYTES): string {
  try {
    const bytes = readFileSync(file);
    return bytes.subarray(Math.max(0, bytes.length - max)).toString("utf8");
  } catch {
    return "";
  }
}

export class BuildRunner {
  private readonly spawnChild: typeof nodeSpawn;
  private readonly clock: Clock;
  /** 排队等着跑的；全局串行，按入队顺序跑。 */
  private readonly waiting: Job[] = [];
  /** 正在跑的那个：cancel 要能碰到它（它已经不在排队里）。 */
  private current: Job | null = null;
  private draining = false;

  constructor(deps: { spawn?: typeof nodeSpawn; clock?: Clock } = {}) {
    this.spawnChild = deps.spawn ?? nodeSpawn;
    this.clock = deps.clock ?? REAL_CLOCK;
  }

  /** 排到队尾跑一次构建；被 cancel 时返回 `{ ok: false, error: "cancelled" }`。 */
  run(name: string, spec: BuildSpec): Promise<BuildResult> {
    return new Promise<BuildResult>((resolve) => {
      this.waiting.push({ name, spec, resolve, cancelled: false, stop: null });
      void this.drain();
    });
  }

  /** 杀掉该应用在跑 / 排队的构建；被取消的 run 立刻返回 `cancelled`。 */
  cancel(name: string): void {
    // 排队的直接出队：不必等别人那次构建跑完
    for (let i = this.waiting.length - 1; i >= 0; i--)
      if (this.waiting[i]?.name === name)
        this.waiting.splice(i, 1)[0]?.resolve(fail("cancelled"));
    if (this.current?.name === name) {
      this.current.cancelled = true;
      this.current.stop?.();
    }
  }

  /** 正在跑或排队。 */
  running(name: string): boolean {
    return (
      this.current?.name === name ||
      this.waiting.some((job) => job.name === name)
    );
  }

  /** 依次跑完排队的构建；同时在跑的永远只有一个。 */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const job = this.waiting.shift();
        if (job === undefined) break;
        this.current = job;
        try {
          job.resolve(await this.exec(job));
        } finally {
          this.current = null;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private exec(job: Job): Promise<BuildResult> {
    const { spec } = job;
    if (job.cancelled) return Promise.resolve(fail("cancelled"));
    return new Promise<BuildResult>((resolve) => {
      // 每次构建覆盖旧日志；应用可能在构建期间被删掉，写不进去也不影响结论
      const log = tailLog(spec.logFile);
      const timeoutMs = spec.timeoutMs ?? BUILD_TIMEOUT_MS;
      let done = false;
      let timedOut = false;
      let killTimer: unknown = null;
      const finish = (res: BuildResult): void => {
        if (done) return;
        done = true;
        if (killTimer !== null) this.clock.clearTimeout(killTimer);
        killTimer = null;
        job.stop = null;
        log.close();
        resolve(res);
      };

      let child: ReturnType<typeof nodeSpawn>;
      try {
        child = this.spawnChild("sh", ["-c", spec.command], {
          cwd: spec.cwd,
          // 只有基础白名单与 APP_DATA：构建不拿应用的 env 与密码库变量
          env: { ...baseEnv(), APP_DATA: spec.dataDir },
          // 独立进程组：超时与取消都按组杀，不留孤儿
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        log.close();
        resolve(
          fail(
            `could not start the build: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }

      const pid = child.pid ?? 0;
      const killGroup = (signal: NodeJS.Signals): void => {
        if (pid <= 0) return;
        try {
          process.kill(-pid, signal);
        } catch {
          // 进程组早就不在了
        }
      };
      // SIGTERM 之后 KILL_AFTER_MS 仍在就 SIGKILL（与进程层一致）
      job.stop = () => {
        killGroup("SIGTERM");
        if (killTimer !== null) return;
        killTimer = this.clock.setTimeout(() => {
          killTimer = null;
          killGroup("SIGKILL");
        }, KILL_AFTER_MS);
      };
      const deadline = this.clock.setTimeout(() => {
        timedOut = true;
        job.stop?.();
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => log.write(chunk));
      child.stderr?.on("data", (chunk: Buffer) => log.write(chunk));
      child.on("error", (err) => {
        this.clock.clearTimeout(deadline);
        const code = (err as NodeJS.ErrnoException).code;
        finish(
          fail(
            code === "ENOENT"
              ? "sh: command not found, so the build could not be started"
              : `could not start the build: ${code === undefined ? err.message : `${code}: ${err.message}`}`,
          ),
        );
      });
      child.on("close", (code, signal) => {
        this.clock.clearTimeout(deadline);
        // 最新的输出还在内存里：先落盘再读尾部
        log.sync();
        const tail = tailOf(spec.logFile);
        if (job.cancelled) return finish(fail("cancelled"));
        if (timedOut)
          return finish(
            fail(`build timed out after ${duration(timeoutMs)}`, tail),
          );
        if (signal !== null)
          return finish(fail(`killed by signal ${signal}`, tail));
        if (code !== 0)
          return finish(
            fail(
              `build exited with code ${code === null ? "unknown" : code}`,
              tail,
            ),
          );
        finish({ ok: true, error: null, logTail: tail });
      });
    });
  }
}
