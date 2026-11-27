// dynamic 应用的进程层（docs/model/apps.md §7）：按给定的启动规格拉起一个进程并保活。
// 它不认识「应用」、不读 app.yaml、不碰转发与数据库：启动规格、端口、日志路径都由调用方给。
// 退出后按 1、2、4、8 秒退避重启，连续失败到上限就放弃；停止时按进程组杀，日志只留尾部。
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { HttpError } from "../lib/http-error.js";
import { TailLog } from "../schedule/tail-log.js";
import {
  duration,
  type Probe,
  probeOnce,
  REAL_CLOCK,
  waitReady,
} from "./health.js";

/** 一次启动的规格：由调用方每次（重）启动前现取，所以 app.yaml 改了下次启动就生效。 */
export interface LaunchSpec {
  command: string;
  args: string[];
  /** 绝对路径，进程的工作目录。 */
  cwd: string;
  /** 应用自己声明的环境变量（已解析好密码库引用的明文）。 */
  env: Record<string, string>;
  /** 应用的数据目录（绝对路径），注入为 APP_DATA。 */
  dataDir: string;
  /** 就绪条件（app.yaml 的 health）：给了就先探测再算 running；不给则 spawn 后直接 running。 */
  ready?: { path: string | null; timeoutMs: number };
}

/** starting：进程已起，等就绪探测通过（占并发名额、算「在跑」）。 */
export type Phase = "stopped" | "starting" | "running" | "backoff" | "gave-up";

export interface ProcessStatus {
  phase: Phase;
  /** 当前（或最近一次）进程的 pid；没起过为 null。 */
  pid: number | null;
  /** 当前（或最近一次）注入的 PORT；没起过为 null。 */
  port: number | null;
  /** 连续失败次数：每次退出都算一次，运行满 STABLE_MS 之后退出则从 1 重新数；stop() 后清零。 */
  failures: number;
  /** 本次 start() 以来自动重启的总次数。 */
  restarts: number;
  /** 当前进程的启动时间（ISO）；不在运行时为 null。 */
  startedAt: string | null;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  /** backoff 时下次重试的时间（ISO），否则 null。 */
  nextRetryAt: string | null;
  /** 最近一次失败的人话原因（英文，给界面与推送用）：起不来的 errno（如 `ENOENT: command not found: node`）、launch 返回的问题，或退出信息加日志最后几行；没有失败为 null。 */
  error: string | null;
}

export interface SupervisorDeps {
  /** 每次（重）启动前调用。返回字符串表示配置有问题（如 app.yaml 读不了）：不起进程，记一次失败，照常退避重试。 */
  launch(name: string): LaunchSpec | string;
  /** 给应用选一个监听端口（只绑 127.0.0.1）；每次启动调一次。 */
  pickPort(): Promise<number>;
  /** 日志文件的绝对路径（该目录由本模块建）。 */
  logFile(name: string): string;
  /** 连续失败达到 MAX_FAILURES、监督器放弃时调用一次。 */
  onGiveUp?(name: string, status: ProcessStatus): void;
  /** 任何状态变化（含放弃、停止）都调用；它出错不能影响监督。 */
  onChange?(name: string, status: ProcessStatus): void;
  /** 同时「在跑」（running 或 backoff）的应用数上限，缺省 8。 */
  maxRunning?: number;
  /** 只在测试里换：缺省用真实的时钟与 setTimeout。 */
  clock?: {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  /** 只在测试里换：缺省 node:child_process 的 spawn。 */
  spawn?: typeof import("node:child_process").spawn;
  /** 只在测试里换：SIGTERM 之后多久 SIGKILL，缺省 KILL_AFTER_MS。 */
  killAfterMs?: number;
  /** 只在测试里换：就绪探测，缺省 probeOnce。 */
  probe?: Probe;
}

export const MAX_FAILURES = 5;
export const STABLE_MS = 60_000;
export const BACKOFF_FIRST_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const KILL_AFTER_MS = 10_000;

/** 日志文件的上限：只留尾部。 */
const LOG_BYTES = 1024 * 1024;
/** 失败原因里附的日志：读末尾这么多字符，留最后 ERROR_LINES 行，每行截到 ERROR_LINE_MAX。 */
const ERROR_LOG_CHARS = 4096;
const ERROR_LINES = 5;
const ERROR_LINE_MAX = 200;
const DEFAULT_MAX_RUNNING = 8;

/** 占并发名额、算「在跑」的阶段：starting 与 running 一样，backoff 也占着额度。 */
const LIVE_PHASES = new Set<Phase>(["starting", "running", "backoff"]);

// 基础环境白名单：够启动一个普通程序（PATH、HOME、语言、时区、临时目录）与联网下载（代理、镜像变量），
// 不带 Server 的令牌与供应商密钥。HOME 不是秘密（应用与 Server 同一个系统用户），但 npm 等工具要靠它找配置与缓存。
const BASE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
]);
const BASE_ENV_PREFIXES = [
  "LC_",
  "npm_config_",
  "NPM_CONFIG_",
  "YARN_",
  "PIP_",
  "UV_",
  "PLAYWRIGHT_",
  "PUPPETEER_",
];

/** 基础环境白名单：只带 PATH、HOME、语言、时区、临时目录、代理与镜像变量；**不带** Server 的令牌与供应商密钥。 */
export function baseEnv(
  from: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(from)) {
    if (value === undefined) continue;
    if (
      BASE_ENV_KEYS.has(key) ||
      BASE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    )
      env[key] = value;
  }
  return env;
}

/** 在 127.0.0.1 上让系统分配一个空闲端口，探完立即关闭并返回端口号。 */
export async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("cannot resolve a free loopback port");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** 这一层与 health.ts 共用的时钟（测试换成假时钟）。 */
export type Clock = NonNullable<SupervisorDeps["clock"]>;

/** 一轮进程：一次 spawn 到它的退出事件之间。 */
interface Run {
  pid: number;
  startedMs: number;
  gen: number;
  settled: boolean;
  exited: Promise<void>;
  resolveExited: () => void;
  stableTimer: unknown;
  /** 在飞的就绪探测：换代、进程退出、停止都要中止它，不留悬挂定时器。 */
  readyAbort: AbortController | null;
  /** 就绪超时后 SIGTERM → SIGKILL 的定时器；进程退出了就不必再杀。 */
  killTimer: unknown;
}

/** 一个应用的全部状态；每次 start()/stop() 让 gen 加一，旧一代的异步步骤发现换代就收手。 */
interface Entry {
  phase: Phase;
  pid: number | null;
  port: number | null;
  failures: number;
  restarts: number;
  startedAt: string | null;
  lastExit: ProcessStatus["lastExit"];
  nextRetryAt: string | null;
  error: string | null;
  log: TailLog | null;
  run: Run | null;
  retry: unknown;
  gen: number;
  /** 在飞的 start()：双击只起一个进程。 */
  starting: Promise<void> | null;
  /** 在飞的 stop()：重复的 stop 等同一个收尾。 */
  stopping: Promise<void> | null;
  /** 最后一次 start() / stop() 的意思：两者交错时以它为准。 */
  desired: "run" | "stop";
  /** 等就绪的出队者：settled() 用。 */
  waiting: Array<() => void>;
}

const emptyEntry = (): Entry => ({
  phase: "stopped",
  pid: null,
  port: null,
  failures: 0,
  restarts: 0,
  startedAt: null,
  lastExit: null,
  nextRetryAt: null,
  error: null,
  log: null,
  run: null,
  retry: null,
  gen: 0,
  starting: null,
  stopping: null,
  desired: "stop",
  waiting: [],
});

/** 起不来的原因：`ENOENT` 说人话，其余带回 errno。 */
function spawnFailure(err: Error, command: string): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return `ENOENT: command not found: ${command}`;
  return code === undefined ? err.message : `${code}: ${err.message}`;
}

export class ProcessSupervisor {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: Clock;
  private readonly spawnChild: typeof nodeSpawn;
  private readonly probe: Probe;
  private readonly maxRunning: number;
  private readonly killAfterMs: number;

  constructor(private readonly deps: SupervisorDeps) {
    this.clock = deps.clock ?? REAL_CLOCK;
    this.spawnChild = deps.spawn ?? nodeSpawn;
    this.probe = deps.probe ?? probeOnce;
    this.maxRunning = deps.maxRunning ?? DEFAULT_MAX_RUNNING;
    this.killAfterMs = deps.killAfterMs ?? KILL_AFTER_MS;
  }

  /**
   * 拉起并保活。已在 running / backoff：什么都不做；stopped / gave-up：失败计数清零后重新开始。
   * 同时在跑的数量已到上限：抛 HttpError("too_many_apps", 英文消息, 409)（`../lib/http-error.js`）。
   */
  async start(name: string): Promise<void> {
    const entry = this.entryOf(name);
    entry.desired = "run";
    // 双击、stop 之后紧跟 start：等前一次收尾，再按最后一次的意思判
    while (entry.starting !== null) await entry.starting;
    if (entry.desired !== "run") return;
    if (LIVE_PHASES.has(entry.phase)) return;
    if (this.busyCount() >= this.maxRunning)
      throw new HttpError(
        "too_many_apps",
        `Too many apps are already running (limit ${this.maxRunning}).`,
        409,
      );
    entry.failures = 0;
    entry.restarts = 0;
    entry.error = null;
    // 同步占位：并发的另一路 start 在 busyCount 里看得到它
    let resolveStarted = () => {};
    entry.starting = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    try {
      await this.attempt(name, entry);
    } finally {
      entry.starting = null;
      this.releaseLog(entry);
      this.releaseWaiting(entry);
      resolveStarted();
    }
  }

  /** 取消退避、给进程组发 SIGTERM，KILL_AFTER_MS 后仍活着就 SIGKILL；进程退出后 resolve。stopped 时什么都不做。停止后 phase 为 stopped、failures 清零。 */
  async stop(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    entry.desired = "stop";
    // 前一次停止还在收尾时先等它：期间可能是新起的进程，就再停一轮
    while (entry.stopping !== null) await entry.stopping;
    if (entry.phase === "stopped" && entry.starting === null) return;
    const stopping = this.doStop(name, entry);
    entry.stopping = stopping;
    try {
      await stopping;
    } finally {
      if (entry.stopping === stopping) entry.stopping = null;
    }
  }

  async restart(name: string): Promise<void> {
    await this.stop(name);
    await this.start(name);
  }

  /** 没起过的应用返回 phase=stopped 的空状态。 */
  status(name: string): ProcessStatus {
    return this.snapshot(this.entries.get(name) ?? emptyEntry());
  }

  /** 等它离开 starting（running / backoff / gave-up / stopped）再给状态；不在 starting 也没有在飞的 start() 时立即返回。 */
  async settled(name: string): Promise<ProcessStatus> {
    const entry = this.entries.get(name);
    if (!entry) return this.status(name);
    while (entry.phase === "starting" || entry.starting !== null)
      await new Promise<void>((resolve) => entry.waiting.push(resolve));
    return this.snapshot(entry);
  }

  /** 只在 running 时返回当前 PORT，否则 null（转发层据此判断「应用没在运行」）。 */
  portOf(name: string): number | null {
    const entry = this.entries.get(name);
    return entry !== undefined && entry.phase === "running" ? entry.port : null;
  }

  /** 日志文件末尾的最多 maxBytes 字节（缺省 8192），按 utf8 解码；没有日志返回空串。 */
  tail(name: string, maxBytes = 8192): string {
    const log = this.entries.get(name)?.log ?? null;
    // 日志对象还活着时先落盘：最新的内容还在它的内存里
    log?.sync();
    try {
      const bytes = readFileSync(log?.file ?? this.deps.logFile(name));
      return bytes
        .subarray(Math.max(0, bytes.length - maxBytes))
        .toString("utf8");
    } catch {
      return "";
    }
  }

  /** 在跑（starting / running / backoff）的应用名。 */
  active(): string[] {
    return [...this.entries]
      .filter(([, entry]) => LIVE_PHASES.has(entry.phase))
      .map(([name]) => name);
  }

  /** 全部停止，Server 关闭时用。 */
  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.stop(name)));
  }

  private async doStop(name: string, entry: Entry): Promise<void> {
    // 先换代再停：在飞的 start() 走到 spawn 前会发现换代，退出事件也不会触发重启
    entry.gen += 1;
    if (entry.retry !== null) {
      this.clock.clearTimeout(entry.retry);
      entry.retry = null;
    }
    entry.phase = "stopped";
    entry.failures = 0;
    entry.startedAt = null;
    entry.nextRetryAt = null;
    const run = entry.run;
    if (run !== null) {
      run.readyAbort?.abort();
      this.clock.clearTimeout(run.stableTimer);
      if (run.pid > 0 && this.killGroup(run.pid, "SIGTERM")) {
        const timer = this.clock.setTimeout(() => {
          this.killGroup(run.pid, "SIGKILL");
          // 整组杀了还没退出（有孙进程逃出进程组、管道不关）：不再无限期等下去
          this.drop(entry, run);
        }, this.killAfterMs);
        await run.exited;
        this.clock.clearTimeout(timer);
      } else {
        // 没起来（spawn 报错中）或进程组已不在：当作已退出
        this.drop(entry, run);
      }
    }
    // 等收尾期间又有人 start 了：新的一轮还在用这个日志对象，releaseLog 会放过它
    this.releaseLog(entry);
    this.releaseWaiting(entry);
    this.changed(name, entry);
  }

  /** 进程组已经不在了：直接收尾这一轮，之后迟到的退出事件按 settled 忽略。 */
  private drop(entry: Entry, run: Run): void {
    run.settled = true;
    run.readyAbort?.abort();
    this.clock.clearTimeout(run.stableTimer);
    if (run.killTimer !== null) this.clock.clearTimeout(run.killTimer);
    run.killTimer = null;
    if (entry.run === run) entry.run = null;
    run.resolveExited();
  }

  private entryOf(name: string): Entry {
    const existing = this.entries.get(name);
    if (existing !== undefined) return existing;
    const created = emptyEntry();
    this.entries.set(name, created);
    return created;
  }

  /** 在跑的应用数加上在飞的新应用：上限按它算，一批并发 start 也超不过去。 */
  private busyCount(): number {
    let count = 0;
    for (const entry of this.entries.values())
      if (entry.starting !== null || LIVE_PHASES.has(entry.phase)) count += 1;
    return count;
  }

  /** 走一步启动：取规格、取端口、spawn。任何一步出问题都记一次失败，不往外抛。 */
  private async attempt(name: string, entry: Entry): Promise<void> {
    const gen = entry.gen;
    try {
      const spec = this.deps.launch(name);
      if (typeof spec === "string") {
        this.fail(name, entry, gen, spec);
        return;
      }
      // 同一个应用多次重启共用一个日志文件（TailLog 新建会覆盖文件，所以跨重启只建一次）
      entry.log ??= new TailLog(this.deps.logFile(name), LOG_BYTES);
      const port = await this.deps.pickPort();
      // stop() 在这期间换了代：别再把进程拉起来，否则就是孤儿
      if (entry.gen !== gen) return;
      const child = this.spawnChild(spec.command, spec.args, {
        cwd: spec.cwd,
        // 应用声明的变量覆盖基础白名单；注入项最后写，应用改不了
        env: {
          ...baseEnv(),
          ...spec.env,
          PORT: String(port),
          APP_DATA: spec.dataDir,
        },
        // 独立进程组：Server 崩溃与信号不牵连应用，停止时对 -pid 发信号杀整组
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.attach(name, entry, spec, child, port, gen);
    } catch (err) {
      this.fail(
        name,
        entry,
        gen,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private attach(
    name: string,
    entry: Entry,
    spec: LaunchSpec,
    child: ChildProcess,
    port: number,
    gen: number,
  ): void {
    const startedMs = this.clock.now();
    let resolveExited = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    const run: Run = {
      pid: child.pid ?? 0,
      startedMs,
      gen,
      settled: false,
      exited,
      resolveExited,
      stableTimer: null,
      readyAbort: spec.ready === undefined ? null : new AbortController(),
      killTimer: null,
    };
    entry.run = run;
    entry.phase = spec.ready === undefined ? "running" : "starting";
    entry.pid = child.pid ?? entry.pid;
    entry.port = port;
    entry.startedAt = new Date(startedMs).toISOString();
    entry.nextRetryAt = null;
    child.stdout?.on("data", (chunk: Buffer) => entry.log?.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => entry.log?.write(chunk));
    // error 与 close 都可能来（起不来时先 error、再 close），settle 里按 settled 去重。
    // 用 close 不用 exit：close 要等 stdout / stderr 也关上，既保证失败说明能带上最后几行，
    // 也意味着「这一族进程都退完了」（应用自己起的同组孙进程会继承这两个管道）。
    child.on("error", (err) =>
      this.settle(
        name,
        entry,
        run,
        null,
        null,
        spawnFailure(err, spec.command),
      ),
    );
    child.on("close", (code, signal) =>
      this.settle(name, entry, run, code, signal, null),
    );
    // 跑满 STABLE_MS，上一次失败的说明就不算数了
    run.stableTimer = this.clock.setTimeout(() => {
      if (entry.run !== run || entry.error === null) return;
      entry.error = null;
      this.changed(name, entry);
    }, STABLE_MS);
    this.changed(name, entry);
    if (spec.ready !== undefined)
      void this.awaitReady(name, entry, run, port, spec.ready);
  }

  /**
   * 就绪探测：通过才算 running；超时算一次失败（杀进程组后照样退避），进程先退出就交给 settle。
   * stop、换代、进程先退出都中止探测，不留悬挂定时器。
   */
  private async awaitReady(
    name: string,
    entry: Entry,
    run: Run,
    port: number,
    ready: { path: string | null; timeoutMs: number },
  ): Promise<void> {
    const result = await waitReady(
      { port, path: ready.path },
      {
        timeoutMs: ready.timeoutMs,
        probe: this.probe,
        clock: this.clock,
        signal: run.readyAbort?.signal,
      },
    );
    // 被 stop / 换代 / 进程先退出中止：那些路径自己收尾，这里什么都不做
    if (result.error === "aborted") return;
    if (entry.run !== run || entry.gen !== run.gen || run.settled) return;
    if (result.ok) {
      if (entry.phase === "starting") {
        entry.phase = "running";
        this.releaseWaiting(entry);
        this.changed(name, entry);
      }
      return;
    }
    // 超时：当作一次失败。先换代：进程退出事件可能比这里更早到，不该再被算成一次退出失败
    entry.gen += 1;
    entry.failures += 1;
    entry.error = `health check failed: ${result.error ?? "no answer"} (waited ${duration(ready.timeoutMs)})`;
    entry.startedAt = null;
    this.terminate(entry, run);
    this.progress(name, entry, entry.gen);
  }

  /** 给进程组发 SIGTERM，killAfterMs 后仍活着就 SIGKILL；这一轮随后按 drop 收尾。 */
  private terminate(entry: Entry, run: Run): void {
    this.clock.clearTimeout(run.stableTimer);
    if (run.pid > 0 && this.killGroup(run.pid, "SIGTERM")) {
      run.killTimer = this.clock.setTimeout(() => {
        run.killTimer = null;
        this.killGroup(run.pid, "SIGKILL");
        this.drop(entry, run);
      }, this.killAfterMs);
    } else {
      this.drop(entry, run);
    }
  }

  private settle(
    name: string,
    entry: Entry,
    run: Run,
    code: number | null,
    signal: NodeJS.Signals | null,
    failure: string | null,
  ): void {
    if (run.settled) return;
    run.settled = true;
    run.readyAbort?.abort();
    this.clock.clearTimeout(run.stableTimer);
    if (run.killTimer !== null) this.clock.clearTimeout(run.killTimer);
    run.killTimer = null;
    // 迟到的旧进程：新的一轮已经接管，不碰当前状态
    const current = entry.run === run;
    if (current) {
      entry.run = null;
      entry.lastExit = {
        code,
        signal,
        at: new Date(this.clock.now()).toISOString(),
      };
      entry.startedAt = null;
    }
    // 被 stop() 顶掉的旧进程：不计数、不重启
    if (!current || entry.gen !== run.gen || !LIVE_PHASES.has(entry.phase)) {
      run.resolveExited();
      return;
    }
    if (this.clock.now() - run.startedMs >= STABLE_MS) entry.failures = 0;
    entry.failures += 1;
    entry.error = failure ?? this.exitFailure(entry, code, signal);
    this.progress(name, entry, run.gen);
    run.resolveExited();
  }

  /** 没起来的失败（launch 返回字符串、时钟与端口出错）：没有运行时长可算，直接记一次。 */
  private fail(name: string, entry: Entry, gen: number, message: string): void {
    if (entry.gen !== gen) return;
    entry.failures += 1;
    entry.error = message;
    entry.startedAt = null;
    this.progress(name, entry, gen);
  }

  /** 失败之后的去向：到上限就放弃，否则退避。 */
  private progress(name: string, entry: Entry, gen: number): void {
    if (entry.gen !== gen) return;
    if (entry.failures >= MAX_FAILURES) {
      entry.phase = "gave-up";
      entry.nextRetryAt = null;
      this.releaseLog(entry);
      this.releaseWaiting(entry);
      this.giveUp(name, entry);
      this.changed(name, entry);
      return;
    }
    entry.phase = "backoff";
    const delay = Math.min(
      BACKOFF_FIRST_MS * 2 ** (entry.failures - 1),
      BACKOFF_MAX_MS,
    );
    entry.nextRetryAt = new Date(this.clock.now() + delay).toISOString();
    this.releaseWaiting(entry);
    entry.retry = this.clock.setTimeout(
      () => this.retry(name, entry, gen),
      delay,
    );
    this.changed(name, entry);
  }

  private retry(name: string, entry: Entry, gen: number): void {
    entry.retry = null;
    if (entry.gen !== gen || entry.phase !== "backoff") return;
    entry.nextRetryAt = null;
    entry.restarts += 1;
    void this.attempt(name, entry);
  }

  /** 退出原因：一行退出信息，再附日志最后几行。 */
  private exitFailure(
    entry: Entry,
    code: number | null,
    signal: string | null,
  ): string {
    const head =
      code !== null
        ? `exited with code ${code}`
        : `killed by signal ${signal ?? "unknown"}`;
    const lines = (entry.log?.text(ERROR_LOG_CHARS) ?? "")
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== "")
      .slice(-ERROR_LINES)
      .map((line) => line.slice(0, ERROR_LINE_MAX));
    return lines.length === 0 ? head : [head, ...lines].join("\n");
  }

  private snapshot(entry: Entry): ProcessStatus {
    return {
      phase: entry.phase,
      pid: entry.pid,
      port: entry.port,
      failures: entry.failures,
      restarts: entry.restarts,
      startedAt: entry.startedAt,
      lastExit: entry.lastExit === null ? null : { ...entry.lastExit },
      nextRetryAt: entry.nextRetryAt,
      error: entry.error,
    };
  }

  /** 同一个应用的日志对象只在没有进程、也不会再重启（stopped / gave-up）时关，退避期间留着、跨重启共用。 */
  private releaseLog(entry: Entry): void {
    if (entry.run !== null || entry.starting !== null) return;
    if (entry.phase !== "stopped" && entry.phase !== "gave-up") return;
    this.closeLog(entry);
  }

  private closeLog(entry: Entry): void {
    entry.log?.close();
    entry.log = null;
  }

  /** 离开 starting 之后叫醒 settled() 的等待者。 */
  private releaseWaiting(entry: Entry): void {
    if (entry.phase === "starting" || entry.starting !== null) return;
    for (const resolve of entry.waiting.splice(0)) resolve();
  }

  private changed(name: string, entry: Entry): void {
    try {
      this.deps.onChange?.(name, this.snapshot(entry));
    } catch {
      // 听者出错不影响监督
    }
  }

  private giveUp(name: string, entry: Entry): void {
    try {
      this.deps.onGiveUp?.(name, this.snapshot(entry));
    } catch {
      // 听者出错不影响监督
    }
  }

  /** 对进程组发信号（detached 起的子进程自成一组，组号就是 pid）；进程组已不在返回 false。 */
  private killGroup(pid: number, signal: NodeJS.Signals): boolean {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // ESRCH：进程组早就不在了
      return false;
    }
  }
}
