// 健康探测（apps/health.ts）：probeOnce 用真的本地 TCP / HTTP 服务；waitReady 与 HealthMonitor 用假探测与假时钟。
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from "node:http";
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server as NetServer,
} from "node:net";
import { afterEach, expect, test } from "vitest";
import {
  HealthMonitor,
  type MonitorTarget,
  type Probe,
  type ProbeResult,
  probeOnce,
  waitReady,
} from "./health.js";

const servers: Array<NetServer | HttpServer> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    // 探测留下的连接不算：直接断开，别让 close 等它们
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** 起一个真的本地服务，返回它的端口（afterEach 关掉）。 */
async function listen(server: NetServer | HttpServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

/** 一个现在没人监听的端口：先绑一次拿到号，再关掉（不留常驻服务）。 */
async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// ---- 假时钟 ----

class FakeClock {
  private time = 1_700_000_000_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** 还挂着的定时器数：收尾时应当是 0。 */
  pending(): number {
    return this.timers.size;
  }

  /** 推进时间：到期的定时器按先后执行，回调里新排的也算。 */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      const first = due[0];
      if (first === undefined) break;
      const [id, timer] = first;
      this.timers.delete(id);
      this.time = timer.at;
      timer.fn();
      await flush();
    }
    this.time = target;
  }
}

const clockKit = () => {
  const clock = new FakeClock();
  return {
    clock,
    opts: {
      now: () => clock.now(),
      setTimeout: (fn: () => void, ms: number) => clock.setTimeout(fn, ms),
      clearTimeout: (handle: unknown) => clock.clearTimeout(handle),
    },
  };
};

// ---- probeOnce：真服务 ----

test("path 为 null：端口能连上就是 ok", async () => {
  const port = await listen(createTcpServer());
  expect(await probeOnce({ port, path: null }, 2000)).toEqual({
    ok: true,
    error: null,
  });
});

test("path 为 null：没人监听是 connection refused", async () => {
  const port = await freePort();
  expect(await probeOnce({ port, path: null }, 2000)).toEqual({
    ok: false,
    error: "connection refused",
  });
});

test("有 path：200 算 ok", async () => {
  const port = await listen(
    createHttpServer((req, res) => {
      res.writeHead(req.url === "/health" ? 200 : 404);
      res.end("hello");
    }),
  );
  expect(await probeOnce({ port, path: "/health" }, 2000)).toEqual({
    ok: true,
    error: null,
  });
});

test("有 path：3xx 也算 ok，不跟随重定向", async () => {
  const port = await listen(
    createHttpServer((_req, res) => {
      res.writeHead(301, { Location: "/elsewhere" });
      res.end();
    }),
  );
  expect(await probeOnce({ port, path: "/health" }, 2000)).toEqual({
    ok: true,
    error: null,
  });
});

test("有 path：503 带上请求路径与状态码", async () => {
  const port = await listen(
    createHttpServer((_req, res) => {
      res.writeHead(503);
      res.end();
    }),
  );
  expect(await probeOnce({ port, path: "/ready" }, 2000)).toEqual({
    ok: false,
    error: "GET /ready returned 503",
  });
});

test("有 path：连上但不回话算超时", async () => {
  const port = await listen(createHttpServer(() => {}));
  const result = await probeOnce({ port, path: "/health" }, 150);
  expect(result.ok).toBe(false);
  expect(result.error).toContain("no answer within");
});

// ---- waitReady：假探测与假时钟 ----

test("waitReady：先拒绝后通过，通过就停、不留定时器", async () => {
  const { clock, opts } = clockKit();
  const results: ProbeResult[] = [
    { ok: false, error: "connection refused" },
    { ok: false, error: "connection refused" },
    { ok: true, error: null },
  ];
  let calls = 0;
  const probe: Probe = async () =>
    results[calls++] ?? { ok: true, error: null };
  const waiting = waitReady(
    { port: 1, path: null },
    { timeoutMs: 5000, intervalMs: 250, probe, clock: opts },
  );
  await flush();
  expect(calls).toBe(1);
  await clock.advance(250);
  expect(calls).toBe(2);
  await clock.advance(250);
  expect(await waiting).toEqual({ ok: true, error: null });
  expect(calls).toBe(3);
  expect(clock.pending()).toBe(0);
});

test("waitReady：一直不通过就超时，原因取最后一次探测", async () => {
  const { clock, opts } = clockKit();
  const probe: Probe = async () => ({
    ok: false,
    error: "GET /health returned 503",
  });
  const waiting = waitReady(
    { port: 1, path: "/health" },
    { timeoutMs: 800, intervalMs: 250, probe, clock: opts },
  );
  await flush();
  await clock.advance(800);
  expect(await waiting).toEqual({
    ok: false,
    error: "GET /health returned 503",
  });
  expect(clock.pending()).toBe(0);
});

test("waitReady：超时之前一次都没探出结论，原因说明没应答", async () => {
  const { clock, opts } = clockKit();
  const probe: Probe = () => new Promise<ProbeResult>(() => {});
  const waiting = waitReady(
    { port: 1, path: null },
    { timeoutMs: 300, probe, clock: opts },
  );
  await flush();
  await clock.advance(300);
  expect(await waiting).toEqual({ ok: false, error: "no answer within 300ms" });
  expect(clock.pending()).toBe(0);
});

test("waitReady：signal 中止立即返回 aborted", async () => {
  const { clock, opts } = clockKit();
  const probe: Probe = async () => ({ ok: false, error: "connection refused" });
  const abort = new AbortController();
  const waiting = waitReady(
    { port: 1, path: null },
    { timeoutMs: 10_000, probe, clock: opts, signal: abort.signal },
  );
  await flush();
  abort.abort();
  expect(await waiting).toEqual({ ok: false, error: "aborted" });
  expect(clock.pending()).toBe(0);
});

// ---- HealthMonitor ----

interface MonitorKit {
  monitor: HealthMonitor;
  clock: FakeClock;
  changes: Array<{ name: string; state: string | null }>;
  calls: { count: number };
  targets: MonitorTarget[];
  result: { current: ProbeResult };
}

function monitorKit(intervalMs = 1000): MonitorKit {
  const { clock, opts } = clockKit();
  const changes: Array<{ name: string; state: string | null }> = [];
  const calls = { count: 0 };
  const targets: MonitorTarget[] = [
    { name: "demo", port: 4567, path: "/health" },
  ];
  const result = { current: { ok: true, error: null } as ProbeResult };
  const monitor = new HealthMonitor({
    targets: () => targets,
    probe: async () => {
      calls.count += 1;
      return result.current;
    },
    intervalMs,
    clock: opts,
    onChange: (name, info) =>
      changes.push({ name, state: info?.state ?? null }),
  });
  return { monitor, clock, changes, calls, targets, result };
}

/** 跑完当前这一轮探测，再走到下一轮。 */
const nextCycle = async (k: MonitorKit): Promise<void> => {
  await flush();
  await k.clock.advance(1000);
};

test("连续两次失败才记 failing：偶发一次不动显示", async () => {
  const k = monitorKit();
  k.result.current = { ok: false, error: "connection refused" };
  k.monitor.start();
  await flush();
  expect(k.monitor.info("demo")).toBeNull();
  expect(k.changes).toEqual([]);
  await nextCycle(k);
  expect(k.monitor.info("demo")).toEqual({
    state: "failing",
    checkedAt: new Date(k.clock.now()).toISOString(),
    error: "connection refused",
  });
  expect(k.changes).toEqual([{ name: "demo", state: "failing" }]);
  k.monitor.stop();
});

test("一次成功就回 ok；状态不变时不再 onChange", async () => {
  const k = monitorKit();
  k.result.current = { ok: false, error: "connection refused" };
  k.monitor.start();
  await nextCycle(k);
  expect(k.monitor.info("demo")?.state).toBe("failing");
  k.result.current = { ok: true, error: null };
  await nextCycle(k);
  expect(k.monitor.info("demo")).toEqual({
    state: "ok",
    checkedAt: new Date(k.clock.now()).toISOString(),
    error: null,
  });
  expect(k.changes.map((c) => c.state)).toEqual(["failing", "ok"]);
  const before = k.calls.count;
  await nextCycle(k);
  await nextCycle(k);
  expect(k.calls.count).toBe(before + 2);
  expect(k.changes).toHaveLength(2);
  k.monitor.stop();
});

test("好着时夹一次失败不算 failing；成功一次把失败计数清零", async () => {
  const k = monitorKit();
  k.monitor.start();
  await flush();
  expect(k.monitor.info("demo")?.state).toBe("ok");
  k.result.current = { ok: false, error: "blip" };
  await nextCycle(k);
  expect(k.monitor.info("demo")?.state).toBe("ok");
  k.result.current = { ok: true, error: null };
  await nextCycle(k);
  k.result.current = { ok: false, error: "blip" };
  await nextCycle(k);
  // 中间那次成功已经把计数清零：这一次失败还不足以记 failing
  expect(k.monitor.info("demo")?.state).toBe("ok");
  expect(k.changes.map((c) => c.state)).toEqual(["ok"]);
  k.monitor.stop();
});

test("不在 targets() 里了的应用：清掉记录并通知 null", async () => {
  const k = monitorKit();
  k.monitor.start();
  await flush();
  expect(k.monitor.info("demo")?.state).toBe("ok");
  k.targets.length = 0;
  await nextCycle(k);
  expect(k.monitor.info("demo")).toBeNull();
  expect(k.changes).toEqual([
    { name: "demo", state: "ok" },
    { name: "demo", state: null },
  ]);
  k.monitor.stop();
});

test("一轮里探测没回来时 stop：结果不再改动状态，也不再排下一轮", async () => {
  const { clock, opts } = clockKit();
  const changes: Array<string | null> = [];
  let release = (_r: ProbeResult) => {};
  const monitor = new HealthMonitor({
    targets: () => [{ name: "demo", port: 1, path: null }],
    probe: () =>
      new Promise<ProbeResult>((resolve) => {
        release = resolve;
      }),
    intervalMs: 1000,
    clock: opts,
    onChange: (_name, info) => changes.push(info?.state ?? null),
  });
  monitor.start();
  await flush();
  monitor.stop();
  release({ ok: true, error: null });
  await flush();
  expect(monitor.info("demo")).toBeNull();
  expect(changes).toEqual([]);
  expect(clock.pending()).toBe(0);
});

test("stop 之后不再探测，start 可以再来一轮", async () => {
  const k = monitorKit();
  k.monitor.start();
  await flush();
  expect(k.calls.count).toBe(1);
  k.monitor.stop();
  await k.clock.advance(60_000);
  expect(k.calls.count).toBe(1);
  expect(k.clock.pending()).toBe(0);
  k.monitor.start();
  await flush();
  expect(k.calls.count).toBe(2);
  await nextCycle(k);
  expect(k.calls.count).toBe(3);
  k.monitor.stop();
});

test("kick：立刻探一轮并让下一轮从此刻重新计时；没 start 时不动", async () => {
  const k = monitorKit();
  k.monitor.kick();
  await flush();
  expect(k.calls.count).toBe(0);
  k.monitor.start();
  await flush();
  expect(k.calls.count).toBe(1);
  await k.clock.advance(400);
  k.monitor.kick();
  await flush();
  expect(k.calls.count).toBe(2);
  // 距这次 kick 不到一个周期：不再探；满一个周期才探
  await k.clock.advance(700);
  await flush();
  expect(k.calls.count).toBe(2);
  await k.clock.advance(300);
  await flush();
  expect(k.calls.count).toBe(3);
  k.monitor.stop();
});

test("探测抛错按失败算", async () => {
  const { clock, opts } = clockKit();
  const changes: Array<string | null> = [];
  const monitor = new HealthMonitor({
    targets: () => [{ name: "demo", port: 1, path: null }],
    probe: async () => {
      throw new Error("boom");
    },
    intervalMs: 1000,
    clock: opts,
    onChange: (_name, info) => changes.push(info?.state ?? null),
  });
  monitor.start();
  await flush();
  await clock.advance(1000);
  expect(monitor.info("demo")).toEqual({
    state: "failing",
    checkedAt: new Date(clock.now()).toISOString(),
    error: "boom",
  });
  expect(changes).toEqual(["failing"]);
  monitor.stop();
  expect(clock.pending()).toBe(0);
});

test("onChange 出错不影响下一轮", async () => {
  const { clock, opts } = clockKit();
  const monitor = new HealthMonitor({
    targets: () => [{ name: "demo", port: 1, path: null }],
    probe: async () => ({ ok: true, error: null }),
    intervalMs: 1000,
    clock: opts,
    onChange: () => {
      throw new Error("listener boom");
    },
  });
  monitor.start();
  await flush();
  await clock.advance(1000);
  expect(monitor.info("demo")?.state).toBe("ok");
  monitor.stop();
});
