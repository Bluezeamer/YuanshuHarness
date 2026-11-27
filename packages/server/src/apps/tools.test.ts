// app_register / app_create：先检查（或先看声明）再问用户、卡片内容、批准后的动作、拒绝 / 超时 / 取消、失败报错。
import { describe, expect, test } from "vitest";
import { HttpError } from "../lib/http-error.js";
import type { PromptResult, PromptSpec } from "../session/prompts.js";
import type { AppPeek } from "./service.js";
import type { InstallPreview, UpdateInfo, UpdateResult } from "./share.js";
import type { AppSpec } from "./spec.js";
import type { DraftReport } from "./stage.js";
import {
  APP_CREATE,
  APP_DELETE,
  APP_INSTALL,
  APP_REGISTER,
  APP_RESTART,
  APP_UPDATE,
  appToolsExtension,
  createCard,
  deleteCard,
  installCard,
  registerCard,
  updateCard,
  verdictText,
} from "./tools.js";
import type { ApplyVerdict } from "./types.js";

const STATIC_SPEC: AppSpec = {
  name: "tech",
  description: "每天汇总科技资讯",
  manifest: { type: "static", output: "public", build: null },
};

const REPORT: DraftReport = {
  spec: STATIC_SPEC,
  files: 3,
  bytes: 2048,
  excluded: [],
  skip: () => false,
};

const PREVIEW: InstallPreview = {
  name: "news",
  description: "新闻汇总",
  type: "static",
  build: null,
  start: null,
  cwd: null,
  env: [],
  health: null,
  source: { url: "github.com/acme/news", ref: "main", commit: "a".repeat(40) },
  files: 4,
  bytes: 4096,
};

const UPSTREAM_HEAD = "b".repeat(40);

const UPDATE_INFO: UpdateInfo = {
  updatable: true,
  reason: null,
  upToDate: false,
  to: UPSTREAM_HEAD,
  incoming: [{ sha: UPSTREAM_HEAD, ts: 1, subject: "bigger title" }],
  ahead: 1,
  files: 2,
  changes: [
    { field: "build", from: "npm run build", to: "npm run build -- --minify" },
  ],
  upstreamProblem: null,
  merging: false,
  conflicts: [],
};

const DYNAMIC_SPEC: AppSpec = {
  name: "board",
  description: "看板",
  manifest: {
    type: "dynamic",
    build: null,
    run: {
      start: "node server.js",
      cwd: "src",
      env: [
        { key: "NEWS_API_KEY", secretId: "news-api-key" },
        { key: "LOG_LEVEL", value: "info" },
      ],
    },
    health: { path: "/health", timeoutMs: 30_000 },
  },
};

function setup(
  o: {
    answer?: PromptResult;
    auto?: boolean;
    inspect?: () => Promise<DraftReport>;
    register?: () => Promise<unknown>;
    create?: (declared: unknown, origin: unknown) => Promise<unknown>;
    /** 挂在应用上的任务名 */
    attached?: string[];
    remove?: () => Promise<void>;
    /** applyWithin 的结论；缺省 ok/ready */
    verdict?: ApplyVerdict;
    /** 等结论时记下调用参数 */
    applyCalls?: Array<{
      name: string;
      ms: number;
      opts: { enable?: boolean; force?: boolean } | undefined;
    }>;
    /** 冒烟信号；缺省 null */
    peek?: AppPeek | null;
    /** 已授权的应用名；缺省空（app_restart 会被拒） */
    grantedApps?: string[];
    /** 取应用的详情；缺省返回一个 static 记录（要测不存在时让它抛 404） */
    get?: (name: string) => Promise<unknown>;
    /** 安装预览的内容；缺省 PREVIEW */
    preview?: InstallPreview;
    /** 预览的实现（要测失败时用）；缺省按 preview 返回 */
    previewInstall?: (req: unknown) => Promise<InstallPreview>;
    /** installFromSource 的实现；缺省成功 */
    installFromSource?: (
      req: unknown,
      commit: string,
      origin: unknown,
    ) => Promise<unknown>;
    /** checkUpdate 的结果；缺省 UPDATE_INFO */
    updateInfo?: UpdateInfo;
    /** update / finishUpdate 的结果；缺省 updated */
    updateResult?: UpdateResult;
    /** 记下 update / finishUpdate / abortUpdate 的调用 */
    updateCalls?: Array<{ call: string; name: string; to?: string }>;
    /** 应用详情里的来源（更新卡片要写出来）；缺省没有 */
    appSource?: {
      url: string;
      branch: string | null;
      commit: string;
      pinned: boolean;
    };
  } = {},
) {
  const asked: PromptSpec[] = [];
  const audits: { op: string; summary: string; ok: boolean }[] = [];
  const granted: string[] = [];
  const registered: unknown[] = [];
  const created: unknown[] = [];
  const applyCalls = o.applyCalls ?? [];
  /** inspect 报回来的草稿（register 的默认实现拿它的声明建记录）。 */
  let inspected: DraftReport = REPORT;
  const released: string[] = [];
  const removed: string[] = [];
  const previews: unknown[] = [];
  const installs: unknown[] = [];
  const checks: string[] = [];
  const updateCalls = o.updateCalls ?? [];
  const tools = new Map<string, (p: object) => Promise<string>>();
  appToolsExtension({
    service: () =>
      ({
        get:
          o.get ??
          (async (name: string) => ({
            name,
            description: "每天汇总科技资讯",
            kind: "static",
            localPort: 24100,
            ...(o.appSource === undefined ? {} : { source: o.appSource }),
          })),
        remove:
          o.remove ??
          (async (name: string) => {
            removed.push(name);
          }),
        // 结论与冒烟：默认成功
        applyWithin: async (
          name: string,
          ms: number,
          opts?: { enable?: boolean; force?: boolean },
        ) => {
          applyCalls.push({ name, ms, opts });
          return (
            o.verdict ?? {
              status: "ok",
              phase: "ready",
              entry: null,
              built: false,
            }
          );
        },
        peek: async () => o.peek ?? null,
        // inspect 报回来的草稿：register 用它建记录（与真实服务一致）
        inspect: async () => {
          inspected = await (o.inspect ?? (async () => REPORT))();
          return inspected;
        },
        register:
          o.register ??
          (async (draft: unknown, origin: unknown) => {
            registered.push({ draft, origin });
            return {
              name: inspected.spec.name,
              kind: inspected.spec.manifest.type,
              localPort: 24100,
            };
          }),
        create:
          o.create ??
          (async (declared: unknown, origin: unknown) => {
            created.push({ declared, origin });
            const d = declared as { name: string; type: string };
            return {
              name: d.name,
              kind: d.type,
              localPort: 24101,
            };
          }),
        previewInstall: async (req: unknown) => {
          previews.push(req);
          if (o.previewInstall) return o.previewInstall(req);
          return o.preview ?? PREVIEW;
        },
        installFromSource:
          o.installFromSource ??
          (async (_req: unknown, commit: string, origin: unknown) => {
            installs.push({ commit, origin });
            return { name: "news", kind: "static", localPort: 24102 };
          }),
        checkUpdate: async (name: string) => {
          checks.push(name);
          return o.updateInfo ?? UPDATE_INFO;
        },
        update: async (name: string, to: string) => {
          updateCalls.push({ call: "update", name, to });
          return o.updateResult ?? { status: "updated" };
        },
        finishUpdate: async (name: string) => {
          updateCalls.push({ call: "finish", name });
          return o.updateResult ?? { status: "updated" };
        },
        abortUpdate: async (name: string) => {
          updateCalls.push({ call: "abort", name });
        },
      }) as never,
    tasks: () =>
      ({
        forApp: () => (o.attached ?? []).map((name) => ({ name })),
        releaseApp: async (_name: string, how: string) => {
          released.push(how);
        },
      }) as never,
    ask: async (spec) => {
      asked.push(spec);
      return o.answer ?? { outcome: "answered", optionId: "allow" };
    },
    auto: () => o.auto ?? false,
    audit: (r) => audits.push(r),
    sessionId: "s1",
    locate: async (host, path) =>
      ({
        host: host ?? "local",
        shown: `${host ?? "local"}:${path}`,
        env: { id: "local" },
        path,
      }) as never,
    grant: (name) => granted.push(name),
    granted: (name) => (o.grantedApps ?? []).includes(name),
  })({
    registerTool: (def: {
      name: string;
      execute: unknown;
      description: string;
      parameters: unknown;
    }) => {
      tools.set(
        def.name,
        async (p) =>
          (
            (await (def.execute as (...a: unknown[]) => Promise<never>)(
              "id",
              p,
            )) as {
              content: { text: string }[];
            }
          ).content[0]?.text ?? "",
      );
    },
  } as never);
  return {
    call: tools.get(APP_REGISTER) as (p: object) => Promise<string>,
    make: tools.get(APP_CREATE) as (p: object) => Promise<string>,
    del: tools.get(APP_DELETE) as (p: object) => Promise<string>,
    restart: tools.get(APP_RESTART) as (p: object) => Promise<string>,
    install: tools.get(APP_INSTALL) as (p: object) => Promise<string>,
    update: tools.get(APP_UPDATE) as (p: object) => Promise<string>,
    asked,
    audits,
    granted,
    registered,
    created,
    released,
    removed,
    previews,
    installs,
    checks,
    updateCalls,
    applyCalls,
  };
}

const args = { host: "server", path: "/work/tech-draft" };

describe("app_register", () => {
  test("检查通过后问用户：卡片写明名字、描述、类型、位置、文件数与大小、对外提供的提醒；批准后登记并授权本会话", async () => {
    const x = setup();
    const out = await x.call(args);
    expect(x.asked).toHaveLength(1);
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("把这个草稿登记为内部应用？");
    expect(card.body).toContain("名称：tech");
    expect(card.body).toContain("描述：每天汇总科技资讯");
    expect(card.body).toContain("类型：static");
    expect(card.body).toContain("草稿位置：server:/work/tech-draft");
    expect(card.body).toContain("3 个文件，共 2 KB");
    expect(card.body).toContain("任何能登录这台 Server 的人都能访问");
    // static 不说启动命令与信任
    expect(card.body).not.toContain("启动命令");
    expect(card.body).not.toContain("同级信任");
    expect(x.registered).toEqual([
      {
        draft: { env: { id: "local" }, path: "/work/tech-draft" },
        origin: { by: "agent", sessionId: "s1" },
      },
    ]);
    expect(x.granted).toEqual(["tech"]);
    expect(out).toContain('Registered static app "tech"');
    expect(out).toContain('path="/apps/tech/"');
    // 新的文件集规则：不再说「依赖目录被丢下」，改成 .gitignore 与 data/
    expect(out).toContain(".gitignore");
    expect(out).toContain("data/ was not copied");
    expect(out).toContain('path="/apps/tech/data/"');
    expect(out).not.toContain("Left behind");
    expect(x.audits).toEqual([
      { op: "app_register", summary: "app_register: tech (static)", ok: true },
    ]);
  });

  test("dynamic 应用：结论里给入口与冒烟一行；不动手时不提日志位置；static 不提入口", async () => {
    const x = setup({
      inspect: async () => ({
        spec: { ...DYNAMIC_SPEC, name: "tech" },
        files: 4,
        bytes: 4096,
        excluded: [],
        skip: () => false,
      }),
      verdict: {
        status: "ok",
        phase: "healthy",
        entry: "http://127.0.0.1:24102",
        built: false,
      },
      peek: { status: 200, title: "看板", bytes: 512 },
    });
    const out = await x.call(args);
    expect(out).toContain('App "tech" is healthy.');
    expect(out).toContain("Entry: http://127.0.0.1:24102");
    expect(out).toContain('GET / answers 200, title "看板", 512 bytes.');
    expect(out).not.toContain(".run.log");
    const y = setup();
    const plain = await y.call(args);
    expect(plain).not.toContain("Entry:");
    expect(plain).toContain("data/ was not copied");
  });

  test("用户拒绝：什么都没登记、没授权，带上他写的话；超时与撤销各有说法", async () => {
    const x = setup({
      answer: { outcome: "answered", optionId: "deny", text: "先别" },
    });
    expect(await x.call(args)).toContain("They wrote: 先别");
    expect(x.registered).toEqual([]);
    expect(x.granted).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "app_register", ok: false });
    expect(
      await setup({ answer: { outcome: "timeout" } }).call(args),
    ).toContain("did not answer");
    expect(
      await setup({ answer: { outcome: "cancelled" } }).call(args),
    ).toContain("cancelled");
  });

  test("完全允许档或工具规则放行（auto）：不问", async () => {
    const x = setup({ auto: true });
    await x.call(args);
    expect(x.asked).toHaveLength(0);
    expect(x.granted).toEqual(["tech"]);
  });

  test("结果里带首次 apply 的结论：join 那次后台 apply（enable，等 90 秒）而不是另起一次", async () => {
    const x = setup({
      verdict: {
        status: "ok",
        phase: "ready",
        entry: null,
        built: true,
      },
      peek: { status: 200, title: "科技", bytes: 256 },
    });
    const out = await x.call(args);
    expect(x.applyCalls).toEqual([
      { name: "tech", ms: 90_000, opts: { enable: true } },
    ]);
    expect(out).toContain('App "tech" is ready.');
    expect(out).toContain("Served on forward port 24100");
    expect(out).toContain("The build ran and succeeded.");
    expect(out).toContain('GET / answers 200, title "科技", 256 bytes.');
    // 结论排在那几句之后、APP.md 提醒之前
    expect(out.indexOf('App "tech" is ready.')).toBeLessThan(
      out.indexOf("Decisions made"),
    );
  });

  test("首次 apply 失败（构建 / 页面）与还没跑完：结果里写清阶段与日志", async () => {
    const failed = setup({
      verdict: {
        status: "failed",
        stage: "build",
        error: "build exited with code 2",
        logTail: "boom from build",
      },
    });
    const out = await failed.call(args);
    expect(out).toContain('App "tech" did not come up: build failed.');
    expect(out).toContain("build exited with code 2");
    expect(out).toContain("Last output:\nboom from build");
    expect(out).toContain('path="/apps/tech/data/.build.log"');
    const output = setup({
      verdict: {
        status: "failed",
        stage: "output",
        error: "public/index.html is missing",
        logTail: "",
      },
    });
    const plain = await output.call(args);
    expect(plain).toContain("output failed");
    // 没有输出的阶段不贴空日志
    expect(plain).not.toContain("Last output:");
    const unfinished = setup({
      verdict: { status: "unfinished", stage: "start", phase: "starting" },
    });
    // 登记等的是 90 秒的首次应用，不是 app_restart 的 120 秒
    expect(await unfinished.call(args)).toContain(
      'App "tech" is still starting after 90 s.',
    );
  });

  test("登记前的检查不过：不打扰用户，把原因原样告诉模型", async () => {
    const x = setup({
      inspect: async () => {
        throw new HttpError(
          "bad_app",
          "The draft has no APP.md: write it first.",
          400,
        );
      },
    });
    expect(await x.call(args)).toBe(
      "Could not register the app: The draft has no APP.md: write it first.",
    );
    expect(x.asked).toHaveLength(0);
  });

  test("批准之后登记失败（如端口用完）：报错给模型，不授权、不记成功", async () => {
    const x = setup({
      register: async () => {
        throw new HttpError(
          "range_exhausted",
          "The forward ports are used up.",
          409,
        );
      },
    });
    expect(await x.call(args)).toContain(
      "Could not register the app: The forward ports are used up.",
    );
    expect(x.granted).toEqual([]);
    expect(x.audits).toEqual([]);
  });
});

test("dynamic 应用的卡片写启动命令、目录、环境变量（只列名字与来源，不列明文）、health 与同级信任", () => {
  const card = registerCard(
    {
      spec: {
        ...DYNAMIC_SPEC,
        manifest: {
          ...DYNAMIC_SPEC.manifest,
          build: { command: "npm ci" },
        },
      },
      files: 10,
      bytes: 5 * 1024 * 1024,
      excluded: ["node_modules", "dist"],
      skip: () => true,
    },
    "dev1:/x",
  );
  expect(card.body).toContain("类型：dynamic");
  expect(card.body).toContain("构建命令：npm ci");
  expect(card.body).toContain("构建命令会在 Server 上执行");
  expect(card.body).toContain("启动命令：node server.js（目录 src）");
  expect(card.body).toContain("与 Server 本机的 bash 同级信任");
  expect(card.body).toContain(
    "需要的环境变量：NEWS_API_KEY（密码库）、LOG_LEVEL（明文）",
  );
  // 明文值不进卡片
  expect(card.body).not.toContain("info");
  expect(card.body).toContain("健康检查：/health");
  expect(card.body).toContain("共 5.0 MB");
  expect(card.body).toContain("不会带过去：node_modules、dist");
});

test("「不会带过去」超过 12 项时只列前 12 项并写总数", () => {
  const excluded = Array.from({ length: 15 }, (_, i) => `dir-${i}`);
  const card = registerCard({ ...REPORT, excluded }, "dev1:/x");
  expect(card.body).toContain("不会带过去：dir-0、dir-1");
  expect(card.body).toContain("dir-11");
  expect(card.body).toContain("共 15 项");
  expect(card.body).not.toContain("dir-12");
});

test("没有被排除的东西时，卡片不提它；static 不提启动、health 与构建", () => {
  const card = registerCard(REPORT, "dev1:/x");
  expect(card.body).not.toContain("不会带过去");
  expect(card.body).not.toContain("启动命令");
  expect(card.body).not.toContain("健康检查");
  expect(card.body).not.toContain("构建命令");
});

describe("app_create", () => {
  const declared = {
    name: "news",
    description: "新闻汇总",
    type: "static" as const,
  };

  test("先问用户：卡片写明名称、描述、类型与空壳、对外提供的提醒；批准后新建并授权本会话", async () => {
    const x = setup();
    const out = await x.make(declared);
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("新建一个内部应用？");
    expect(card.body).toContain("名称：news");
    expect(card.body).toContain("描述：新闻汇总");
    expect(card.body).toContain("类型：static");
    expect(card.body).toContain("这是个空壳");
    expect(card.body).toContain("app.yaml");
    expect(card.body).toContain("创建后立即在转发端口上提供");
    expect(card.body).not.toContain("同级信任");
    expect(x.created).toEqual([
      { declared, origin: { by: "agent", sessionId: "s1" } },
    ]);
    expect(x.granted).toEqual(["news"]);
    expect(out).toContain('Created static app "news"');
    expect(out).toContain("forward port 24101");
    expect(out).toContain('path="/apps/news/"');
    expect(out).toContain("public/index.html");
    expect(out).toContain(".gitignore");
    expect(out).not.toContain("not running");
    expect(x.audits).toEqual([
      { op: "app_create", summary: "app_create: news (static)", ok: true },
    ]);
  });

  test("dynamic：卡片写同级信任与不会自动启动，结果里说程序还没有、写完调 app_restart", async () => {
    const x = setup();
    const out = await x.make({ ...declared, type: "dynamic" });
    const body = (x.asked[0] as PromptSpec).body;
    expect(body).toContain("与 Server 本机的 bash 同级信任");
    expect(body).toContain("空壳不会自动启动");
    expect(body).toContain("程序写好之后 agent 会启动它");
    expect(out).toContain("The skeleton holds APP.md, app.yaml and .gitignore");
    expect(out).toContain(
      "There is no program yet, so the app is not running: write it, declare build and start in app.yaml, then call app_restart.",
    );
    expect(out).not.toContain("Apps page");
  });

  test("用户拒绝 / 超时 / 撤销：什么都没建，带上他写的话", async () => {
    const x = setup({
      answer: { outcome: "answered", optionId: "deny", text: "不要" },
    });
    expect(await x.make(declared)).toContain("They wrote: 不要");
    expect(x.created).toEqual([]);
    expect(x.granted).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "app_create", ok: false });
    expect(
      await setup({ answer: { outcome: "timeout" } }).make(declared),
    ).toContain("nothing was created");
    expect(
      await setup({ answer: { outcome: "cancelled" } }).make(declared),
    ).toContain("cancelled");
  });

  test("完全允许档或工具规则放行（auto）：不问", async () => {
    const x = setup({ auto: true });
    await x.make(declared);
    expect(x.asked).toHaveLength(0);
    expect(x.granted).toEqual(["news"]);
  });

  test("新建失败（如重名）：报错给模型，不授权、不记成功", async () => {
    const x = setup({
      create: async () => {
        throw new HttpError(
          "app_exists",
          'An app named "news" already exists.',
          409,
        );
      },
    });
    expect(await x.make(declared)).toBe(
      'Could not create the app: An app named "news" already exists.',
    );
    expect(x.granted).toEqual([]);
    expect(x.audits).toEqual([]);
  });
});

test("createCard 直接写卡片：static 不说信任，dynamic 说", () => {
  const card = (type: "static" | "dynamic") =>
    createCard({ name: "board", description: "看板", type }).body;
  expect(card("static")).not.toContain("同级信任");
  expect(card("static")).toContain("任何能登录这台 Server 的人都能访问");
  expect(card("dynamic")).toContain("同级信任");
  expect(card("dynamic")).not.toContain("任何能登录这台 Server 的人都能访问");
});

describe("app_delete", () => {
  test("先问用户：卡片写明名称、类型、数据与历史一并删除；批准后删除并写审计", async () => {
    const x = setup();
    const out = await x.del({ name: "tech" });
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("删除应用「tech」？");
    expect(card.body).toContain("data/ 里的数据与全部修改历史");
    expect(card.body).not.toContain("定时任务");
    expect(x.removed).toEqual(["tech"]);
    expect(out).toContain('Deleted app "tech"');
    expect(x.audits).toEqual([
      { op: "app_delete", summary: "app_delete: tech (static)", ok: true },
    ]);
  });

  test("用户拒绝 / 超时：什么都没删，带上他写的话", async () => {
    const x = setup({
      answer: { outcome: "answered", optionId: "deny", text: "留着" },
    });
    expect(await x.del({ name: "tech" })).toContain("They wrote: 留着");
    expect(x.removed).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "app_delete", ok: false });
    const y = setup({ answer: { outcome: "timeout" } });
    expect(await y.del({ name: "tech" })).toContain("nothing was deleted");
    expect(y.removed).toEqual([]);
  });

  test("完全允许档或工具规则放行（auto）：不问", async () => {
    const x = setup({ auto: true });
    await x.del({ name: "tech" });
    expect(x.asked).toHaveLength(0);
    expect(x.removed).toEqual(["tech"]);
  });

  test("挂着任务而没说怎么处理：不打扰用户，列出任务名让模型选；选了之后卡片写明去向并按选择处理", async () => {
    const x = setup({ attached: ["daily", "weekly"] });
    const out = await x.del({ name: "tech" });
    expect(out).toContain("daily, weekly");
    expect(out).toContain("Nothing was deleted");
    expect(x.asked).toHaveLength(0);
    expect(x.removed).toEqual([]);

    await x.del({ name: "tech", tasks: "detach" });
    expect((x.asked[0] as PromptSpec).body).toContain("daily、weekly");
    expect((x.asked[0] as PromptSpec).body).toContain("取消挂靠并暂停");
    expect(x.released).toEqual(["detach"]);
    expect(x.removed).toEqual(["tech"]);

    await x.del({ name: "tech", tasks: "delete" });
    expect((x.asked[1] as PromptSpec).body).toContain("连同运行记录一并删除");
    expect(x.released).toEqual(["detach", "delete"]);
  });

  test("删除失败（如任务在运行）：报错给模型，不记成功", async () => {
    const x = setup({
      remove: async () => {
        throw new HttpError("task_running", "This task is running.", 409);
      },
    });
    expect(await x.del({ name: "tech" })).toBe(
      "Could not delete the app: This task is running.",
    );
    expect(x.audits).toEqual([]);
  });
});

test("dynamic 应用的删除卡片多写一句进程会先停掉", () => {
  const body = (kind: "static" | "dynamic") =>
    deleteCard({ name: "board", description: "看板", kind }, [], undefined)
      .body;
  expect(body("dynamic")).toContain("进程会先停掉");
  expect(body("static")).not.toContain("进程");
});

// ---- app_restart 与结论文字（第 3c 批） ----

const OK_READY: ApplyVerdict = {
  status: "ok",
  phase: "ready",
  entry: null,
  built: false,
};
/** verdictText 的两项：转发端口与等待预算。 */
const WAIT = { localPort: 24100, waitMs: 120_000 };
const OK_HEALTHY: ApplyVerdict = {
  status: "ok",
  phase: "healthy",
  entry: "http://127.0.0.1:24102",
  built: true,
};

test("verdictText：成功给阶段、入口或转发端口、构建与冒烟；peek 没有就不写那一行", () => {
  expect(verdictText("board", OK_HEALTHY, null, WAIT)).toBe(
    [
      'App "board" is healthy.',
      'Entry: http://127.0.0.1:24102 (the agent browser can open it as host="server" with that port).',
      "The build ran and succeeded.",
    ].join("\n"),
  );
  expect(
    verdictText(
      "tech",
      OK_READY,
      { status: 200, title: "科技", bytes: 256 },
      WAIT,
    ),
  ).toBe(
    [
      'App "tech" is ready.',
      "Served on forward port 24100; the user opens it from the Apps page.",
      'GET / answers 200, title "科技", 256 bytes.',
    ].join("\n"),
  );
  // 页面没有标题（peek 的 title 为 null）：冒烟行照样给状态与大小
  expect(
    verdictText(
      "tech",
      OK_READY,
      { status: 200, title: null, bytes: 12 },
      WAIT,
    ),
  ).toContain('GET / answers 200, title "", 12 bytes.');
});

test("verdictText：失败给阶段、原因、日志尾部与修完再调的指引；阶段不同日志不同", () => {
  const build = verdictText(
    "tech",
    {
      status: "failed",
      stage: "build",
      error: "build exited with code 2",
      logTail: "npm ERR! boom",
    },
    null,
    WAIT,
  );
  expect(build).toContain('App "tech" did not come up: build failed.');
  expect(build).toContain("build exited with code 2");
  expect(build).toContain("Last output:\nnpm ERR! boom");
  expect(build).toContain(
    'The log is at host="ys", path="/apps/tech/data/.build.log"',
  );
  expect(build).toContain(
    'Fix the files under host="ys", path="/apps/tech/" and call app_restart again.',
  );
  const start = verdictText(
    "tech",
    { status: "failed", stage: "start", error: "exit 1", logTail: "x" },
    null,
    WAIT,
  );
  expect(start).toContain('path="/apps/tech/data/.run.log"');
  const manifest = verdictText(
    "tech",
    { status: "failed", stage: "manifest", error: "bad yaml", logTail: "" },
    null,
    WAIT,
  );
  // 没有输出的不给空的「Last output:」
  expect(manifest).not.toContain("Last output:");
});

test("verdictText：超时（unfinished）说还在构建 / 启动，指向状态文件与构建日志", () => {
  expect(
    verdictText(
      "board",
      { status: "unfinished", stage: "build", phase: "building" },
      null,
      WAIT,
    ),
  ).toBe(
    [
      'App "board" is still building after 120 s.',
      'Read host="ys", path="/apps/board/.status.json" later, and the build log at data/.build.log.',
    ].join("\n"),
  );
  expect(
    verdictText(
      "board",
      { status: "unfinished", stage: "start", phase: "starting" },
      null,
      WAIT,
    ),
  ).toContain("still starting after 120 s");
});

describe("app_restart", () => {
  test("本会话没有这个应用的写授权：拒绝并说明怎么拿到，不调 apply、写审计", async () => {
    const x = setup();
    const out = await x.restart({ name: "tech" });
    expect(out).toBe(
      'This session has not been allowed to change app "tech". Write one of its files under host="ys", path="/apps/tech/" first (the user is asked once), or ask the user to restart it in the Apps page.',
    );
    expect(x.applyCalls).toEqual([]);
    expect(x.asked).toHaveLength(0);
    expect(x.audits).toEqual([
      { op: "app_restart", summary: "deny app_restart: tech", ok: false },
    ]);
  });

  test("有授权：enable + force 地 apply（等 120 秒），给成功结论并记审计", async () => {
    const x = setup({
      grantedApps: ["tech"],
      verdict: OK_HEALTHY,
      peek: { status: 200, title: "看板", bytes: 512 },
    });
    const out = await x.restart({ name: "tech" });
    expect(x.applyCalls).toEqual([
      { name: "tech", ms: 120_000, opts: { enable: true, force: true } },
    ]);
    expect(out).toContain('App "tech" is healthy.');
    expect(out).toContain("Entry: http://127.0.0.1:24102");
    expect(x.audits).toEqual([
      { op: "app_restart", summary: "app_restart: tech (ok)", ok: true },
    ]);
  });

  test("失败与超时：都记审计（失败不算 ok），结果文字来自 verdictText", async () => {
    const failed = setup({
      grantedApps: ["tech"],
      verdict: {
        status: "failed",
        stage: "start",
        error: "the program exited with code 1",
        logTail: "Error: cannot find module",
      },
    });
    const out = await failed.restart({ name: "tech" });
    expect(out).toContain('App "tech" did not come up: start failed.');
    expect(out).toContain("Error: cannot find module");
    expect(failed.audits).toEqual([
      { op: "app_restart", summary: "app_restart: tech (failed)", ok: false },
    ]);
    const unfinished = setup({
      grantedApps: ["tech"],
      verdict: { status: "unfinished", stage: "build", phase: "building" },
    });
    expect(await unfinished.restart({ name: "tech" })).toContain(
      "is still building after 120 s",
    );
    expect(unfinished.audits[0]).toMatchObject({ ok: false });
  });

  test("应用不存在：把服务的 not_found 原样给模型，不调 apply、不记审计", async () => {
    const x = setup({
      grantedApps: ["ghost"],
      get: async () => {
        throw new HttpError("not_found", 'No app named "ghost".', 404);
      },
    });
    expect(await x.restart({ name: "ghost" })).toBe(
      'Could not restart the app: No app named "ghost".',
    );
    expect(x.applyCalls).toEqual([]);
    expect(x.audits).toEqual([]);
  });
});

describe("app_install", () => {
  const src = { source: "acme/news", ref: "main" };

  test("先预览再问用户：卡片写明会执行的命令、变量、信任与对外提供；批准后按预览的提交号安装并授权", async () => {
    const x = setup({
      preview: {
        ...PREVIEW,
        type: "dynamic",
        build: "npm ci",
        start: "node server.js",
        cwd: "src",
        env: [
          { name: "NEWS_API_KEY", secret: true },
          { name: "LOG_LEVEL", secret: false },
        ],
        health: "/health",
      },
    });
    const out = await x.install(src);
    expect(x.previews).toEqual([src]);
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("从这个仓库安装应用？");
    expect(card.body).toContain("名称：news");
    expect(card.body).toContain("来源：github.com/acme/news（main）");
    expect(card.body).toContain("提交号：aaaaaaa");
    expect(card.body).toContain("构建命令：npm ci");
    expect(card.body).toContain("启动命令：node server.js（目录 src）");
    expect(card.body).toContain(
      "需要的环境变量：NEWS_API_KEY（密码库）、LOG_LEVEL（明文）",
    );
    expect(card.body).toContain("密码库里没有的变量需要你自己补");
    expect(card.body).toContain("健康检查：/health");
    expect(card.body).toContain("4 个文件，共 4 KB");
    expect(card.body).toContain("与 Server 本机的 bash 同级信任");
    expect(card.body).toContain("任何能登录这台 Server 的人都能访问");
    // 装的是预览里那个提交号
    expect(x.installs).toEqual([
      {
        commit: PREVIEW.source.commit,
        origin: { by: "agent", sessionId: "s1" },
      },
    ]);
    expect(x.granted).toEqual(["news"]);
    expect(x.applyCalls).toEqual([
      { name: "news", ms: 90_000, opts: { enable: true } },
    ]);
    expect(out).toContain(
      'Installed static app "news" from github.com/acme/news',
    );
    expect(out).toContain("aaaaaaa");
    expect(out).toContain('path="/apps/news/"');
    expect(out).toContain("app_update");
    expect(x.audits).toEqual([
      {
        op: "app_install",
        summary: "app_install: news (static) ← github.com/acme/news",
        ok: true,
      },
    ]);
  });

  test("用户拒绝 / 超时：什么都没装，带上他写的话", async () => {
    const x = setup({
      answer: { outcome: "answered", optionId: "deny", text: "不要" },
    });
    expect(await x.install(src)).toContain("They wrote: 不要");
    expect(x.installs).toEqual([]);
    expect(x.granted).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "app_install", ok: false });
    expect(
      await setup({ answer: { outcome: "timeout" } }).install(src),
    ).toContain("nothing was installed");
  });

  test("完全允许档或工具规则放行（auto）：不问", async () => {
    const x = setup({ auto: true });
    await x.install(src);
    expect(x.asked).toHaveLength(0);
    expect(x.installs).toHaveLength(1);
  });

  test("预览就失败（来源不合法、取不到仓库）：不问，把原因给模型", async () => {
    const x = setup({
      previewInstall: async () => {
        throw new HttpError(
          "source_not_found",
          "No repository at github.com/acme/gone.",
          404,
        );
      },
    });
    expect(await x.install({ source: "acme/gone" })).toBe(
      "Could not preview the repository: No repository at github.com/acme/gone.",
    );
    expect(x.asked).toHaveLength(0);
    expect(x.installs).toEqual([]);
    expect(x.audits).toEqual([]);
  });

  test("批准后安装失败（如上游动了、名字被占用）：报错给模型，不授权、不记成功", async () => {
    const x = setup({
      installFromSource: async () => {
        throw new HttpError(
          "source_changed",
          "The source changed since the preview; preview it again.",
          409,
        );
      },
    });
    expect(await x.install(src)).toContain(
      "Could not install the app: The source changed since the preview",
    );
    expect(x.granted).toEqual([]);
    expect(x.audits).toEqual([]);
  });
});

describe("app_update", () => {
  test("pull：有新提交时先问用户，卡片写上游提交、本机领先数、改动文件与命令旧 → 新", async () => {
    const x = setup();
    const out = await x.update({ name: "tech" });
    expect(x.checks).toEqual(["tech"]);
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("更新应用「tech」？");
    // 应用详情带着来源：卡片写明上游仓库；测试里的详情没给 source，所以这里不提
    expect(card.body).not.toContain("来源：");
    expect(card.body).toContain("上游有 1 个新提交");
    expect(card.body).toContain("- bigger title");
    expect(card.body).toContain("这台机器上有 1 个提交");
    expect(card.body).toContain("会与上游合并");
    expect(card.body).toContain("改动文件：2 个");
    expect(card.body).toContain(
      "命令变化 build：npm run build → npm run build -- --minify",
    );
    expect(card.body).toContain("与 Server 本机的 bash 同级信任");
    expect(x.updateCalls).toEqual([
      { call: "update", name: "tech", to: UPSTREAM_HEAD },
    ]);
    // 与 app_restart 一样等结论（force），最后给模型的话里有入口结果
    expect(x.applyCalls).toEqual([
      { name: "tech", ms: 120_000, opts: { force: true } },
    ]);
    expect(out).toContain('The update of app "tech" merged and was checked.');
    expect(out).toContain('App "tech" is ready.');
    expect(x.audits).toEqual([
      { op: "app_update", summary: "app_update: tech (updated)", ok: true },
    ]);
  });

  test("pull：卡片写明来源（应用仓库的 origin）", async () => {
    const x = setup({
      appSource: {
        url: "github.com/acme/news",
        branch: "main",
        commit: "a".repeat(7),
        pinned: false,
      },
    });
    await x.update({ name: "tech" });
    expect((x.asked[0] as PromptSpec).body).toContain(
      "来源：github.com/acme/news",
    );
  });

  test("pull：命令没变时卡片写「没有变化」；上游清单有问题时写出来", async () => {
    const x = setup({
      updateInfo: {
        ...UPDATE_INFO,
        changes: [],
        upstreamProblem: "app.yaml type is required",
      },
    });
    await x.update({ name: "tech" });
    const body = (x.asked[0] as PromptSpec).body;
    expect(body).toContain("构建与启动命令没有变化。");
    expect(body).toContain("上游的声明文件有问题");
    expect(body).toContain("app.yaml type is required");
  });

  test("pull：不能更新、已经是最新时不弹卡，直接用英文说明", async () => {
    const pinned = setup({
      updateInfo: { ...UPDATE_INFO, updatable: false, reason: "pinned" },
    });
    expect(await pinned.update({ name: "tech" })).toContain("pinned to a tag");
    expect(pinned.asked).toHaveLength(0);
    const local = setup({
      updateInfo: { ...UPDATE_INFO, updatable: false, reason: "no_source" },
    });
    expect(await local.update({ name: "tech" })).toContain("no upstream");
    expect(local.asked).toHaveLength(0);
    const latest = setup({
      updateInfo: { ...UPDATE_INFO, upToDate: true, incoming: [] },
    });
    expect(await latest.update({ name: "tech" })).toContain("up to date");
    expect(latest.asked).toHaveLength(0);
    expect(latest.updateCalls).toEqual([]);
  });

  test("pull：已经有更新停在冲突上时不弹卡、不再拉，直接说怎么收尾", async () => {
    const x = setup({
      updateInfo: {
        ...UPDATE_INFO,
        to: null,
        merging: true,
        conflicts: ["app.yaml"],
      },
    });
    const out = await x.update({ name: "tech" });
    expect(out).toContain("stopped on conflicts in: app.yaml");
    expect(out).toContain('action="finish"');
    expect(x.asked).toHaveLength(0);
    expect(x.updateCalls).toEqual([]);
  });

  test("pull：用户拒绝，什么都不合并", async () => {
    const x = setup({
      answer: { outcome: "answered", optionId: "deny", text: "以后" },
    });
    expect(await x.update({ name: "tech" })).toContain("They wrote: 以后");
    expect(x.updateCalls).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "app_update", ok: false });
  });

  test("pull：冲突时给模型怎么做（文件、标记、下一步 finish、或用 abort）", async () => {
    const x = setup({
      grantedApps: ["tech"],
      updateResult: {
        status: "conflict",
        files: ["app.yaml", "public/a.html"],
      },
    });
    const out = await x.update({ name: "tech" });
    expect(out).toContain("stopped on conflicts in: app.yaml, public/a.html");
    expect(out).toContain('host="ys", path="/apps/tech/"');
    expect(out).toContain("<<<<<<<");
    expect(out).toContain("=======");
    expect(out).toContain(">>>>>>>");
    expect(out).toContain('action="finish"');
    expect(out).toContain("same batch of parallel tool calls");
    expect(out).toContain('action="abort"');
    // 冲突时不 apply
    expect(x.applyCalls).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "app_update", ok: false });
  });

  test("finish：要写授权（卡片不弹），标记还在回冲突，改好回 updated", async () => {
    const denied = setup({ grantedApps: [] });
    expect(await denied.update({ name: "tech", action: "finish" })).toContain(
      "has not been allowed to change app",
    );
    expect(denied.asked).toHaveLength(0);
    expect(denied.updateCalls).toEqual([]);
    expect(denied.audits[0]).toMatchObject({ op: "app_update", ok: false });

    const left = setup({
      grantedApps: ["tech"],
      updateResult: { status: "conflict", files: ["app.yaml"] },
    });
    expect(await left.update({ name: "tech", action: "finish" })).toContain(
      "stopped on conflicts in: app.yaml",
    );
    expect(left.asked).toHaveLength(0);

    const done = setup({ grantedApps: ["tech"] });
    const out = await done.update({ name: "tech", action: "finish" });
    expect(done.updateCalls).toEqual([{ call: "finish", name: "tech" }]);
    expect(done.asked).toHaveLength(0);
    expect(done.applyCalls).toEqual([
      { name: "tech", ms: 120_000, opts: { force: true } },
    ]);
    expect(out).toContain('The update of app "tech" merged and was checked.');
    expect(done.audits).toEqual([
      { op: "app_update", summary: "app_update: tech (finish)", ok: true },
    ]);
  });

  test("abort：要写授权，不弹卡，回一句话", async () => {
    const denied = setup({ grantedApps: [] });
    expect(await denied.update({ name: "tech", action: "abort" })).toContain(
      "has not been allowed to change app",
    );
    expect(denied.updateCalls).toEqual([]);
    const x = setup({ grantedApps: ["tech"] });
    expect(await x.update({ name: "tech", action: "abort" })).toContain(
      'Dropped the waiting update of app "tech"',
    );
    expect(x.updateCalls).toEqual([{ call: "abort", name: "tech" }]);
    expect(x.asked).toHaveLength(0);
    expect(x.audits).toEqual([
      { op: "app_update", summary: "app_update: tech (abort)", ok: true },
    ]);
  });
});

test("installCard / updateCard 直接写卡片：只列变量名与来源，明文值不进卡片", () => {
  const card = installCard(PREVIEW);
  expect(card.title).toBe("从这个仓库安装应用？");
  expect(card.body).toContain("类型：static");
  expect(card.body).not.toContain("启动命令：");
  expect(card.body).not.toContain("需要的环境变量");
  // static 也照样写明命令会在这台机器上执行：卡片上那句说的是构建与启动
  expect(card.body).toContain("同级信任");
  const update = updateCard("tech", {
    ...UPDATE_INFO,
    incoming: Array.from({ length: 12 }, (_, i) => ({
      sha: UPSTREAM_HEAD,
      ts: 1,
      subject: `commit ${i}`,
    })),
  });
  expect(update.body).toContain("上游有 12 个新提交");
  expect(update.body).toContain("- commit 9");
  expect(update.body).not.toContain("- commit 10");
  expect(update.body).toContain("（还有 2 个）");
});
