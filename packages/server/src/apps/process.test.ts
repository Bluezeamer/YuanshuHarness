// 进程监督器（apps/process.ts）：真子进程测关键路径（起、停止、杀进程组、杀不动就 SIGKILL、起不来、日志），
// 假时钟与假 spawn 测退避、放弃、稳定清零、上限与并发。脚本都自带兜底定时器，不会留下常驻进程。
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import type { ProbeResult } from "./health.js";
import {
  BACKOFF_FIRST_MS,
  baseEnv,
  freeLoopbackPort,
  KILL_AFTER_MS,
  type LaunchSpec,
  MAX_FAILURES,
  ProcessSupervisor,
  STABLE_MS,
  type SupervisorDeps,
} from "./process.js";

vi.setConfig({ testTimeout: 20_000 });

type SpawnFn = NonNullable<SupervisorDeps["spawn"]>;

const supervisors: ProcessSupervisor[] = [];
const keep = (sv: ProcessSupervisor): ProcessSupervisor => {
  supervisors.push(sv);
  return sv;
};

afterEach(async () => {
  // 先停干净再还原 process.kill：假 spawn 的进程靠它退出
  await Promise.all(supervisors.splice(0).map((sv) => sv.stopAll()));
  vi.restoreAllMocks();
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function until(
  cond: () => boolean,
  ms = 8000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const last = <T>(items: T[]): T => {
  const item = items[items.length - 1];
  if (item === undefined) throw new Error("empty list");
  return item;
};

const outputLine = (text: string, prefix: string): string =>
  text.split("\n").find((line) => line.startsWith(prefix)) ?? "";

// ---- 真子进程 ----

interface RealKit {
  sv: ProcessSupervisor;
  dir: string;
  name: string;
}

function realKit(
  name: string,
  lines: string[],
  options: { env?: Record<string, string>; killAfterMs?: number } = {},
): RealKit {
  const dir = makeTmpDir("yuanshu-apps-");
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const spec: LaunchSpec = {
    command: process.execPath,
    args: ["-e", lines.join("\n")],
    cwd: dir,
    env: options.env ?? {},
    dataDir,
  };
  const sv = keep(
    new ProcessSupervisor({
      launch: () => spec,
      pickPort: freeLoopbackPort,
      logFile: (app) => path.join(dir, app, "run.log"),
      killAfterMs: options.killAfterMs,
    }),
  );
  return { sv, dir, name };
}

// 脚本都带兜底退出，测试中途失败也不会留下常驻进程
const EXIT_LATER = "setTimeout(() => process.exit(3), 15000);";
const LISTEN = [
  'const http = require("node:http");',
  'http.createServer((q, r) => r.end("ok"))',
  '  .listen(Number(process.env.PORT), "127.0.0.1", () => process.stdout.write("ready\\n"));',
];

test("起得来就是 running：PORT 与 APP_DATA 读得到，应用的 PORT 覆盖不了，Server 的密钥不继承", async () => {
  const k = realKit(
    "demo",
    [
      EXIT_LATER,
      "const seen = {",
      "  PORT: process.env.PORT,",
      "  APP_DATA: process.env.APP_DATA,",
      "  OWN: process.env.APP_OWN,",
      "  secret: process.env.SECRET_TOKEN ?? null,",
      "  server: process.env.YUANSHU_TOKEN ?? null,",
      "  key: process.env.ANTHROPIC_API_KEY ?? null,",
      "  path: Boolean(process.env.PATH),",
      "};",
      'process.stdout.write("ENV " + JSON.stringify(seen) + "\\n");',
      ...LISTEN,
    ],
    { env: { PORT: "1", APP_OWN: "yes" } },
  );
  process.env.SECRET_TOKEN = "leak";
  process.env.YUANSHU_TOKEN = "leak";
  process.env.ANTHROPIC_API_KEY = "leak";
  try {
    await k.sv.start(k.name);
    await until(() => k.sv.tail(k.name).includes("ready"), 8000, "ready");
    const status = k.sv.status(k.name);
    expect(status.phase).toBe("running");
    expect(status.failures).toBe(0);
    expect(status.startedAt).not.toBeNull();
    expect(k.sv.portOf(k.name)).toBe(status.port);
    expect(k.sv.active()).toEqual([k.name]);
    const pid = status.pid as number;
    expect(alive(pid)).toBe(true);

    const seen = JSON.parse(
      outputLine(k.sv.tail(k.name), "ENV ").slice(4),
    ) as Record<string, unknown>;
    expect(seen.OWN).toBe("yes");
    expect(seen.PORT).toBe(String(status.port));
    expect(seen.APP_DATA).toBe(path.join(k.dir, "data"));
    expect(seen.secret).toBeNull();
    expect(seen.server).toBeNull();
    expect(seen.key).toBeNull();
    expect(seen.path).toBe(true);

    await k.sv.stop(k.name);
    expect(k.sv.status(k.name).phase).toBe("stopped");
    expect(k.sv.portOf(k.name)).toBeNull();
    await until(() => !alive(pid), 8000, "process exit");
  } finally {
    delete process.env.SECRET_TOKEN;
    delete process.env.YUANSHU_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("stop 杀整个进程组：子进程再 spawn 的孙进程也死", async () => {
  const k = realKit("tree", [
    EXIT_LATER,
    'const { spawn } = require("node:child_process");',
    "const g = spawn(process.execPath,",
    '  ["-e", "setTimeout(() => process.exit(0), 15000)"], { stdio: "ignore" });',
    'process.stdout.write("GRAND " + g.pid + "\\n");',
    ...LISTEN,
  ]);
  await k.sv.start(k.name);
  await until(() => k.sv.tail(k.name).includes("ready"), 8000, "ready");
  const grand = Number(outputLine(k.sv.tail(k.name), "GRAND ").slice(6));
  const pid = k.sv.status(k.name).pid as number;
  expect(alive(grand)).toBe(true);
  await k.sv.stop(k.name);
  await until(() => !alive(pid) && !alive(grand), 8000, "group exit");
});

test("忽略 SIGTERM 的进程在 killAfterMs 后被 SIGKILL", async () => {
  const k = realKit(
    "stubborn",
    [EXIT_LATER, 'process.on("SIGTERM", () => {});', ...LISTEN],
    { killAfterMs: 300 },
  );
  await k.sv.start(k.name);
  // 等它把 SIGTERM 处理函数装上，否则 SIGTERM 直接按默认动作杀掉，测不到 SIGKILL
  await until(() => k.sv.tail(k.name).includes("ready"), 8000, "ready");
  const pid = k.sv.status(k.name).pid as number;
  const started = Date.now();
  await k.sv.stop(k.name);
  expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  await until(() => !alive(pid), 8000, "SIGKILL");
  expect(k.sv.status(k.name).phase).toBe("stopped");
});

test("命令不存在：error 带 ENOENT，进入退避", async () => {
  const dir = makeTmpDir("yuanshu-apps-");
  const sv = keep(
    new ProcessSupervisor({
      launch: () => ({
        command: "yuanshu-no-such-command-xyz",
        args: [],
        cwd: dir,
        env: {},
        dataDir: dir,
      }),
      pickPort: freeLoopbackPort,
      logFile: (name) => path.join(dir, name, "run.log"),
    }),
  );
  await sv.start("missing");
  await until(() => sv.status("missing").phase === "backoff", 8000, "backoff");
  const status = sv.status("missing");
  expect(status.failures).toBe(1);
  expect(status.error).toContain("ENOENT");
  expect(status.error).toContain("yuanshu-no-such-command-xyz");
  expect(status.nextRetryAt).not.toBeNull();
});

test("重启共用同一个日志文件：前后两次运行的输出都在", async () => {
  const k = realKit("loopy", [
    'process.stdout.write("run-output\\n");',
    "process.exit(0);",
  ]);
  const runs = () =>
    k.sv.tail(k.name, 64 * 1024).split("run-output").length - 1;
  await k.sv.start(k.name);
  await until(() => runs() >= 2, 12_000, "second run");
  expect(runs()).toBeGreaterThanOrEqual(2);
  // 只有这一个日志文件：重启不另建、也不清空
  expect(readdirSync(path.join(k.dir, k.name))).toEqual(["run.log"]);
});

test("日志超过上限只留尾部", async () => {
  const k = realKit("chatty", [
    'const fs = require("node:fs");',
    // 同步写：管道塞满时阻塞，不会像 process.exit 那样丢掉没写完的输出
    'fs.writeSync(1, "A".repeat(1000) + "\\n");',
    'fs.writeSync(1, "B".repeat(1100000) + "\\n");',
    "process.exit(0);",
  ]);
  await k.sv.start(k.name);
  await until(() => k.sv.status(k.name).phase !== "running", 12_000, "exit");
  await k.sv.stop(k.name);
  const log = k.sv.tail(k.name, 4 * 1024 * 1024);
  expect(log).not.toContain("AAAA");
  expect(log.trimEnd().endsWith("B".repeat(200))).toBe(true);
  // 默认只取末尾 8192 字节
  expect(k.sv.tail(k.name).length).toBeLessThanOrEqual(8192);
  expect(k.sv.tail(k.name).trimEnd().endsWith("B".repeat(100))).toBe(true);
});

// ---- 假时钟与假 spawn ----

interface FakeTimer {
  at: number;
  fn: () => void;
}

class FakeClock {
  private time = 1_700_000_000_000;
  private nextId = 1;
  private timers = new Map<number, FakeTimer>();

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

  /** 推进时间：到期的定时器按时间先后依次执行，回调里新排的也算。 */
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

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();

  constructor(readonly pid: number) {
    super();
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("close", code, signal);
  }

  print(text: string): void {
    this.stdout.emit("data", Buffer.from(text));
  }
}

interface FakeSpawned {
  env: Record<string, string>;
  child: FakeChild;
}

interface FakeKit {
  sv: ProcessSupervisor;
  clock: FakeClock;
  spawned: FakeSpawned[];
  gaveUp: Array<{ name: string; failures: number }>;
  /** onChange 被调用的次数 */
  changes: { count: number };
  /** 每次启动用的规格（就绪条件在这里改）。 */
  spec: LaunchSpec;
  /** 假探测：结论由用例给，hang 时永远不返回（模拟探测拖住进程）。 */
  probe: { current: ProbeResult; calls: number; hang: boolean };
  /** 对进程组发过的信号。 */
  kills: Array<{ pid: number; signal: string }>;
}

function fakeKit(overrides: Partial<SupervisorDeps> = {}): FakeKit {
  const dir = makeTmpDir("yuanshu-apps-");
  const clock = new FakeClock();
  const spawned: FakeSpawned[] = [];
  const children = new Map<number, FakeChild>();
  const gaveUp: Array<{ name: string; failures: number }> = [];
  const changes = { count: 0 };
  const probe = {
    current: { ok: true, error: null } as ProbeResult,
    calls: 0,
    hang: false,
  };
  const kills: Array<{ pid: number; signal: string }> = [];
  const spec: LaunchSpec = {
    command: "node",
    args: ["server.js"],
    cwd: dir,
    env: {},
    dataDir: path.join(dir, "data"),
  };
  const spawnFn = ((
    _command: string,
    _args: readonly string[],
    options: SpawnOptions,
  ) => {
    const child = new FakeChild(4000 + children.size);
    children.set(child.pid, child);
    spawned.push({ env: (options.env ?? {}) as Record<string, string>, child });
    return child as unknown as ChildProcess;
  }) as unknown as SpawnFn;
  // 假进程没有真的进程组：信号交给它自己收尾，别把信号发给宿主机上的同号进程
  vi.spyOn(process, "kill").mockImplementation(((
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => {
    const child = children.get(Math.abs(pid));
    if (child === undefined)
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    kills.push({ pid, signal: String(signal ?? "") });
    if (signal === "SIGTERM" || signal === "SIGKILL")
      setImmediate(() => child.exit(null, signal));
    return true;
  }) as typeof process.kill);
  const sv = keep(
    new ProcessSupervisor({
      launch: () => spec,
      pickPort: async () => 4567,
      logFile: (name) => path.join(dir, name, "run.log"),
      clock: {
        now: () => clock.now(),
        setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
        clearTimeout: (handle) => clock.clearTimeout(handle),
      },
      spawn: spawnFn,
      probe: async () => {
        probe.calls += 1;
        if (probe.hang) return new Promise<ProbeResult>(() => {});
        return probe.current;
      },
      onGiveUp: (name, status) => {
        gaveUp.push({ name, failures: status.failures });
      },
      onChange: () => {
        changes.count += 1;
      },
      ...overrides,
    }),
  );
  return { sv, clock, spawned, gaveUp, changes, spec, probe, kills };
}

// ---- 白名单与端口 ----

test("baseEnv 只带白名单里的变量：PATH 与镜像留下，Server 的令牌与密钥不留", () => {
  const env = baseEnv({
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    npm_config_registry: "https://registry.example",
    HTTPS_PROXY: "http://proxy.example:3128",
    SECRET_TOKEN: "leak",
    ANTHROPIC_API_KEY: "leak",
    YUANSHU_TOKEN: "leak",
    HOME: "/home/runner",
  });
  expect(env).toEqual({
    PATH: "/usr/bin",
    HOME: "/home/runner",
    LANG: "C.UTF-8",
    npm_config_registry: "https://registry.example",
    HTTPS_PROXY: "http://proxy.example:3128",
  });
});

test("freeLoopbackPort 给的端口能立刻绑上", async () => {
  const port = await freeLoopbackPort();
  expect(port).toBeGreaterThan(0);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ---- 退避、放弃与清零 ----

test("连续失败的退避是 1、2、4、8 秒，第 5 次放弃并只调一次 onGiveUp", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  expect(k.spawned).toHaveLength(1);
  const delays: number[] = [];
  for (let failures = 1; failures <= 4; failures += 1) {
    last(k.spawned).child.exit(1);
    await flush();
    const status = k.sv.status("demo");
    expect(status.phase).toBe("backoff");
    expect(status.failures).toBe(failures);
    const delay = Date.parse(status.nextRetryAt as string) - k.clock.now();
    delays.push(delay);
    await k.clock.advance(delay);
    expect(k.spawned).toHaveLength(failures + 1);
    expect(k.sv.status("demo").restarts).toBe(failures);
  }
  expect(delays).toEqual([
    BACKOFF_FIRST_MS,
    BACKOFF_FIRST_MS * 2,
    BACKOFF_FIRST_MS * 4,
    BACKOFF_FIRST_MS * 8,
  ]);
  last(k.spawned).child.exit(1);
  await flush();
  const status = k.sv.status("demo");
  expect(status.phase).toBe("gave-up");
  expect(status.failures).toBe(MAX_FAILURES);
  expect(status.nextRetryAt).toBeNull();
  expect(k.gaveUp).toEqual([{ name: "demo", failures: MAX_FAILURES }]);
  // 放弃之后不再重试，onGiveUp 也不再调
  await k.clock.advance(600_000);
  expect(k.spawned).toHaveLength(MAX_FAILURES);
  expect(k.gaveUp).toHaveLength(1);
  expect(k.sv.active()).toEqual([]);
});

test("放弃之后重新 start：计数清零，重新拉进程", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  for (let i = 0; i < MAX_FAILURES; i += 1) {
    last(k.spawned).child.exit(1);
    await flush();
    await k.clock.advance(60_000);
  }
  expect(k.sv.status("demo").phase).toBe("gave-up");
  await k.sv.start("demo");
  const status = k.sv.status("demo");
  expect(status.phase).toBe("running");
  expect(status.failures).toBe(0);
  expect(status.restarts).toBe(0);
  expect(status.error).toBeNull();
  expect(k.spawned).toHaveLength(MAX_FAILURES + 1);
});

test("跑满 STABLE_MS 再挂就重新从 1 数，error 清空", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  last(k.spawned).child.exit(1);
  await flush();
  expect(k.sv.status("demo").failures).toBe(1);
  await k.clock.advance(BACKOFF_FIRST_MS);
  expect(k.spawned).toHaveLength(2);
  await k.clock.advance(STABLE_MS);
  expect(k.sv.status("demo").error).toBeNull();
  last(k.spawned).child.exit(9);
  await flush();
  const status = k.sv.status("demo");
  expect(status.failures).toBe(1);
  expect(status.phase).toBe("backoff");
  expect(status.error).toBe("exited with code 9");
});

test("退出原因附日志最后 5 行，每行截到 200 字符", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  const child = last(k.spawned).child;
  child.print("dropped\nline-2\nline-3\nline-4\nline-5\nline-6\n");
  child.exit(2);
  await flush();
  const status = k.sv.status("demo");
  expect(status.error?.split("\n")).toEqual([
    "exited with code 2",
    "line-2",
    "line-3",
    "line-4",
    "line-5",
    "line-6",
  ]);
  expect(status.lastExit?.code).toBe(2);

  const long = fakeKit();
  await long.sv.start("demo");
  last(long.spawned).child.print(`${"x".repeat(300)}\n`);
  last(long.spawned).child.exit(2);
  await flush();
  expect(long.sv.status("demo").error?.split("\n")[1]).toBe("x".repeat(200));
});

test("被信号杀掉写 killed by signal", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  last(k.spawned).child.exit(null, "SIGSEGV");
  await flush();
  const status = k.sv.status("demo");
  expect(status.error).toBe("killed by signal SIGSEGV");
  expect(status.lastExit?.signal).toBe("SIGSEGV");
});

test("stop() 取消退避、失败计数清零，之后不再重启", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  last(k.spawned).child.exit(1);
  await flush();
  expect(k.sv.active()).toEqual(["demo"]);
  await k.sv.stop("demo");
  const status = k.sv.status("demo");
  expect(status.phase).toBe("stopped");
  expect(status.failures).toBe(0);
  expect(status.nextRetryAt).toBeNull();
  expect(k.sv.active()).toEqual([]);
  await k.clock.advance(600_000);
  expect(k.spawned).toHaveLength(1);
});

test("launch 返回字符串：不起进程，记一次失败，error 就是那句话", async () => {
  const message = "app.yaml cannot be parsed: bad manifest";
  const k = fakeKit({ launch: () => message });
  await k.sv.start("demo");
  const status = k.sv.status("demo");
  expect(k.spawned).toHaveLength(0);
  expect(status.phase).toBe("backoff");
  expect(status.failures).toBe(1);
  expect(status.error).toBe(message);
  expect(status.lastExit).toBeNull();
});

// ---- 就绪（starting）----

test("有 ready：spawn 后是 starting，探测通过才 running；期间 portOf 为 null", async () => {
  const k = fakeKit();
  k.spec.ready = { path: "/health", timeoutMs: 5000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  const starting = k.sv.status("demo");
  expect(starting.phase).toBe("starting");
  expect(starting.pid).not.toBeNull();
  expect(starting.port).toBe(4567);
  expect(starting.startedAt).not.toBeNull();
  // 没就绪就不给转发端口
  expect(k.sv.portOf("demo")).toBeNull();
  expect(k.sv.active()).toEqual(["demo"]);

  k.probe.current = { ok: true, error: null };
  await k.clock.advance(250);
  const running = k.sv.status("demo");
  expect(running.phase).toBe("running");
  expect(k.sv.portOf("demo")).toBe(4567);
  expect(k.changes.count).toBe(2);
});

test("探测超时：杀进程组、记一次失败、进入退避，error 以 health check failed: 开头", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 3000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  expect(k.sv.status("demo").phase).toBe("starting");
  await k.clock.advance(3000);
  await flush();
  const status = k.sv.status("demo");
  expect(status.phase).toBe("backoff");
  expect(status.failures).toBe(1);
  expect(status.error).toBe(
    "health check failed: connection refused (waited 3s)",
  );
  // 进程组收到了 SIGTERM
  expect(k.kills).toEqual([{ pid: -4000, signal: "SIGTERM" }]);
  expect(k.spawned).toHaveLength(1);
  // 退避到点后重新拉进程；这一轮探测通过就 running
  await k.clock.advance(BACKOFF_FIRST_MS);
  expect(k.spawned).toHaveLength(2);
  expect(k.sv.status("demo").phase).toBe("starting");
  k.probe.current = { ok: true, error: null };
  await k.clock.advance(250);
  const retried = k.sv.status("demo");
  expect(retried.phase).toBe("running");
  expect(retried.failures).toBe(1);
  expect(retried.restarts).toBe(1);
});

test("探测一直失败会一路退避到放弃", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 1000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  for (let i = 0; i < MAX_FAILURES; i += 1) {
    await k.clock.advance(1000);
    await flush();
    if (i < MAX_FAILURES - 1) await k.clock.advance(60_000);
  }
  const status = k.sv.status("demo");
  expect(status.phase).toBe("gave-up");
  expect(status.failures).toBe(MAX_FAILURES);
  expect(k.gaveUp).toEqual([{ name: "demo", failures: MAX_FAILURES }]);
});

test("starting 期间 stop()：中止探测，不留悬挂定时器，也不把停止算成失败", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 10_000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  await k.clock.advance(250);
  expect(k.probe.calls).toBeGreaterThan(1);
  await k.sv.stop("demo");
  const status = k.sv.status("demo");
  expect(status.phase).toBe("stopped");
  expect(status.failures).toBe(0);
  // 探测已被中止，定时器都清掉了：之后无论过多久都不再探测
  expect(k.clock.pending()).toBe(0);
  const calls = k.probe.calls;
  await k.clock.advance(60_000);
  expect(k.probe.calls).toBe(calls);
  expect(k.sv.status("demo").phase).toBe("stopped");
  expect(k.sv.status("demo").failures).toBe(0);
});

test("starting 期间进程自己退出：按退出失败处理，进 backoff", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 10_000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  last(k.spawned).child.print("boom\n");
  last(k.spawned).child.exit(7);
  await flush();
  const status = k.sv.status("demo");
  expect(status.phase).toBe("backoff");
  expect(status.failures).toBe(1);
  expect(status.error).toContain("exited with code 7");
  // 探测的定时器清干净了：只剩退避那一个
  expect(k.clock.pending()).toBe(1);
  // 探测已被中止：退避到点之前不再探测
  const calls = k.probe.calls;
  await k.clock.advance(BACKOFF_FIRST_MS - 100);
  expect(k.probe.calls).toBe(calls);
  expect(k.spawned).toHaveLength(1);
  // 退避到点重新拉起，新一轮照常探测
  await k.clock.advance(100);
  expect(k.spawned).toHaveLength(2);
  expect(k.sv.status("demo").phase).toBe("starting");
});

test("starting 占并发名额", async () => {
  const k = fakeKit({ maxRunning: 1 });
  k.spec.ready = { path: null, timeoutMs: 10_000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("a");
  expect(k.sv.status("a").phase).toBe("starting");
  await expect(k.sv.start("b")).rejects.toMatchObject({
    code: "too_many_apps",
  });
  expect(k.spawned).toHaveLength(1);
});

test("没有 ready 时直接 running（不等探测）", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  expect(k.sv.status("demo").phase).toBe("running");
  expect(k.sv.portOf("demo")).toBe(4567);
  expect(k.probe.calls).toBe(0);
});

test("settled()：不在 starting 时立即返回当前状态", async () => {
  const k = fakeKit();
  expect(await k.sv.settled("demo")).toMatchObject({ phase: "stopped" });
  await k.sv.start("demo");
  expect(await k.sv.settled("demo")).toMatchObject({ phase: "running" });
});

test("settled()：starting 时等探测通过", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 5000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  const waiting = k.sv.settled("demo");
  let done = false;
  void waiting.then(() => {
    done = true;
  });
  await flush();
  expect(done).toBe(false);
  k.probe.current = { ok: true, error: null };
  await k.clock.advance(250);
  expect((await waiting).phase).toBe("running");
});

test("settled()：starting 时等探测超时", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 1000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  const settled = k.sv.settled("demo");
  await k.clock.advance(1000);
  expect((await settled).phase).toBe("backoff");
});

test("settled()：starting 时进程先退出也返回", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 10_000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  const settled = k.sv.settled("demo");
  last(k.spawned).child.exit(1);
  await flush();
  expect((await settled).phase).toBe("backoff");
});

test("settled()：starting 时被 stop 也返回", async () => {
  const k = fakeKit();
  k.spec.ready = { path: null, timeoutMs: 10_000 };
  k.probe.current = { ok: false, error: "connection refused" };
  await k.sv.start("demo");
  const settled = k.sv.settled("demo");
  await k.sv.stop("demo");
  expect((await settled).phase).toBe("stopped");
});

// ---- 上限、并发与状态 ----

test("到上限抛 too_many_apps，对已在跑的 start 不抛", async () => {
  const k = fakeKit({ maxRunning: 1 });
  await k.sv.start("a");
  await expect(k.sv.start("b")).rejects.toMatchObject({
    code: "too_many_apps",
    status: 409,
  });
  await expect(k.sv.start("a")).resolves.toBeUndefined();
  expect(k.spawned).toHaveLength(1);
  expect(k.sv.status("b").phase).toBe("stopped");
  // 停掉之后额度回来了
  await k.sv.stop("a");
  await k.sv.start("b");
  expect(k.spawned).toHaveLength(2);
});

test("同一个应用并发 start 只 spawn 一次", async () => {
  const k = fakeKit();
  await Promise.all([k.sv.start("demo"), k.sv.start("demo")]);
  await flush();
  expect(k.spawned).toHaveLength(1);
});

test("两个应用同时 start、上限是 1：在飞的也算额度，后到的被拒", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const k = fakeKit({
    maxRunning: 1,
    pickPort: async () => {
      await gate;
      return 4567;
    },
  });
  const a = k.sv.start("a");
  const b = k.sv.start("b");
  await expect(b).rejects.toMatchObject({ code: "too_many_apps" });
  release();
  await a;
  expect(k.spawned).toHaveLength(1);
});

test("start 在 pickPort 期间被 stop：不留孤儿进程", async () => {
  let release = () => {};
  const k = fakeKit({
    pickPort: () =>
      new Promise<number>((resolve) => {
        release = () => resolve(4567);
      }),
  });
  const starting = k.sv.start("demo");
  await flush();
  await k.sv.stop("demo");
  release();
  await starting;
  await flush();
  expect(k.spawned).toHaveLength(0);
  expect(k.sv.status("demo").phase).toBe("stopped");
});

test("stop 与 start 交错：以最后一次为准，不留旧进程", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  const first = last(k.spawned).child;
  // stop 还在等旧进程退出时又 start：最终是新一轮在跑
  const stopping = k.sv.stop("demo");
  await k.sv.start("demo");
  await stopping;
  await flush();
  const status = k.sv.status("demo");
  expect(status.phase).toBe("running");
  expect(status.pid).toBe(last(k.spawned).child.pid);
  expect(k.spawned).toHaveLength(2);
  // 旧进程迟到的退出事件不再触发重启
  first.exit(null, "SIGTERM");
  await flush();
  expect(k.spawned).toHaveLength(2);
  expect(k.sv.status("demo").phase).toBe("running");
});

test("进程组已不存在（ESRCH）当作已退出：stop 立刻返回", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  // 让它自己在后台退出，但先不投递退出事件：此时进程组已经不在了
  vi.mocked(process.kill).mockImplementation((() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  }) as typeof process.kill);
  await k.sv.stop("demo");
  expect(k.sv.status("demo").phase).toBe("stopped");
  expect(k.sv.status("demo").failures).toBe(0);
  expect(k.sv.active()).toEqual([]);
});

test("SIGKILL 之后还不退（有孙进程逃出进程组）：killAfterMs 后 stop 也能返回", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  // 信号一律当成功但进程就是不退
  vi.mocked(process.kill).mockImplementation(
    (() => true) as typeof process.kill,
  );
  const stopping = k.sv.stop("demo");
  await flush();
  await k.clock.advance(KILL_AFTER_MS);
  await stopping;
  expect(k.sv.status("demo").phase).toBe("stopped");
  expect(k.sv.status("demo").failures).toBe(0);
  expect(k.sv.active()).toEqual([]);
});

test("restart 换成新进程，旧进程的退出事件不再触发重启", async () => {
  const k = fakeKit();
  await k.sv.start("demo");
  const first = last(k.spawned).child;
  await k.sv.restart("demo");
  expect(k.spawned).toHaveLength(2);
  expect(k.sv.portOf("demo")).toBe(4567);
  first.exit(1);
  await flush();
  expect(k.spawned).toHaveLength(2);
  expect(k.sv.status("demo").phase).toBe("running");
});

test("status 是快照；没起过的应用是 stopped 空状态，tail 为空串", async () => {
  const k = fakeKit();
  expect(k.sv.status("nope")).toEqual({
    phase: "stopped",
    pid: null,
    port: null,
    failures: 0,
    restarts: 0,
    startedAt: null,
    lastExit: null,
    nextRetryAt: null,
    error: null,
  });
  expect(k.sv.tail("nope")).toBe("");
  await k.sv.start("demo");
  const status = k.sv.status("demo");
  status.phase = "gave-up";
  status.failures = 99;
  status.lastExit = { code: 1, signal: null, at: "x" };
  expect(k.sv.status("demo").phase).toBe("running");
  expect(k.sv.status("demo").failures).toBe(0);
});

test("onChange 在每次状态变化后同步调用", async () => {
  const k = fakeKit();
  expect(k.changes.count).toBe(0);
  await k.sv.start("demo");
  expect(k.changes.count).toBe(1);
  last(k.spawned).child.exit(1);
  await flush();
  expect(k.changes.count).toBe(2);
  await k.sv.stop("demo");
  expect(k.changes.count).toBe(3);
});

test("onChange 与 onGiveUp 出错不影响监督", async () => {
  const boom = () => {
    throw new Error("listener boom");
  };
  const k = fakeKit({ onChange: boom, onGiveUp: boom });
  await k.sv.start("demo");
  expect(k.sv.status("demo").phase).toBe("running");
  last(k.spawned).child.exit(1);
  await flush();
  expect(k.sv.status("demo").phase).toBe("backoff");
  await k.sv.stop("demo");
  expect(k.sv.status("demo").phase).toBe("stopped");
});

test("注入的 PORT 与 APP_DATA 覆盖应用自己声明的同名变量", async () => {
  const k = fakeKit({
    launch: () => ({
      command: "node",
      args: [],
      cwd: "/app",
      env: { PORT: "1", APP_DATA: "/wrong", OWN: "kept" },
      dataDir: "/data",
    }),
  });
  await k.sv.start("demo");
  const env = last(k.spawned).env;
  expect(env.PORT).toBe("4567");
  expect(env.APP_DATA).toBe("/data");
  expect(env.OWN).toBe("kept");
  expect(env.PATH).toBe(process.env.PATH);
});

test("stopAll 停掉全部在跑的应用", async () => {
  const k = fakeKit({ maxRunning: 4 });
  await k.sv.start("a");
  await k.sv.start("b");
  expect(k.sv.active()).toHaveLength(2);
  await k.sv.stopAll();
  expect(k.sv.active()).toEqual([]);
  await flush();
  expect(k.sv.status("a").phase).toBe("stopped");
  expect(k.sv.status("b").phase).toBe("stopped");
});
