// 内部应用的登记、托管与历史（docs/model/apps.md）：登记 = 校验草稿 → 传进 ysHome/apps/<名>/ → 建仓库 → 分配转发端口并开监听 → 落库，
// 任一步失败回滚，什么都不留。新建（app_create）走同一段流程，只是文件由 Server 生成。
// 库里只有登记；内容与声明在目录里（APP.md 与 app.yaml 每次按文件重读）。
// 对外只有一个动作 apply：构建 → （重）启动 → 等就绪 → 给结论；登记、启动、重启、Server 启动恢复都走它。
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { transfer } from "../env/transfer.js";
import type { ExecEnv } from "../env/types.js";
import type { ForwardHandler } from "../forward/handler.js";
import {
  type Listen,
  type Listener,
  type ListenerHandlers,
  listenFree,
} from "../forward/listener.js";
import { HttpError } from "../lib/http-error.js";
import { str } from "../lib/validate.js";
import { pathOf } from "../permission/paths.js";
import { GitRunner } from "../skills/git-fetch.js";
import type { AppStore } from "../store/apps.js";
import { LOCAL_ENV_ID } from "../store/environments.js";
import { BuildRunner } from "./build.js";
import { sourceFingerprint } from "./fingerprint.js";
import { HealthMonitor, type Probe } from "./health.js";
import {
  DEFAULT_STATIC_OUTPUT,
  MANIFEST_FILE,
  type Manifest,
  parseManifest,
} from "./manifest.js";
import { APP_FILE, DESC_MAX, nameProblem, parseAppMd } from "./meta.js";
import type { ProcessStatus } from "./process.js";
import { type AppCommit, AppRepo, formatSubject } from "./repo.js";
import {
  type CommandChange,
  commandChanges,
  type InstallPreview,
  previewOf,
  type UpdateInfo,
  type UpdateResult,
} from "./share.js";
import { skeletonFiles } from "./skeleton.js";
import {
  type AppSourceView,
  gitProblem,
  resolveSource,
  type SourceRequest,
} from "./source.js";
import { parseAppSpec, readAppSpec } from "./spec.js";
import { type Draft, type DraftReport, inspectDraft } from "./stage.js";
import { createStaticHandlers } from "./static-handler.js";
import { appStatusOf } from "./status.js";
import {
  APP_KINDS,
  type AppKind,
  type ApplyVerdict,
  type AppOrigin,
  type AppRecord,
  type AppStatus,
  type BuildInfo,
} from "./types.js";

/** dynamic 应用的进程层（apps/process.ts 的 ProcessSupervisor 满足它）。 */
export interface AppProcesses {
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
  restart(name: string): Promise<void>;
  /** 等它离开 starting 再给状态。 */
  settled(name: string): Promise<ProcessStatus>;
  status(name: string): ProcessStatus;
  portOf(name: string): number | null;
  tail(name: string, maxBytes?: number): string;
  stopAll(): Promise<void>;
}

export interface AppServiceDeps {
  store: AppStore;
  /** ysHome 的真实路径；应用在 `<home>/apps/<名>/`。 */
  home: string;
  /** 本机环境：登记时把草稿（可能在别的主机上）传进 ysHome。 */
  local: ExecEnv;
  listen: Listen;
  /** 转发端口的取值范围（含两端）。 */
  range: { from: number; to: number };
  /** 同一段端口里已被转发占用的端口。 */
  reserved(): Iterable<number>;
  /** Server 自己的端口；还没监听时为 null。 */
  serverPort(): number | null;
  /** 请求是否带了有效的会话令牌（与转发同一道门）。 */
  authorize(headers: import("node:http").IncomingHttpHeaders): boolean;
  /** dynamic 应用经它连到 127.0.0.1:$PORT（与转发同一条路径）；不给则不支持 dynamic 应用。 */
  proxy?: ForwardHandler;
  processes?: AppProcesses;
  /** agent 改应用后多久提交一次（去抖），缺省 3 秒。 */
  commitDelayMs?: number;
  /** 只在测试里换：构建进程的 spawn 与时钟。 */
  build?: { spawn?: typeof import("node:child_process").spawn };
  /** 只在测试里换：健康监视器的探测。 */
  probe?: Probe;
  /** 克隆与取回上游用的 git（缺省 new GitRunner()；测试里换成指向本地仓库的）。 */
  git?: GitRunner;
}

/** 界面用的应用：登记加上自述里的描述与此刻的状态。 */
export interface AppView extends AppRecord {
  description: string;
  /** APP.md / app.yaml 或目录有问题（读不了、目录没了）时的一句话；没问题为 null。 */
  problem: string | null;
  listening: boolean;
  /** 内容指纹：页面目录、data/ 或两个声明文件变了它就变（应用标签页据此刷新）；只有单个应用的详情给，列表不遍历目录。 */
  rev?: string;
  /** 只有 dynamic 应用有。 */
  run: ProcessStatus | null;
  /** 构建、进程、健康汇成的一个阶段；`pending` 只在详情里给。 */
  status: AppStatus;
  /** 来源（读自仓库的 origin）；本机创建的没有，为 null。只有详情给，列表不跑 git。 */
  source?: AppSourceView | null;
  /** 有更新停在冲突上（.git/MERGE_HEAD 存在）。只有详情给。 */
  merging?: boolean;
}

/** 草稿经检查后的信息，批准卡片据此写文件数与大小。 */
export type { DraftReport };

/** 冒烟信号（app_restart 与 app_register 的结论里附一行）：GET / 拿到什么。 */
export interface AppPeek {
  status: number;
  /** `<title>` 去空白、截 120 字符；没有为 null。 */
  title: string | null;
  bytes: number;
}

/** HTML 的 `<title>`；没有或空白返回 null。 */
function titleOf(html: string): string | null {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return title === "" ? null : title.slice(0, TITLE_MAX);
}

/** 对本机端口发一次 GET：不跟随重定向，读前 64KB；连不上或超时返回 null。 */
function peekHttp(
  port: number,
): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (r: { status: number; body: string } | null): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      resolve(r);
    };
    const req = request(
      { host: "127.0.0.1", port, path: "/", method: "GET" },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (size >= PEEK_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
        });
        res.on("end", () =>
          finish({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks)
              .subarray(0, PEEK_BYTES)
              .toString("utf8"),
          }),
        );
        res.on("error", () => finish(null));
      },
    );
    timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, PEEK_TIMEOUT_MS);
    timer.unref();
    req.on("error", () => finish(null));
    req.end();
  });
}

/** 新建应用时声明的东西；骨架与记录都由它生成。 */
export interface AppDeclared {
  name: string;
  description: string;
  type: AppKind;
}

const REV_MAX_ENTRIES = 2000;
/** 构建成功后的源码指纹记在这里（data/ 不进 git）。 */
const BUILD_RECORD = ".build.json";
const BUILD_LOG = ".build.log";
/** 启动 / 重启 / 删除应用时 apply 的等待预算：超了回 `unfinished`，apply 本身继续跑。 */
const APPLY_WAIT_MS = 3000;
/** 冒烟一次只看这么多字节（页面可能很大，标题与开头就够了）。 */
const PEEK_BYTES = 64 * 1024;
const PEEK_TIMEOUT_MS = 3000;
const TITLE_MAX = 120;

/** 上次成功构建的指纹（`<dir>/data/.build.json`）。 */
interface BuildRecord {
  fingerprint: string;
  at: string;
}

/** 显式写成函数类型：调用处要能被推断成「不会返回」，之后的收窄才成立。 */
const fail: (code: string, message: string, status: number) => never = (
  code,
  message,
  status,
) => {
  throw new HttpError(code, message, status);
};

/** 应用的来源（用户 / agent）与画布仓库的提交来源同一套写法。 */
const toSource = (origin: AppOrigin) =>
  origin.by === "agent"
    ? ({ kind: "agent", session: origin.sessionId } as const)
    : ({ kind: "user" } as const);

export class AppService {
  private readonly listeners = new Map<string, Listener>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 去抖窗口里最近一次改动的来源（哪个会话在改）。 */
  private readonly authors = new Map<string, string>();
  private readonly described = new Map<
    string,
    { mtimeMs: number; size: number; description: string }
  >();
  /** 页面目录也按 app.yaml 的修改时间与大小缓存：每个请求都要取。 */
  private readonly pageDirs = new Map<
    string,
    { mtimeMs: number; size: number; output: string }
  >();
  // 登记与删除串行：两个会话同时登记同名、或同时抢端口时，后来的要看到先到的结果
  private busy: Promise<unknown> = Promise.resolve();
  /** 构建现场：building 与 failed 只在内存里（进程重启后就只剩 .build.json 里的成功记录）。 */
  private readonly builds = new Map<string, BuildInfo>();
  /** 上次成功应用时的源码指纹（重启后按需重算）。 */
  private readonly applied = new Map<string, string>();
  /** 同一应用已有在飞的 apply 时返回同一个 promise，不排第二个。 */
  private readonly applying = new Map<string, Promise<ApplyVerdict>>();
  private readonly buildRunner: BuildRunner;
  private readonly health: HealthMonitor;
  /** 克隆与取回上游用的 git。 */
  private readonly git: GitRunner;
  /** restore 的后台队列：一个串行链，不阻塞 Server 启动。 */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AppServiceDeps) {
    this.buildRunner = new BuildRunner({ spawn: deps.build?.spawn });
    this.git = deps.git ?? new GitRunner();
    this.health = new HealthMonitor({
      targets: () => this.healthTargets(),
      ...(deps.probe === undefined ? {} : { probe: deps.probe }),
    });
  }

  dirOf(name: string): string {
    return path.join(this.deps.home, "apps", name);
  }

  has(name: string): boolean {
    return this.deps.store.get(name) !== undefined;
  }

  /** 已登记的应用名（ys 的 /apps/ 视图与授权都以它为准）。 */
  names(): string[] {
    return this.deps.store.list().map((a) => a.name);
  }

  /** 名字 → 描述：状态映射的 apps 栏。同步读，按 APP.md 的修改时间缓存；读不了的写空串。 */
  descriptions(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const a of this.deps.store.list()) {
      const file = path.join(this.dirOf(a.name), APP_FILE);
      try {
        const { mtimeMs, size } = statSync(file);
        let hit = this.described.get(a.name);
        // 时间戳精度粗，连改两次可能同一刻：再比一下大小
        if (hit?.mtimeMs !== mtimeMs || hit.size !== size) {
          const parsed = parseAppMd(readFileSync(file, "utf8"), a.name);
          hit = {
            mtimeMs,
            size,
            description: "meta" in parsed ? parsed.meta.description : "",
          };
          this.described.set(a.name, hit);
        }
        out[a.name] = hit.description;
      } catch {
        out[a.name] = "";
      }
    }
    return out;
  }

  list(): Promise<AppView[]> {
    return Promise.all(this.deps.store.list().map((a) => this.view(a)));
  }

  async get(name: string): Promise<AppView> {
    let app = this.record(name);
    // app.yaml 里的类型变了（经 ys 之外的途径改的也算）：看到的时候就跟上
    const manifest = this.declaredManifest(app);
    if (manifest !== null && manifest.type !== app.kind) {
      await this.reconcile(name);
      app = this.record(name);
    }
    const view = await this.view(app);
    return {
      ...view,
      // 只有详情算 pending：列表不遍历目录
      status: { ...view.status, pending: this.pendingOf(name) },
      rev: await this.revOf(name),
      // 来源与合并中只有详情才去读仓库
      source: await this.sourceOf(name),
      merging: new AppRepo(this.dirOf(name)).merging(),
    };
  }

  /** APP.md 全文（界面概览用）；读不了是空串。 */
  readme(name: string): string {
    this.record(name);
    try {
      return readFileSync(path.join(this.dirOf(name), APP_FILE), "utf8");
    } catch {
      return "";
    }
  }

  /** 登记前的全部检查，不写任何东西；批准卡片先问这一步再问人。 */
  async inspect(draft: Draft): Promise<DraftReport> {
    const report = await inspectDraft(draft);
    this.checkKind(report.spec.manifest.type);
    this.checkFree(report.spec.name);
    return report;
  }

  register(draft: Draft, origin: AppOrigin): Promise<AppView> {
    return this.serial(() => this.registerOne(draft, origin));
  }

  /** 从一个 git 仓库安装应用的前半：浅克隆到半成品目录，跑登记同一套检查，返回会执行的内容；用完即删。 */
  async previewInstall(req: SourceRequest): Promise<InstallPreview> {
    const source = resolveSource(req);
    const staging = this.stagingPath();
    try {
      await this.deps.local.mkdirp(path.dirname(staging));
      let commit: string;
      try {
        commit = await this.git.clone(source.url, source.ref, staging, 1);
      } catch (err) {
        throw gitProblem(err, source.url);
      }
      const report = await this.checkSource(staging);
      this.checkKind(report.spec.manifest.type);
      this.checkFree(report.spec.name);
      return previewOf(
        report.spec,
        { url: source.url, ref: source.ref, commit },
        report.files,
        report.bytes,
      );
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** 安装：全量克隆（HEAD 必须等于用户看过的提交号），再走登记同一个核心。 */
  installFromSource(
    req: SourceRequest,
    commit: string,
    origin: AppOrigin,
  ): Promise<AppView> {
    return this.serial(() => this.installFromSourceOne(req, commit, origin));
  }

  /** 检查更新：取回上游，给出新提交、命令变化与冲突状态（不合并）。 */
  async checkUpdate(name: string): Promise<UpdateInfo> {
    this.record(name);
    const empty: UpdateInfo = {
      updatable: true,
      reason: null,
      upToDate: false,
      to: null,
      incoming: [],
      ahead: 0,
      files: 0,
      changes: [],
      upstreamProblem: null,
      merging: false,
      conflicts: [],
    };
    const dir = this.dirOf(name);
    const repo = new AppRepo(dir);
    const url = await repo.originUrl();
    if (url === null)
      return { ...empty, updatable: false, reason: "no_source" };
    if ((await repo.branch()) === null)
      return { ...empty, updatable: false, reason: "pinned" };
    // 合并停在冲突上：不取回，只报冲突文件（先把冲突的进展记下来没意义，也不该提交）
    if (repo.merging())
      return {
        ...empty,
        merging: true,
        conflicts: await repo.conflicts(),
      };
    // 没提交的改动先记成提交：本机的修改也会与上游合并
    await this.commitNow(name);
    try {
      await this.git.refresh(dir);
    } catch (err) {
      throw gitProblem(err, url);
    }
    const upstream = await repo.upstream();
    if (upstream === null)
      return { ...empty, updatable: false, reason: "pinned" };
    const to = await repo.revSha(upstream);
    const incoming = await repo.incoming(upstream, 50);
    const { changes, upstreamProblem } = await this.upstreamChanges(
      name,
      repo,
      upstream,
    );
    return {
      updatable: true,
      reason: null,
      upToDate: incoming.length === 0,
      to,
      incoming,
      ahead: await repo.ahead(upstream),
      files: await repo.changedFiles(upstream),
      changes,
      upstreamProblem,
      merging: false,
      conflicts: [],
    };
  }

  /** 更新：fetch + merge，带上用户看过的上游提交号；合并后重过检查，不合格回滚到合并之前。 */
  update(name: string, to: string, origin: AppOrigin): Promise<UpdateResult> {
    return this.serial(() => this.updateOne(name, to, origin));
  }

  /** 收尾一次停在冲突上的更新：标记都消掉了才提交合并，再重过检查并 apply。 */
  finishUpdate(name: string, origin: AppOrigin): Promise<UpdateResult> {
    return this.serial(() => this.finishUpdateOne(name, origin));
  }

  /** 放弃停在冲突上的更新。 */
  abortUpdate(name: string): Promise<void> {
    return this.serial(() => this.abortUpdateOne(name));
  }

  /** 新建一个空壳应用：Server 生成骨架，agent 接着在 `ys:/apps/<名>/` 里写。 */
  create(declared: AppDeclared, origin: AppOrigin): Promise<AppView> {
    return this.serial(() => this.createOne(declared, origin));
  }

  /** 删除应用：停监听与进程、取消在飞的构建、删记录与目录（含 data/）。任务怎么处理由调用方先做。 */
  remove(name: string): Promise<void> {
    return this.serial(async () => {
      this.record(name);
      this.buildRunner.cancel(name);
      await this.deps.processes?.stop(name);
      await this.listeners.get(name)?.close();
      this.listeners.delete(name);
      this.clearTimer(name);
      this.deps.store.remove(name);
      this.described.delete(name);
      this.pageDirs.delete(name);
      this.builds.delete(name);
      this.applied.delete(name);
      await rm(this.dirOf(name), { recursive: true, force: true });
    });
  }

  async history(name: string, limit = 50): Promise<AppCommit[]> {
    this.record(name);
    const repo = new AppRepo(this.dirOf(name));
    // 先把还没提交的改动记下来：界面看到的历史总是最新的
    await this.commitNow(name);
    return repo.log(limit);
  }

  /** 回退到某个提交（作为新提交记下来）；返回新提交的 sha，与当前一样返回 null。 */
  async restoreTo(name: string, sha: string): Promise<string | null> {
    this.record(name);
    const repo = new AppRepo(this.dirOf(name));
    // 合并停在冲突上时回退没有意义（也会把标记带进去）：先让调用方收尾或放弃
    if (repo.merging())
      fail("app_merging", "Finish or abort the update in progress first.", 409);
    const result = await repo.restore(
      sha,
      formatSubject({ kind: "restore" }, sha.slice(0, 7)),
    );
    if (result === false)
      return fail(
        "bad_request",
        "That commit does not exist in this app.",
        400,
      );
    return result;
  }

  /** 应用目录里有文件被改了（agent 经 ys 写的）：去抖后提交，提交信息带来源会话。 */
  touched(name: string, session?: string): void {
    if (!this.has(name)) return;
    // 改的可能是 app.yaml 里的类型：立刻对账，不等提交
    void this.reconcile(name).catch(() => {});
    if (session !== undefined) this.authors.set(name, session);
    this.clearTimer(name);
    const timer = setTimeout(
      () => void this.commitNow(name),
      this.deps.commitDelayMs ?? 3000,
    );
    timer.unref();
    this.timers.set(name, timer);
  }

  /** 把没提交的改动记成一个提交；没有改动返回 null。 */
  async commitNow(name: string): Promise<string | null> {
    this.clearTimer(name);
    const session = this.authors.get(name);
    this.authors.delete(name);
    const repo = new AppRepo(this.dirOf(name));
    // 构建产物不进历史：排除行按当前清单写，构建产出目录变了也跟着变
    repo.writeExclude(this.excludeExtraOf(name));
    return repo.commitAll(
      formatSubject(
        session === undefined
          ? { kind: "external" }
          : { kind: "agent", session },
        "",
      ),
    );
  }

  /**
   * app.yaml 里的类型变了（agent 经 ys 改的）：登记跟上。监听不换（处理器每个请求现看类型）；
   * 离开 dynamic 时停进程，换成 dynamic 不起进程（要先构建，由 apply 启动：app_restart、界面的启动、Server 启动恢复）。
   * 换不了的（static 没有页面、这台 Server 不跑 dynamic 应用）原样留着，view 里写明原因。
   */
  reconcile(name: string): Promise<void> {
    return this.serial(async () => {
      const app = this.deps.store.get(name);
      if (!app) return;
      const manifest = this.declaredManifest(app);
      if (
        manifest === null ||
        manifest.type === app.kind ||
        this.switchBlock(app, manifest) !== null
      )
        return;
      if (app.kind === "dynamic") await this.deps.processes?.stop(name);
      this.deps.store.setKind(name, manifest.type);
    });
  }

  /** dynamic 应用：启停（落库的 enabled 决定重启后是否自动拉起）。 */
  async setRunning(name: string, running: boolean): Promise<void> {
    const app = this.record(name);
    if (app.kind !== "dynamic" || !this.deps.processes)
      return fail(
        "bad_request",
        "Only dynamic apps can be started or stopped.",
        400,
      );
    if (!running) {
      this.deps.store.setEnabled(name, false);
      await this.deps.processes.stop(name);
      return;
    }
    this.throwIfFailed(
      await this.applyWithin(name, APPLY_WAIT_MS, { enable: true }),
    );
  }

  /** 重启 dynamic 应用；static 且有 build 的也走这里（界面用它触发重新构建，指纹没变就不真构建）。 */
  async restartProcess(name: string): Promise<void> {
    const app = this.record(name);
    const canBuild = this.declaredManifest(app)?.build != null;
    if (
      (app.kind !== "dynamic" || !this.deps.processes) &&
      !(app.kind === "static" && canBuild)
    )
      return fail(
        "bad_request",
        "Only apps with a build or a program can be restarted.",
        400,
      );
    this.throwIfFailed(
      await this.applyWithin(name, APPLY_WAIT_MS, {
        enable: true,
        force: true,
      }),
    );
  }

  /**
   * 冒烟：static 读 `<output>/index.html`，dynamic 对它的端口发一次 GET。
   * 页面不在、进程没在跑、连不上都是 null（agent 据此判断「起没起来」，不重新探测就绪）。
   */
  async peek(name: string): Promise<AppPeek | null> {
    const app = this.record(name);
    if (app.kind !== "dynamic") {
      let page: Buffer;
      try {
        page = readFileSync(
          path.join(this.dirOf(name), this.outputOf(name), "index.html"),
        );
      } catch {
        return null;
      }
      return {
        status: 200,
        title: titleOf(page.subarray(0, PEEK_BYTES).toString("utf8")),
        bytes: page.length,
      };
    }
    const port = this.deps.processes?.portOf(name) ?? null;
    if (port === null) return null;
    const got = await peekHttp(port);
    if (got === null) return null;
    return {
      status: got.status,
      title: titleOf(got.body),
      bytes: Buffer.byteLength(got.body),
    };
  }

  /** `ys:/apps/<名>/.status.json` 的内容（合成的只读文件，现算不落盘）。 */
  statusJson(name: string): string {
    const app = this.record(name);
    const { problem } = this.describe(app);
    const status = this.statusOf(name);
    return `${JSON.stringify(
      {
        name,
        type: app.kind,
        enabled: app.enabled,
        problem,
        phase: status.phase,
        build: status.build,
        health: status.health,
        entry: status.entry,
        pending: this.pendingOf(name),
        run:
          app.kind === "dynamic" && this.deps.processes
            ? this.deps.processes.status(name)
            : null,
        logs: { build: "data/.build.log", run: "data/.run.log" },
        merging: new AppRepo(this.dirOf(name)).merging(),
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`;
  }

  /** 运行日志或构建日志的末尾；构建日志不存在时为已知空串。 */
  logTail(
    name: string,
    maxBytes?: number,
    source: "run" | "build" = "run",
  ): string {
    this.record(name);
    if (source === "build") return this.buildLogTail(name, maxBytes);
    return this.deps.processes?.tail(name, maxBytes) ?? "";
  }

  /**
   * 一个入口完成「（需要则）构建 → （重）启动 → 等就绪 → 给结论」。
   * 同一应用已有在飞的 apply 时直接返回同一个 promise（不排第二个）。
   */
  apply(
    name: string,
    opts: { enable?: boolean; force?: boolean } = {},
  ): Promise<ApplyVerdict> {
    const flying = this.applying.get(name);
    if (flying !== undefined) return flying;
    const run = this.applyOne(name, opts).finally(() => {
      this.applying.delete(name);
    });
    this.applying.set(name, run);
    return run;
  }

  /** apply 的等待预算：预算用完返回 `unfinished`，apply 本身继续跑。 */
  async applyWithin(
    name: string,
    ms: number,
    opts: { enable?: boolean; force?: boolean } = {},
  ): Promise<ApplyVerdict> {
    const run = this.apply(name, opts);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<ApplyVerdict>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve({
          status: "unfinished",
          stage:
            this.builds.get(name)?.state === "building" ? "build" : "start",
          phase: this.statusOf(name).phase,
        });
      }, ms);
      timer.unref?.();
    });
    return Promise.race([run, timeout]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  }

  /** Server 启动后：清掉登记时留下的半成品，给库里已有的应用重新开监听，把要应用的应用排进后台。 */
  async restore(): Promise<void> {
    const apps = path.join(this.deps.home, "apps");
    for (const e of await readdir(apps, { withFileTypes: true }).catch(
      () => [],
    ))
      if (e.name.startsWith(".staging-"))
        await rm(path.join(apps, e.name), { recursive: true, force: true });
    this.health.start();
    for (const row of this.deps.store.list()) {
      // 停机期间 app.yaml 的类型可能被改了：先跟上，再按新类型拉起
      await this.reconcile(row.name);
      const app = this.record(row.name);
      const listener = await this.deps.listen(
        app.localPort,
        this.handlersOf(app.name),
      );
      if (listener !== null) this.listeners.set(app.name, listener);
      if (!this.needsApply(app)) continue;
      // 依次排进后台：不阻塞启动，出错不外抛（结论由状态与之后的 applyWithin 取）
      this.chain = this.chain.then(() =>
        this.apply(app.name).then(
          () => {},
          () => {},
        ),
      );
    }
  }

  async stop(): Promise<void> {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.health.stop();
    // 在跑与排队的构建一并取消：Server 要关了，不该再跑应用写的命令
    for (const app of this.deps.store.list()) this.buildRunner.cancel(app.name);
    this.builds.clear();
    await this.deps.processes?.stopAll();
    for (const l of this.listeners.values()) await l.close();
    this.listeners.clear();
  }

  // ---- 内部 ----

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.busy.then(job);
    this.busy = run.catch(() => {});
    return run;
  }

  private record(name: string): AppRecord {
    return (
      this.deps.store.get(name) ??
      fail("not_found", `No app named "${name}".`, 404)
    );
  }

  private checkKind(kind: AppRecord["kind"]): void {
    if (kind === "dynamic" && !this.deps.processes)
      fail(
        "unsupported",
        "dynamic apps are not supported on this server.",
        400,
      );
  }

  /** apply 的实体：每一步之间都看一眼应用还在不在。 */
  private async applyOne(
    name: string,
    opts: { enable?: boolean; force?: boolean },
  ): Promise<ApplyVerdict> {
    const gone: ApplyVerdict = {
      status: "failed",
      stage: "manifest",
      error: "The app was deleted",
      logTail: "",
    };
    const failed = (
      stage: "manifest" | "build" | "start" | "output",
      error: string,
      logTail = "",
    ): ApplyVerdict => ({ status: "failed", stage, error, logTail });

    if (opts.enable) this.deps.store.setEnabled(name, true);
    let app = this.deps.store.get(name);
    if (app === undefined) return gone;
    // 更新停在冲突上：此刻构建与启动就会跑带冲突标记的代码，先让人收尾或放弃
    if (new AppRepo(this.dirOf(name)).merging())
      return failed(
        "manifest",
        "An update is waiting for its conflicts to be resolved: finish or abort it first (app_update).",
      );
    const parsed = readAppSpec(this.dirOf(name), name);
    if ("problem" in parsed) return failed("manifest", parsed.problem);
    const { manifest } = parsed.spec;
    // 类型跟清单对不上：先跟上，之后按新类型判
    if (manifest.type !== app.kind) {
      await this.reconcile(name);
      app = this.deps.store.get(name);
      if (app === undefined) return gone;
    }
    // static 有 build 时产物目录参与排除：构建完就不算源码
    const extra = this.excludeExtraOf(name);
    const fingerprint = sourceFingerprint(this.dirOf(name), extra);
    let built = false;

    if (manifest.build !== null) {
      const previous = this.readBuildRecord(name);
      // 指纹没变就跳过构建（重启也重用上次的产物）
      if (previous?.fingerprint === fingerprint) {
        this.builds.delete(name);
      } else {
        this.builds.set(name, {
          state: "building",
          at: this.builds.get(name)?.at ?? null,
          error: null,
        });
        const result = await this.buildRunner.run(name, {
          command: manifest.build.command,
          cwd: this.dirOf(name),
          dataDir: this.dataDirOf(name),
          logFile: path.join(this.dataDirOf(name), BUILD_LOG),
        });
        if (!this.has(name)) return gone;
        if (!result.ok) {
          // 构建失败不停任何东西：旧版本继续跑，旧页面继续在
          this.builds.set(name, {
            state: "failed",
            at: this.builds.get(name)?.at ?? null,
            error: result.error ?? "build failed",
          });
          return failed(
            "build",
            result.error ?? "build failed",
            result.logTail,
          );
        }
        built = true;
        this.builds.delete(name);
        this.writeBuildRecord(name, {
          fingerprint,
          at: new Date().toISOString(),
        });
      }
    }

    if (manifest.type === "static") {
      const page = path.join(this.dirOf(name), manifest.output, "index.html");
      if (!existsSync(page))
        return failed("output", `${manifest.output}/index.html is missing`);
      this.applied.set(name, fingerprint);
      return { status: "ok", phase: "ready", entry: null, built };
    }

    // dynamic：被停止的（或空壳）不启动
    if (!(this.deps.store.get(name)?.enabled ?? false))
      return { status: "ok", phase: "stopped", entry: null, built };
    const processes = this.deps.processes;
    if (!processes)
      return failed("start", "this server does not run dynamic apps");
    try {
      if (opts.force === true) await processes.restart(name);
      else await processes.start(name);
      const run = await processes.settled(name);
      if (!this.has(name)) return gone;
      if (run.phase === "running") {
        this.applied.set(name, fingerprint);
        // 刚就绪：马上探一轮，状态里的健康检查不必等下一个周期才有结论
        this.health.kick();
        const status = this.statusOf(name);
        return {
          status: "ok",
          phase: status.phase,
          entry: status.entry,
          built,
        };
      }
      return failed(
        "start",
        run.error ?? "the program is not running",
        processes.tail(name, 2048),
      );
    } catch (err) {
      // too_many_apps 这类 HttpError 也转成 failed/start
      const error = err instanceof Error ? err.message : String(err);
      return failed("start", error, processes.tail(name, 2048));
    }
  }

  /** 结论是 failed 时抛 409（界面用）；ok / unfinished 正常返回。 */
  private throwIfFailed(verdict: ApplyVerdict): void {
    if (verdict.status !== "failed") return;
    fail("app_failed", `${verdict.stage}: ${verdict.error}`, 409);
  }

  private dataDirOf(name: string): string {
    return path.join(this.dirOf(name), "data");
  }

  /** 构建产物的额外排除行：static 且有 build 时排掉输出目录（它是构建产物，不进历史）。 */
  private excludeExtraOf(name: string): string[] {
    const manifest = this.manifestOf(name);
    if (manifest === null || manifest.build === null) return [];
    return manifest.type === "static" ? [`/${manifest.output}/`] : [];
  }

  /** 按名字读清单（不看库里的记录）；读不了返回 null。 */
  private manifestOf(name: string): Manifest | null {
    const parsed = readAppSpec(this.dirOf(name), name);
    return "spec" in parsed ? parsed.spec.manifest : null;
  }

  /** 要应用的应用：启用的 dynamic，或启用的、有 build 且指纹变了的 static。 */
  private needsApply(app: AppRecord): boolean {
    if (!app.enabled) return false;
    const manifest = this.declaredManifest(app);
    if (manifest === null) return true;
    if (app.kind === "dynamic") return this.deps.processes !== undefined;
    return manifest.build !== null && this.pendingOf(app.name);
  }

  /** `data/.build.json` 里的上次成功构建；没有或读不了返回 null。 */
  private readBuildRecord(name: string): BuildRecord | null {
    try {
      const raw: unknown = JSON.parse(
        readFileSync(path.join(this.dataDirOf(name), BUILD_RECORD), "utf8"),
      );
      if (
        typeof raw === "object" &&
        raw !== null &&
        typeof (raw as BuildRecord).fingerprint === "string" &&
        typeof (raw as BuildRecord).at === "string"
      )
        return raw as BuildRecord;
      return null;
    } catch {
      return null;
    }
  }

  /** 原子写 `data/.build.json`：先写同目录的临时文件再改名。 */
  private writeBuildRecord(name: string, record: BuildRecord): void {
    const file = path.join(this.dataDirOf(name), BUILD_RECORD);
    const tmp = `${file}.tmp`;
    try {
      mkdirSync(this.dataDirOf(name), { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
      renameSync(tmp, file);
    } catch {
      // 写不进去只影响下次是否重建，不影响本次结论
    }
  }

  /** 清单有没有 build（读不了就不算）。 */
  private hasBuildIn(name: string): boolean {
    return this.manifestOf(name)?.build != null;
  }

  /** 构建状态：none（没有 build）/ 内存里的 building、failed / .build.json 的 ok / idle。 */
  private buildInfoOf(name: string): BuildInfo {
    if (!this.hasBuildIn(name)) return { state: "none", at: null, error: null };
    const live = this.builds.get(name);
    if (live !== undefined) return { ...live };
    const record = this.readBuildRecord(name);
    return record === null
      ? { state: "idle", at: null, error: null }
      : { state: "ok", at: record.at, error: null };
  }

  /** 健康监视器的目标：在跑的 dynamic 应用（path 取自清单）。 */
  private healthTargets(): Array<{
    name: string;
    port: number;
    path: string | null;
  }> {
    const out: Array<{ name: string; port: number; path: string | null }> = [];
    const processes = this.deps.processes;
    if (!processes) return out;
    for (const app of this.deps.store.list()) {
      if (app.kind !== "dynamic") continue;
      const run = processes.status(app.name);
      if (run.phase !== "running" || run.port === null) continue;
      const manifest = this.declaredManifest(app);
      out.push({
        name: app.name,
        port: run.port,
        path: manifest?.type === "dynamic" ? manifest.health.path : null,
      });
    }
    return out;
  }

  /** 此刻的状态汇总（view / applyWithin / apply 共用）。 */
  private statusOf(name: string): AppStatus {
    const app = this.deps.store.get(name);
    const kind = app?.kind ?? "static";
    const manifest = app === undefined ? null : this.declaredManifest(app);
    const output =
      manifest?.type === "static" ? manifest.output : this.outputOf(name);
    return appStatusOf({
      type: kind,
      enabled: app?.enabled ?? false,
      build: this.buildInfoOf(name),
      pageReady: existsSync(path.join(this.dirOf(name), output, "index.html")),
      run:
        kind === "dynamic" && this.deps.processes
          ? this.deps.processes.status(name)
          : null,
      health:
        kind === "dynamic"
          ? {
              path: manifest?.type === "dynamic" ? manifest.health.path : null,
              info: this.health.info(name),
            }
          : null,
      // 列表不遍历目录：pending 由 get() 另算
      pending: false,
    });
  }

  /** 有未应用的改动：启用的应用，当前源码指纹与上次成功应用的不一致（从没应用过也算）。 */
  private pendingOf(name: string): boolean {
    const app = this.deps.store.get(name);
    if (app === undefined || !app.enabled) return false;
    const manifest = this.declaredManifest(app);
    if (manifest === null) return false;
    // static 没有 build 时没有可应用的改动
    if (app.kind === "static" && manifest.build === null) return false;
    const applied = this.applied.get(name);
    if (applied === undefined) return true;
    return (
      sourceFingerprint(this.dirOf(name), this.excludeExtraOf(name)) !== applied
    );
  }

  /** `data/.build.log` 的末尾。 */
  private buildLogTail(name: string, maxBytes = 8192): string {
    try {
      const bytes = readFileSync(path.join(this.dataDirOf(name), BUILD_LOG));
      return bytes
        .subarray(Math.max(0, bytes.length - maxBytes))
        .toString("utf8");
    } catch {
      return "";
    }
  }

  /** app.yaml 里声明的清单；读不了、不合法或名字对不上返回 null（问题由 view 写出来）。 */
  private declaredManifest(app: AppRecord): Manifest | null {
    const parsed = readAppSpec(this.dirOf(app.name), app.name);
    return "spec" in parsed ? parsed.spec.manifest : null;
  }

  /** 页面目录（app.yaml 的 static.output）。按 app.yaml 的修改时间与大小缓存；读不了 / 不合法 / 非 static 回落 public。 */
  private outputOf(name: string): string {
    const file = path.join(this.dirOf(name), MANIFEST_FILE);
    try {
      const { mtimeMs, size } = statSync(file);
      let hit = this.pageDirs.get(name);
      // 时间戳精度粗，连改两次可能同一刻：再比一下大小
      if (hit?.mtimeMs !== mtimeMs || hit.size !== size) {
        const parsed = parseManifest(readFileSync(file, "utf8"));
        hit = {
          mtimeMs,
          size,
          output:
            "manifest" in parsed && parsed.manifest.type === "static"
              ? parsed.manifest.output
              : DEFAULT_STATIC_OUTPUT,
        };
        this.pageDirs.set(name, hit);
      }
      return hit.output;
    } catch {
      this.pageDirs.delete(name);
      return DEFAULT_STATIC_OUTPUT;
    }
  }

  /** 换成 `to` 的障碍；没有返回 null。 */
  private switchBlock(app: AppRecord, to: Manifest): string | null {
    if (to.type === "dynamic" && !this.deps.processes)
      return "this server does not run dynamic apps";
    // 有 build 时页面由构建产生，现在还没有也正常
    if (to.type !== "static" || to.build !== null) return null;
    return existsSync(path.join(this.dirOf(app.name), to.output, "index.html"))
      ? null
      : `${to.output}/index.html is missing`;
  }

  private checkFree(name: string): void {
    if (this.has(name))
      fail("app_exists", `An app named "${name}" already exists.`, 409);
  }

  private clearTimer(name: string): void {
    const t = this.timers.get(name);
    if (t) clearTimeout(t);
    this.timers.delete(name);
  }

  /**
   * 类型跟着 app.yaml 变（reconcile），所以监听不换，每个请求现看库里的类型：static 走目录托管，dynamic 经转发连到进程。
   */
  private handlersOf(name: string): ListenerHandlers {
    const files = createStaticHandlers({
      dir: this.dirOf(name),
      output: () => this.outputOf(name),
      authorize: this.deps.authorize,
    });
    const isDynamic = () => this.deps.store.get(name)?.kind === "dynamic";
    // 进程已起但还没就绪（正在启动）时的 503 文案与其余情况不同
    const starting = () =>
      this.deps.processes?.status(name).phase === "starting";
    return {
      request: (req, res) => {
        if (!isDynamic()) return files.request(req, res);
        const port = this.deps.processes?.portOf(name) ?? null;
        if (port === null || !this.deps.proxy) {
          const up = starting();
          const text = up
            ? "应用正在启动"
            : this.buildRunner.running(name)
              ? "应用正在构建"
              : "应用没有在运行";
          res.writeHead(503, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
            ...(up ? { "Retry-After": "2" } : {}),
          });
          return void res.end(text);
        }
        this.deps.proxy.request(req, res, { envId: LOCAL_ENV_ID, port });
      },
      upgrade: (req, socket, head) => {
        if (!isDynamic()) return files.upgrade(req, socket, head);
        const port = this.deps.processes?.portOf(name) ?? null;
        if (port === null || !this.deps.proxy) {
          const up = starting();
          socket.write(
            up
              ? "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n"
              : "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
          );
          return void socket.end();
        }
        this.deps.proxy.upgrade(req, socket, head, {
          envId: LOCAL_ENV_ID,
          port,
        });
      },
    };
  }

  private async registerOne(draft: Draft, origin: AppOrigin): Promise<AppView> {
    const report = await this.inspect(draft);
    const { name, manifest } = report.spec;
    const view = await this.install(
      { name, type: manifest.type },
      origin,
      async (staging) => {
        const moved = await transfer(
          { env: draft.env, path: draft.path },
          { env: this.deps.local, path: staging },
          { skip: report.skip },
        );
        if (moved.skippedLinks > 0)
          fail(
            "bad_app",
            "The draft changed while being copied: it now contains symbolic links.",
            400,
          );
      },
      { enabled: true, subject: "registered" },
    );
    // 首次应用（构建 + 启动）在后台跑：结论由状态与之后的 applyWithin 取
    void this.apply(name, { enable: true }).catch(() => {});
    return view;
  }

  private async createOne(
    declared: AppDeclared,
    origin: AppOrigin,
  ): Promise<AppView> {
    const problem = nameProblem(declared.name);
    if (problem !== null) return fail("bad_app", problem, 400);
    const description =
      str(declared.description, DESC_MAX) ??
      fail(
        "bad_app",
        `The description is required (one sentence, at most ${DESC_MAX} characters).`,
        400,
      );
    if (!APP_KINDS.includes(declared.type))
      fail("bad_app", 'The type must be "static" or "dynamic".', 400);
    this.checkKind(declared.type);
    this.checkFree(declared.name);
    const files = skeletonFiles({
      name: declared.name,
      description,
      type: declared.type,
    });
    return this.install(
      { name: declared.name, type: declared.type },
      origin,
      async (staging) => {
        const p = pathOf(this.deps.local);
        for (const [rel, text] of Object.entries(files)) {
          const file = p.join(staging, rel);
          await this.deps.local.mkdirp(path.dirname(file));
          await this.deps.local.writeFile(file, text);
        }
      },
      // 空壳的 dynamic 应用不自动启动：没写完就崩溃重启、推送「已停止」只会添乱；static 的占位页可以直接看
      { enabled: declared.type === "static", subject: "created" },
    );
  }

  /**
   * 登记与新建共用的流程：重名与目录占用 → 建 staging → fill → 原子换位 → 仓库与首个提交 →
   * 分配转发端口并开监听 → 落库。不起进程（构建与启动由 apply 做，登记之后在后台跑）。任一步失败回滚，什么都不留。
   */
  private async install(
    spec: { name: string; type: AppKind },
    origin: AppOrigin,
    fill: (staging: string) => Promise<void>,
    o: { enabled: boolean; subject: "registered" | "created" | "installed" },
  ): Promise<AppView> {
    const { name } = spec;
    const dir = this.dirOf(name);
    if (existsSync(dir))
      fail(
        "app_exists",
        `The directory apps/${name} already exists in ysHome without being a registered app; remove it first.`,
        409,
      );
    const staging = path.join(
      this.deps.home,
      "apps",
      `.staging-${randomBytes(4).toString("hex")}`,
    );
    let listener: Listener | null = null;
    try {
      await this.deps.local.mkdirp(path.dirname(staging));
      await fill(staging);
      await this.deps.local.rename(staging, dir);
      const repo = new AppRepo(dir);
      // 构建产物的排除行按 staging 里那份清单写
      await repo.init(await this.installExclude(dir));
      await repo.commitAll(formatSubject(toSource(origin), o.subject));
      const app: AppRecord = {
        name,
        kind: spec.type,
        localPort: 0,
        enabled: o.enabled,
        origin,
        createdAt: new Date().toISOString(),
      };
      const used = new Set([
        ...this.deps.store.ports(),
        ...this.deps.reserved(),
      ]);
      listener = await listenFree(
        this.deps.listen,
        this.deps.range,
        used,
        this.deps.serverPort(),
        this.handlersOf(app.name),
      );
      if (listener === null)
        fail(
          "range_exhausted",
          `The forward ports are used up (${this.deps.range.from}-${this.deps.range.to}); close forwards or apps first.`,
          409,
        );
      app.localPort = (listener as Listener).port;
      this.deps.store.insert(app);
      this.listeners.set(app.name, listener as Listener);
      return this.view(app);
    } catch (err) {
      await listener?.close();
      this.deps.store.remove(name);
      this.listeners.delete(name);
      await rm(staging, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** 半成品目录：预览与安装都在这里克隆，用完即删。 */
  private stagingPath(): string {
    return path.join(
      this.deps.home,
      "apps",
      `.staging-${randomBytes(4).toString("hex")}`,
    );
  }

  private async installFromSourceOne(
    req: SourceRequest,
    commit: string,
    origin: AppOrigin,
  ): Promise<AppView> {
    const source = resolveSource(req);
    const tmp = this.stagingPath();
    try {
      await this.deps.local.mkdirp(path.dirname(tmp));
      let head: string;
      try {
        head = await this.git.clone(source.url, source.ref, tmp, null);
      } catch (err) {
        throw gitProblem(err, source.url);
      }
      // 确认的内容必须是真正会执行的内容：上游期间动了就重来
      if (head !== commit)
        fail(
          "source_changed",
          "The source changed since the preview; preview it again.",
          409,
        );
      const report = await this.checkSource(tmp);
      const { name, manifest } = report.spec;
      this.checkKind(manifest.type);
      this.checkFree(name);
      const view = await this.install(
        { name, type: manifest.type },
        origin,
        async (staging) => {
          await this.deps.local.rename(tmp, staging);
        },
        { enabled: true, subject: "installed" },
      );
      // 首次应用（构建 + 启动）在后台跑：结论由状态与之后的 applyWithin 取
      void this.apply(name, { enable: true }).catch(() => {});
      return view;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** 预览、安装与更新后的复查共用：登记同一套检查，再加一条「被跟踪的文件不许落在文件集的排除范围里」。 */
  private async checkSource(dir: string): Promise<DraftReport> {
    const report = await inspectDraft({ env: this.deps.local, path: dir });
    const offenders = (await new AppRepo(dir).tracked()).filter((file) =>
      report.skip(file, false),
    );
    if (offenders.length > 0)
      fail(
        "bad_app",
        `The repository tracks files an app never carries (${offenders.slice(0, 5).join(", ")}): remove them from the repository first.`,
        400,
      );
    return report;
  }

  /** 上游 app.yaml 与 APP.md 合起来读：给出命令变化；上游不合法时只给一句话问题。 */
  private async upstreamChanges(
    name: string,
    repo: AppRepo,
    upstream: string,
  ): Promise<{ changes: CommandChange[]; upstreamProblem: string | null }> {
    const manifestText = await repo.fileAt(upstream, MANIFEST_FILE);
    const appMd = await repo.fileAt(upstream, APP_FILE);
    if (manifestText === null || appMd === null)
      return {
        changes: [],
        upstreamProblem: `The upstream repository has no ${manifestText === null ? MANIFEST_FILE : APP_FILE}.`,
      };
    // 名字来自上游 APP.md，这里只要清单合不合法，不对名字
    const parsed = parseAppSpec(appMd, manifestText);
    if ("problem" in parsed)
      return { changes: [], upstreamProblem: parsed.problem };
    const current = this.manifestOf(name);
    return {
      changes:
        current === null ? [] : commandChanges(current, parsed.spec.manifest),
      upstreamProblem: null,
    };
  }

  private async updateOne(
    name: string,
    to: string,
    origin: AppOrigin,
  ): Promise<UpdateResult> {
    const dir = this.dirOf(name);
    const repo = new AppRepo(dir);
    this.record(name);
    if (repo.merging())
      fail(
        "app_merging",
        "An update is already waiting for its conflicts: finish or abort it first.",
        409,
      );
    // 没有来源、固定在标签的没有更新（与 checkUpdate 同一套前置判断）
    const url = await repo.originUrl();
    if (url === null)
      fail(
        "not_updatable",
        "This app was created on this server and has no upstream to pull from.",
        400,
      );
    if ((await repo.branch()) === null)
      fail(
        "not_updatable",
        "This app is pinned to a tag, so it has no updates.",
        400,
      );
    await this.commitNow(name);
    try {
      await this.git.refresh(dir);
    } catch (err) {
      throw gitProblem(err, url);
    }
    const upstream = await repo.upstream();
    if (upstream === null)
      fail(
        "not_updatable",
        "This app has no tracked branch, so it has no updates.",
        400,
      );
    if ((await repo.revSha(upstream)) !== to)
      fail(
        "source_changed",
        "The source changed since the preview; preview it again.",
        409,
      );
    if ((await repo.incoming(upstream, 1)).length === 0)
      return { status: "up_to_date" };
    const before = await repo.headSha();
    if (before === null)
      fail("update_failed", "The local history could not be read.", 500);
    const merged = await repo.mergeUpstream(
      upstream,
      formatSubject(toSource(origin), "update"),
    );
    if (merged.result === "failed")
      fail("update_failed", merged.output.trim(), 409);
    if (merged.result === "conflict")
      // 程序不动、也不 apply：等 agent 消掉标记再 finish
      return { status: "conflict", files: await repo.conflicts() };
    await this.settleUpdate(name, repo, before);
    return { status: "updated" };
  }

  private async finishUpdateOne(
    name: string,
    origin: AppOrigin,
  ): Promise<UpdateResult> {
    this.record(name);
    const repo = new AppRepo(this.dirOf(name));
    if (!repo.merging())
      fail("not_merging", "No update is waiting for conflicts.", 409);
    // git 里仍是未合并状态的路径：标记还在就还不能提交
    const left = await repo.withMarkers(await repo.conflicts());
    if (left.length > 0) return { status: "conflict", files: left };
    if (
      (await repo.finishMerge(formatSubject(toSource(origin), "update"))) ===
      null
    )
      fail("update_failed", "The merge could not be committed.", 500);
    // 刚提交的合并提交的第一个父提交就是合并之前的本地头
    await this.settleUpdate(name, repo, "HEAD^1");
    return { status: "updated" };
  }

  private async abortUpdateOne(name: string): Promise<void> {
    this.record(name);
    const repo = new AppRepo(this.dirOf(name));
    if (!repo.merging())
      fail("not_merging", "No update is waiting for conflicts.", 409);
    if (!(await repo.abortMerge()))
      fail("update_failed", "The merge could not be aborted.", 500);
  }

  /**
   * 合并之后重过预览那套检查（上游可能新加符号链接、改坏清单）：不合格就退回合并之前的提交并报原因，
   * 合格就在后台 apply（applyOne 自己会在类型与清单对不上时对账，这里不再 reconcile：那也是 serial）。
   */
  private async settleUpdate(
    name: string,
    repo: AppRepo,
    before: string,
  ): Promise<void> {
    try {
      await this.checkSource(this.dirOf(name));
    } catch (err) {
      await repo.resetHard(before);
      const reason = err instanceof Error ? err.message : String(err);
      fail("bad_app", `The update was rolled back: ${reason}`, 400);
    }
    void this.apply(name, { force: true }).catch(() => {});
  }

  /** 来源视图：来源就是仓库里的 origin 与跟踪分支（不读库、也不读 app.yaml）。 */
  private async sourceOf(name: string): Promise<AppSourceView | null> {
    const repo = new AppRepo(this.dirOf(name));
    const url = await repo.originUrl();
    if (url === null) return null;
    const head = await repo.headSha();
    const branch = await repo.branch();
    return {
      url,
      branch,
      commit: head === null ? "" : head.slice(0, 7),
      pinned: branch === null,
    };
  }

  /** APP.md 的描述，与「为什么会出问题」的一句话（view 与状态文件共用）。 */
  private describe(app: AppRecord): {
    description: string;
    problem: string | null;
  } {
    const parsed = readAppSpec(this.dirOf(app.name), app.name);
    if (!("spec" in parsed))
      return { description: "", problem: parsed.problem };
    const { description, manifest } = parsed.spec;
    if (manifest.type === app.kind) return { description, problem: null };
    const block = this.switchBlock(app, manifest);
    return {
      description,
      problem: `app.yaml says type ${manifest.type}, but the app is still ${app.kind}${block === null ? "" : `: ${block}`}.`,
    };
  }

  private async view(app: AppRecord): Promise<AppView> {
    const { description, problem } = this.describe(app);
    return {
      ...app,
      description,
      problem,
      listening: this.listeners.has(app.name),
      run:
        app.kind === "dynamic" && this.deps.processes
          ? this.deps.processes.status(app.name)
          : null,
      // 列表不遍历目录：pending 只在 get() 里算
      status: this.statusOf(app.name),
    };
  }

  /** 登记 / 新建时写进 .git/info/exclude 的额外行：按刚搬过来的那份清单取构建输出目录。 */
  private async installExclude(dir: string): Promise<string[]> {
    try {
      const parsed = parseManifest(
        await readFile(path.join(dir, MANIFEST_FILE), "utf8"),
      );
      if (!("manifest" in parsed)) return [];
      const { manifest } = parsed;
      return manifest.build !== null && manifest.type === "static"
        ? [`/${manifest.output}/`]
        : [];
    } catch {
      return [];
    }
  }

  /** 内容指纹：APP.md、app.yaml、页面目录、data/ 里最新的修改时间与条目数（上限内）。 */
  private async revOf(name: string): Promise<string> {
    const root = this.dirOf(name);
    let latest = 0;
    let count = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(
        () => [],
      )) {
        if (count >= REV_MAX_ENTRIES) return;
        count++;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else
          latest = Math.max(
            latest,
            (await stat(full).catch(() => null))?.mtimeMs ?? 0,
          );
      }
    };
    for (const file of [APP_FILE, MANIFEST_FILE])
      latest = Math.max(
        latest,
        (await stat(path.join(root, file)).catch(() => null))?.mtimeMs ?? 0,
      );
    await walk(path.join(root, this.outputOf(name)));
    await walk(path.join(root, "data"));
    return `${Math.floor(latest)}-${count}`;
  }
}
