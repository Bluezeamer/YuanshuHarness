// 健康探测（docs/model/apps.md §7）：就绪探测与运行中的周期探测都只经过这里。
// path 为 null 只查 127.0.0.1:port 能不能连上；有 path 发 GET 看状态码（200–399 算好，不跟随重定向）。
// waitReady 在启动时轮询到就绪或超时；HealthMonitor 只改显示，绝不重启或停止任何东西。
import { request } from "node:http";
import { connect } from "node:net";
import type { Clock } from "./process.js";

export interface ProbeTarget {
  port: number;
  /** null = 只检查端口能不能连上。 */
  path: string | null;
}

export interface ProbeResult {
  ok: boolean;
  /** 英文一句话；ok 时为 null。 */
  error: string | null;
}

export type Probe = (
  t: ProbeTarget,
  timeoutMs?: number,
) => Promise<ProbeResult>;

/** 单次探测的缺省超时：进程不应答时别让一次探测拖太久。 */
export const PROBE_TIMEOUT_MS = 3_000;

/** 缺省的就绪探测间隔。 */
const READY_INTERVAL_MS = 250;
/** 缺省的运行中探测周期。 */
const MONITOR_INTERVAL_MS = 30_000;
/** 连续失败这么多次才记 failing：容忍偶发的一次。 */
const FAIL_THRESHOLD = 2;

/** 真实时钟：本模块与 process.ts 共用这一份（测试换成假时钟）。 */
export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as NodeJS.Timeout | number | undefined),
};

/** 时长写成 3s / 150ms。 */
export const duration = (ms: number): string =>
  ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;

const noAnswer = (ms: number): string => `no answer within ${duration(ms)}`;

/** errno 说人话；其余带回原消息。 */
function reasonOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ECONNRESET") return "connection reset";
  if (code === "ETIMEDOUT") return "connection timed out";
  if (code === "EADDRNOTAVAIL") return "address not available";
  return err instanceof Error ? err.message : String(err);
}

/** 只查端口：建一条 TCP 连接，连上就算好。 */
function probePort(port: number, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (result: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: noAnswer(timeoutMs) }),
      timeoutMs,
    );
    timer.unref();
    socket.once("connect", () => finish({ ok: true, error: null }));
    socket.once("error", (err) => finish({ ok: false, error: reasonOf(err) }));
  });
}

/** 发一次 GET：只看状态码，响应体丢掉，不跟随重定向。 */
function probeHttp(
  port: number,
  path: string,
  timeoutMs: number,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      agent: false,
    });
    let done = false;
    const finish = (result: ProbeResult) => {
      if (done) return;
      done = true;
      req.destroy();
      resolve(result);
    };
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      res.destroy();
      if (status >= 200 && status < 400) finish({ ok: true, error: null });
      else finish({ ok: false, error: `GET ${path} returned ${status}` });
    });
    req.on("error", (err) => finish({ ok: false, error: reasonOf(err) }));
    req.setTimeout(timeoutMs, () =>
      finish({ ok: false, error: noAnswer(timeoutMs) }),
    );
    req.end();
  });
}

/** 真实探测：path 为 null 走 TCP，否则发 GET；缺省单次超时 3 秒。 */
export const probeOnce: Probe = (t, timeoutMs = PROBE_TIMEOUT_MS) =>
  t.path === null
    ? probePort(t.port, timeoutMs)
    : probeHttp(t.port, t.path, timeoutMs);

export interface WaitReadyOptions {
  /** 等多久算启动失败。 */
  timeoutMs: number;
  /** 两次探测之间等多久，缺省 250ms。 */
  intervalMs?: number;
  probe?: Probe;
  clock?: Clock;
  /** 中止（停止、换代、进程先退出）时立即返回 `{ ok: false, error: "aborted" }`。 */
  signal?: AbortSignal;
}

/** 轮询探测到 ok 或超时；超时给出最后那次探测的原因。 */
export function waitReady(
  t: ProbeTarget,
  o: WaitReadyOptions,
): Promise<ProbeResult> {
  const clock = o.clock ?? REAL_CLOCK;
  const probe = o.probe ?? probeOnce;
  const intervalMs = o.intervalMs ?? READY_INTERVAL_MS;
  const deadlineMs = clock.now() + o.timeoutMs;
  return new Promise<ProbeResult>((resolve) => {
    let done = false;
    let deadline: unknown = null;
    let attempt: unknown = null;
    let last: ProbeResult | null = null;
    const finish = (result: ProbeResult) => {
      if (done) return;
      done = true;
      clock.clearTimeout(deadline);
      if (attempt !== null) clock.clearTimeout(attempt);
      o.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, error: "aborted" });
    const timeout = () =>
      finish(last ?? { ok: false, error: noAnswer(o.timeoutMs) });
    const schedule = () => {
      const left = deadlineMs - clock.now();
      if (left <= 0) return timeout();
      attempt = clock.setTimeout(tick, Math.min(intervalMs, left));
    };
    const tick = () => {
      attempt = null;
      if (done) return;
      // 单次探测不超过剩下的时间
      const left = Math.max(1, deadlineMs - clock.now());
      void (async () => {
        try {
          return await probe(t, Math.min(PROBE_TIMEOUT_MS, left));
        } catch (err) {
          return { ok: false, error: reasonOf(err) };
        }
      })().then((result) => {
        if (done) return;
        if (result.ok) return finish(result);
        last = result;
        schedule();
      });
    };
    if (o.signal?.aborted) return onAbort();
    o.signal?.addEventListener("abort", onAbort);
    deadline = clock.setTimeout(timeout, o.timeoutMs);
    tick();
  });
}

export interface HealthInfo {
  state: "ok" | "failing";
  /** 这次探测的时间（ISO）。 */
  checkedAt: string;
  error: string | null;
}

export interface MonitorTarget {
  name: string;
  port: number;
  path: string | null;
}

export interface MonitorOptions {
  /** 要探测的应用；每个周期现取，不再出现的就是不再在跑。 */
  targets(): MonitorTarget[];
  probe?: Probe;
  /** 探测周期，缺省 30 秒。 */
  intervalMs?: number;
  clock?: Clock;
  /** 某个应用的显示状态变了；清掉记录时 info 为 null。 */
  onChange?(name: string, info: HealthInfo | null): void;
}

/** 运行中周期探测：只改显示，绝不重启或停止应用。 */
export class HealthMonitor {
  private readonly clock: Clock;
  private readonly probe: Probe;
  private readonly intervalMs: number;
  private readonly records = new Map<
    string,
    { info: HealthInfo | null; fails: number }
  >();
  private timer: unknown = null;
  /** 是否在跑：start 之后到 stop 之前为 true。 */
  private active = false;
  /** 启动 / 停止都加一：在飞的一轮结果发现换代就丢掉。 */
  private gen = 0;

  constructor(private readonly deps: MonitorOptions) {
    this.clock = deps.clock ?? REAL_CLOCK;
    this.probe = deps.probe ?? probeOnce;
    this.intervalMs = deps.intervalMs ?? MONITOR_INTERVAL_MS;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.cycle(this.gen + 1);
  }

  /** 现在就探一轮（应用刚就绪时：别等下一个周期才有结论），下一轮从此刻重新计时。 */
  kick(): void {
    if (!this.active) return;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.cycle(this.gen + 1);
  }

  stop(): void {
    this.active = false;
    this.gen += 1;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** 某个应用最近的探测结论；没探到（还没探、刚清了记录）为 null。 */
  info(name: string): HealthInfo | null {
    const info = this.records.get(name)?.info ?? null;
    return info === null ? null : { ...info };
  }

  private cycle(gen: number): void {
    this.gen = gen;
    const targets = this.deps.targets();
    const live = new Set(targets.map((t) => t.name));
    for (const name of [...this.records.keys()])
      if (!live.has(name)) {
        this.records.delete(name);
        this.changed(name, null);
      }
    void Promise.all(targets.map((t) => this.probeOne(gen, t))).then(() => {
      if (this.gen !== gen) return;
      this.timer = this.clock.setTimeout(() => {
        this.timer = null;
        this.cycle(gen);
      }, this.intervalMs);
    });
  }

  private async probeOne(gen: number, t: MonitorTarget): Promise<void> {
    const result = await this.probe(
      { port: t.port, path: t.path },
      PROBE_TIMEOUT_MS,
    ).catch(
      (err: unknown): ProbeResult => ({ ok: false, error: reasonOf(err) }),
    );
    if (this.gen !== gen) return;
    const record = this.records.get(t.name);
    const state = record?.info?.state ?? null;
    const checkedAt = new Date(this.clock.now()).toISOString();
    if (result.ok) {
      this.records.set(t.name, {
        info: { state: "ok", checkedAt, error: null },
        fails: 0,
      });
      if (state !== "ok") this.changed(t.name, this.info(t.name));
      return;
    }
    const fails = (record?.fails ?? 0) + 1;
    if (fails < FAIL_THRESHOLD) {
      // 一次失败先不动显示：偶发的一次不算
      this.records.set(t.name, { info: record?.info ?? null, fails });
      return;
    }
    this.records.set(t.name, {
      info: { state: "failing", checkedAt, error: result.error },
      fails,
    });
    if (state !== "failing") this.changed(t.name, this.info(t.name));
  }

  private changed(name: string, info: HealthInfo | null): void {
    try {
      this.deps.onChange?.(name, info);
    } catch {
      // 听者出错不影响探测
    }
  }
}
