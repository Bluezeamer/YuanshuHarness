// app_register / app_create / app_delete / app_restart（apps.md §3）：把一个草稿目录登记成长期存在的内部应用、新建一个空壳、删掉一个应用，
// 或在 agent 改完代码后构建、重启并等它起来（同步给结论）。
// app_install / app_update（apps.md §8）：从一个 git 仓库安装，或从上游拉新（fetch + merge，冲突交给 agent 消）。
// 自动化组的框架工具：登记 / 新建 / 删除 / 安装 / 拉新要用户批准（登记与安装的批准就是转发所需要的那次「用户动作」，agent 自己仍然开不了任何转发）；
// app_restart 与 app_update 的 finish / abort 不审批（只重跑创建时已经批准的命令、只收尾已批准的那次合并），但要求本会话已有这个应用的写授权。
// 无人值守的会话（定时运行、子代理）不提供。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { HttpError } from "../lib/http-error.js";
import type { TaskService } from "../schedule/service.js";
import type { TaskRecord } from "../schedule/types.js";
import type { Located } from "../session/address.js";
import { hostProperty } from "../session/host-param.js";
import type { PromptResult, PromptSpec } from "../session/prompts.js";
import { isTaskFate, removeApp, type TaskFate } from "./remove.js";
import type { AppDeclared, AppPeek, AppService, AppView } from "./service.js";
import type { InstallPreview, UpdateInfo, UpdateResult } from "./share.js";
import type { SourceRequest } from "./source.js";
import type { DraftReport } from "./stage.js";
import { APP_KINDS, type AppKind, type ApplyVerdict } from "./types.js";

export const APP_REGISTER = "app_register";
export const APP_CREATE = "app_create";
export const APP_DELETE = "app_delete";
export const APP_RESTART = "app_restart";
export const APP_INSTALL = "app_install";
export const APP_UPDATE = "app_update";

/** app_restart 等结论的预算：构建 + 启动 + 就绪，超了就回「还在进行」。 */
export const RESTART_WAIT_MS = 120_000;
/** app_register 等首次应用结论的预算（3b 的 register 已在后台触发 apply，这里只是 join）；app_install 同理。 */
export const REGISTER_WAIT_MS = 90_000;

/** 失败结论里附的日志位置：构建与启动有日志，清单 / 页面阶段没有。 */
const logPathOf = (
  stage: "manifest" | "build" | "start" | "output",
): string | null =>
  stage === "build"
    ? "data/.build.log"
    : stage === "start"
      ? "data/.run.log"
      : null;

/** 失败结论里附的日志尾部上限。 */
const VERDICT_TAIL = 2048;

export interface AppToolsDeps {
  service: () => Pick<
    AppService,
    | "inspect"
    | "register"
    | "create"
    | "get"
    | "remove"
    | "applyWithin"
    | "peek"
    | "previewInstall"
    | "installFromSource"
    | "checkUpdate"
    | "update"
    | "finishUpdate"
    | "abortUpdate"
  >;
  /** 删应用时处理挂着的任务。 */
  tasks: () => Pick<TaskService, "forApp" | "releaseApp">;
  ask: (spec: PromptSpec, signal?: AbortSignal) => Promise<PromptResult>;
  /** 完全允许档或工具规则放行：不问。 */
  auto: (tool: string) => boolean;
  /** 审计：做了或被拒了。 */
  audit: (rec: { op: string; summary: string; ok: boolean }) => void;
  sessionId: string;
  /** 草稿位置（与文件工具的 host + path 同一套规则）；不可解析抛 Error，信息直接给模型看。 */
  locate: (host: string | undefined, path: string) => Promise<Located>;
  /** 登记成功后，本会话获得修改这个应用的授权。 */
  grant: (name: string) => void;
  /** 本会话是否已获得修改这个应用的授权（app_restart 的前提）。 */
  granted: (name: string) => boolean;
}

interface Params {
  host?: string;
  path: string;
}

interface CreateParams {
  name: string;
  description: string;
  type: AppKind;
}

interface DeleteParams {
  name: string;
  tasks?: TaskFate;
}

interface RestartParams {
  name: string;
}

interface InstallParams {
  source: string;
  ref?: string;
}

interface UpdateParams {
  name: string;
  action?: "pull" | "finish" | "abort";
}

const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  details: {},
});

const mb = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** 卡片里最多列几个被排除的顶层条目；多出来的只写总数。 */
const EXCLUDED_SHOWN = 12;

/** 批准卡片（给用户看，中文）：写清从目录里读到的声明、草稿位置、文件数与大小，以及登记后会对外提供。 */
export function registerCard(report: DraftReport, shown: string): PromptSpec {
  const { name, description, manifest } = report.spec;
  const run = manifest.type === "dynamic" ? manifest.run : null;
  const count = report.excluded.length;
  const listed = report.excluded.slice(0, EXCLUDED_SHOWN).join("、");
  const lines = [
    `名称：${name}`,
    `描述：${description}`,
    `类型：${manifest.type}`,
  ];
  if (manifest.build)
    lines.push(
      `构建命令：${manifest.build.command}`,
      "构建命令会在 Server 上执行。",
    );
  if (run)
    lines.push(
      `启动命令：${run.start}${run.cwd ? `（目录 ${run.cwd}）` : ""}`,
      "它会以 Server 的用户身份在这台机器上持续运行，与 Server 本机的 bash 同级信任。",
    );
  // 只列名字与来源，明文不进卡片
  if (run && run.env.length > 0)
    lines.push(
      `需要的环境变量：${run.env.map((e) => `${e.key}（${e.secretId === undefined ? "明文" : "密码库"}）`).join("、")}`,
    );
  if (manifest.type === "dynamic" && manifest.health.path !== null)
    lines.push(`健康检查：${manifest.health.path}`);
  lines.push(
    `草稿位置：${shown}`,
    `内容：${report.files} 个文件，共 ${mb(report.bytes)}`,
  );
  if (count > 0)
    lines.push(
      `不会带过去：${listed}${count > EXCLUDED_SHOWN ? `，共 ${count} 项` : ""}（按草稿的 .gitignore 与 Server 的固定排除：依赖与构建产物在 Server 上重建，data/ 从不随登记带过去）`,
    );
  lines.push("登记后会在转发端口上提供，任何能登录这台 Server 的人都能访问。");
  return {
    source: "approval",
    input: "text",
    title: "把这个草稿登记为内部应用？",
    body: lines.join("\n"),
    options: [
      { id: "allow", label: "登记" },
      { id: "deny", label: "拒绝" },
    ],
    detail: { tool: APP_REGISTER, summary: `${name} ← ${shown}` },
  };
}

/** 新建卡片（给用户看，中文）：说清只是一个空壳，代码稍后由 agent 在应用目录里写。 */
export function createCard(declared: AppDeclared): PromptSpec {
  const lines = [
    `名称：${declared.name}`,
    `描述：${declared.description}`,
    `类型：${declared.type}`,
    "这是个空壳：建好之后 agent 会在应用目录里写代码，并在 app.yaml 里声明构建与启动命令。",
  ];
  if (declared.type === "dynamic")
    lines.push(
      "启动命令会以 Server 的用户身份在这台机器上持续运行，与 Server 本机的 bash 同级信任。",
      "空壳不会自动启动：程序写好之后 agent 会启动它（也可以由你在应用页里启动）。",
    );
  else
    lines.push(
      "创建后立即在转发端口上提供，任何能登录这台 Server 的人都能访问。",
    );
  return {
    source: "approval",
    input: "text",
    title: "新建一个内部应用？",
    body: lines.join("\n"),
    options: [
      { id: "allow", label: "新建" },
      { id: "deny", label: "拒绝" },
    ],
    detail: {
      tool: APP_CREATE,
      summary: `${declared.name} (${declared.type})`,
    },
  };
}

/** 删除卡片（给用户看，中文）：写明删什么、不可恢复，以及挂着的任务会怎样。 */
export function deleteCard(
  app: { name: string; description: string; kind: AppKind },
  attached: TaskRecord[],
  fate: TaskFate | undefined,
): PromptSpec {
  const lines = [
    `名称：${app.name}`,
    `描述：${app.description}`,
    `类型：${app.kind}`,
    "应用目录会整个删掉，包括 data/ 里的数据与全部修改历史，无法恢复；转发端口也随之关闭。",
  ];
  if (app.kind === "dynamic") lines.push("它的进程会先停掉。");
  if (attached.length > 0)
    lines.push(
      `挂在它上面的定时任务：${attached.map((t) => t.name).join("、")}`,
      fate === "delete"
        ? "这些任务会连同运行记录一并删除。"
        : "这些任务会取消挂靠并暂停，任务本身留着。",
    );
  return {
    source: "approval",
    input: "text",
    title: `删除应用「${app.name}」？`,
    body: lines.join("\n"),
    options: [
      { id: "allow", label: "删除" },
      { id: "deny", label: "拒绝" },
    ],
    detail: { tool: APP_DELETE, summary: app.name },
  };
}

/** 安装卡片（给用户看，中文）：确认的内容就是真正会执行的内容，并写明信任模型与变量从哪里来。 */
export function installCard(preview: InstallPreview): PromptSpec {
  const lines = [
    `名称：${preview.name}`,
    `描述：${preview.description}`,
    `类型：${preview.type}`,
    `来源：${preview.source.url}（${preview.source.ref ?? "默认分支"}）`,
    `提交号：${preview.source.commit.slice(0, 7)}`,
  ];
  if (preview.build !== null) lines.push(`构建命令：${preview.build}`);
  if (preview.start !== null)
    lines.push(
      `启动命令：${preview.start}${preview.cwd === null ? "" : `（目录 ${preview.cwd}）`}`,
    );
  // 只列名字与来源，明文的值不进卡片
  if (preview.env.length > 0)
    lines.push(
      `需要的环境变量：${preview.env.map((e) => `${e.name}（${e.secret ? "密码库" : "明文"}）`).join("、")}`,
      "密码库里没有的变量需要你自己补。",
    );
  if (preview.health !== null) lines.push(`健康检查：${preview.health}`);
  lines.push(
    `内容：${preview.files} 个文件，共 ${mb(preview.bytes)}`,
    "构建与启动命令会以 Server 的用户身份在这台机器上执行，与 Server 本机的 bash 同级信任。",
    "安装后会在转发端口上提供，任何能登录这台 Server 的人都能访问。",
  );
  return {
    source: "approval",
    input: "text",
    title: "从这个仓库安装应用？",
    body: lines.join("\n"),
    options: [
      { id: "allow", label: "安装" },
      { id: "deny", label: "拒绝" },
    ],
    detail: {
      tool: APP_INSTALL,
      summary: `${preview.name} ← ${preview.source.url}`,
    },
  };
}

/** 更新卡片里最多列几条上游提交的标题；多出来的只写总数。 */
const INCOMING_SHOWN = 10;

/** 更新卡片（给用户看，中文）：上游来了什么、命令变没变、本机的修改会怎样。url 是应用仓库的 origin。 */
export function updateCard(
  name: string,
  info: UpdateInfo,
  url: string | null = null,
): PromptSpec {
  const lines: string[] = [];
  if (url !== null) lines.push(`来源：${url}`);
  if (info.incoming.length > 0)
    lines.push(
      `上游有 ${info.incoming.length} 个新提交：`,
      ...info.incoming
        .slice(0, INCOMING_SHOWN)
        .map((c) => `- ${c.subject === "" ? "（无标题）" : c.subject}`),
    );
  if (info.incoming.length > INCOMING_SHOWN)
    lines.push(`（还有 ${info.incoming.length - INCOMING_SHOWN} 个）`);
  if (info.ahead > 0)
    lines.push(
      `这台机器上有 ${info.ahead} 个提交（你与 agent 的修改），会与上游合并。`,
    );
  lines.push(`改动文件：${info.files} 个`);
  if (info.changes.length > 0)
    for (const c of info.changes)
      lines.push(
        `命令变化 ${c.field}：${c.from ?? "（无）"} → ${c.to ?? "（无）"}`,
      );
  else lines.push("构建与启动命令没有变化。");
  if (info.upstreamProblem !== null)
    lines.push(`上游的声明文件有问题，合并后会被回退：${info.upstreamProblem}`);
  lines.push(
    "构建与启动命令会以 Server 的用户身份在这台机器上执行，与 Server 本机的 bash 同级信任。",
  );
  return {
    source: "approval",
    input: "text",
    title: `更新应用「${name}」？`,
    body: lines.join("\n"),
    options: [
      { id: "allow", label: "更新" },
      { id: "deny", label: "拒绝" },
    ],
    detail: {
      tool: APP_UPDATE,
      summary: `${APP_UPDATE}: ${name}${info.to === null ? "" : ` → ${info.to.slice(0, 7)}`}`,
    },
  };
}

/** apply 的结论翻成能看的话（英文，纯函数）：成功给入口，失败给阶段与日志尾部，超时说还在进行。 */
export function verdictText(
  name: string,
  verdict: ApplyVerdict,
  peek: AppPeek | null,
  o: { localPort: number; waitMs: number },
): string {
  if (verdict.status === "ok") {
    const lines = [
      `App "${name}" is ${verdict.phase}.`,
      ...(verdict.entry !== null
        ? [
            `Entry: ${verdict.entry} (the agent browser can open it as host="server" with that port).`,
          ]
        : verdict.phase === "ready"
          ? // static 没有进程，入口就是应用的转发端口
            [
              `Served on forward port ${o.localPort}; the user opens it from the Apps page.`,
            ]
          : []),
      ...(verdict.built ? ["The build ran and succeeded."] : []),
      ...(peek === null
        ? []
        : [
            `GET / answers ${peek.status}, title "${peek.title ?? ""}", ${peek.bytes} bytes.`,
          ]),
    ];
    return lines.join("\n");
  }
  if (verdict.status === "failed")
    return [
      `App "${name}" did not come up: ${verdict.stage} failed.`,
      verdict.error,
      ...(verdict.logTail.trim() === ""
        ? []
        : ["Last output:", verdict.logTail.slice(-VERDICT_TAIL)]),
      // 只有构建与启动有日志：清单 / 页面阶段没有
      ...(logPathOf(verdict.stage) === null
        ? []
        : [
            `The log is at host="ys", path="/apps/${name}/${logPathOf(verdict.stage)}".`,
          ]),
      `Fix the files under host="ys", path="/apps/${name}/" and call app_restart again.`,
    ].join("\n");
  return [
    `App "${name}" is still ${verdict.stage === "build" ? "building" : "starting"} after ${Math.round(o.waitMs / 1000)} s.`,
    `Read host="ys", path="/apps/${name}/.status.json" later, and the build log at data/.build.log.`,
  ].join("\n");
}

export function appToolsExtension(deps: AppToolsDeps): ExtensionFactory {
  const problem = (doing: string, e: unknown) => {
    if (e instanceof Error) return text(`Could not ${doing}: ${e.message}`);
    throw e;
  };

  /** 用户没答应时给模型的话；`what` 是没做成的事。 */
  const refusal = (r: PromptResult, what: string) =>
    text(
      r.outcome === "timeout"
        ? `The user did not answer; ${what}.`
        : r.outcome === "cancelled"
          ? `The approval was cancelled; ${what}.`
          : `The user declined.${r.text?.trim() ? ` They wrote: ${r.text}` : ""}`,
    );

  return (pi) => {
    pi.registerTool({
      name: APP_REGISTER,
      label: "登记应用",
      description:
        'Turn a finished draft directory into a long-lived internal app that the user opens in their own browser (a page, dashboard or small tool that stays available and can be adjusted over time). Read the skill yuanshu-apps first: it says how to shape the draft, what APP.md, app.yaml and .gitignore must contain and how to check the page before registering. The draft is a directory holding APP.md (front matter name and description), app.yaml (the manifest the Server reads: type static, or type dynamic with the command that starts the app; a static app keeps its page in the output directory, public by default, unless a build produces it) and a .gitignore, which is required. What takes part is decided by that .gitignore plus the fixed exclusions of the Server (data/, node_modules/, .venv/, __pycache__/, .env and .env.*): only the remaining files are copied and recorded in the app\'s history, so dependencies and build outputs are installed or produced on the Server by the build command or the start command. data/ never travels with a registration. The user approves every registration. The harness serves the app on a forward port and gives this session permission to edit it under host="ys", path="/apps/<name>/"; the draft you registered from stays where it is and is no longer the app, so keep editing the app under ys, not the draft. To create an app from scratch instead, use app_create; to delete one use app_delete.',
      parameters: {
        type: "object",
        properties: {
          host: hostProperty(
            'Host, or host:directory, that the draft "path" is on. Omit to use the current directory. A host on its own needs an absolute path.',
          ),
          path: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description:
              "The draft directory (the one that contains APP.md and app.yaml)",
          },
        },
        required: ["path"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as Params;
        let located: Located;
        let report: DraftReport;
        try {
          located = await deps.locate(p.host, p.path);
          report = await deps.service().inspect({
            env: located.env,
            path: located.path,
          });
        } catch (e) {
          return problem("register the app", e);
        }
        if (!deps.auto(APP_REGISTER)) {
          const r = await deps.ask(registerCard(report, located.shown), signal);
          if (!(r.outcome === "answered" && r.optionId === "allow")) {
            deps.audit({
              op: APP_REGISTER,
              summary: `deny ${APP_REGISTER}: ${report.spec.name}`,
              ok: false,
            });
            return refusal(r, "nothing was registered");
          }
        }
        try {
          const view = await deps.service().register(
            { env: located.env, path: located.path },
            {
              by: "agent",
              sessionId: deps.sessionId,
            },
          );
          deps.grant(view.name);
          deps.audit({
            op: APP_REGISTER,
            summary: `${APP_REGISTER}: ${view.name} (${view.kind})`,
            ok: true,
          });
          // 登记已在后台触发了首次 apply：这里只是 join，拿到结论给模型
          const verdict = await deps
            .service()
            .applyWithin(view.name, REGISTER_WAIT_MS, { enable: true });
          const peek = await deps
            .service()
            .peek(view.name)
            .catch(() => null);
          return text(
            [
              `Registered ${view.kind} app "${view.name}" (${report.files} files), served on forward port ${view.localPort} of the Server.`,
              `From now on edit the app under host="ys", path="/apps/${view.name}/" (this session is allowed to). The draft at ${located.shown} is no longer the app.`,
              `The app's history and its directory hold what passed the .gitignore and the fixed exclusions of the Server; data/ was not copied. Move any runtime data the app needs with transfer_files to host="ys", path="/apps/${view.name}/data/" (it lives outside git).`,
              verdictText(view.name, verdict, peek, {
                localPort: view.localPort,
                waitMs: REGISTER_WAIT_MS,
              }),
              'Record the decisions made so far in the "Decisions made" section of APP.md.',
            ].join("\n"),
          );
        } catch (e) {
          if (e instanceof HttpError || e instanceof Error)
            return problem("register the app", e);
          throw e;
        }
      },
    });

    pi.registerTool({
      name: APP_CREATE,
      label: "新建应用",
      description:
        'Create a new internal app from nothing: the Server writes a skeleton (APP.md, app.yaml, a .gitignore that only has comments, and for a static app a placeholder page) at host="ys", path="/apps/<name>/", and this session may then build the app there. Use it when the user wants a new app that has no draft yet; to turn an existing directory into an app use app_register instead. Read the skill yuanshu-apps first: it says how to shape an app and what app.yaml must contain. The user approves every creation. A static app is served on a forward port as soon as it exists. A dynamic app is created stopped: write the program, declare the build and start commands in app.yaml, then call app_restart (the Server injects $PORT). Name: lowercase letters, digits and single hyphens.',
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description:
              "Name of the new app (also its directory under /apps/)",
          },
          description: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "One sentence saying what the app is for",
          },
          type: {
            type: "string",
            enum: [...APP_KINDS],
            description:
              "static: pages the Server serves from a directory; dynamic: a program the Server keeps running and forwards to",
          },
        },
        required: ["name", "description", "type"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as CreateParams;
        const declared: AppDeclared = {
          name: p.name,
          description: p.description,
          type: p.type,
        };
        if (!deps.auto(APP_CREATE)) {
          const r = await deps.ask(createCard(declared), signal);
          if (!(r.outcome === "answered" && r.optionId === "allow")) {
            deps.audit({
              op: APP_CREATE,
              summary: `deny ${APP_CREATE}: ${p.name}`,
              ok: false,
            });
            return refusal(r, "nothing was created");
          }
        }
        let view: AppView;
        try {
          view = await deps.service().create(declared, {
            by: "agent",
            sessionId: deps.sessionId,
          });
        } catch (e) {
          return problem("create the app", e);
        }
        deps.grant(view.name);
        deps.audit({
          op: APP_CREATE,
          summary: `${APP_CREATE}: ${view.name} (${view.kind})`,
          ok: true,
        });
        const files =
          view.kind === "static"
            ? "APP.md, app.yaml, .gitignore and public/index.html"
            : "APP.md, app.yaml and .gitignore";
        return text(
          [
            `Created ${view.kind} app "${view.name}" on forward port ${view.localPort} of the Server. Edit it under host="ys", path="/apps/${view.name}/" (this session is allowed to).`,
            `The skeleton holds ${files}${view.kind === "static" ? " (a placeholder page, already served)" : ""}, recorded as the first commit of the app.`,
            ...(view.kind === "dynamic"
              ? [
                  `There is no program yet, so the app is not running: write it, declare build and start in app.yaml, then call app_restart.`,
                ]
              : []),
            `Write down what the app is for in APP.md (keep the index there short and put details in docs/), and list in .gitignore everything that must not be copied or recorded: private files, build outputs and caches.`,
          ].join("\n"),
        );
      },
    });

    pi.registerTool({
      name: APP_DELETE,
      label: "删除应用",
      description:
        'Delete an internal app: its directory with data/ and the whole change history (this cannot be undone), and its program if it has one. The user approves every deletion. If scheduled tasks belong to the app, say what happens to them with tasks: "delete" removes them too, "detach" keeps them, detached from the app and paused. Do not delete an app just to change its type or contents: edit it under host="ys", path="/apps/<name>/" instead (app.yaml decides the type).',
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description: "Name of the app to delete",
          },
          tasks: {
            type: "string",
            enum: ["delete", "detach"],
            description:
              "What to do with the scheduled tasks that belong to the app. Required when there are any",
          },
        },
        required: ["name"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as DeleteParams;
        let app: AppView;
        let attached: TaskRecord[];
        try {
          app = await deps.service().get(p.name);
          attached = deps.tasks().forApp(p.name);
        } catch (e) {
          return problem("delete the app", e);
        }
        if (attached.length > 0 && !isTaskFate(p.tasks))
          return text(
            `Tasks belong to app "${p.name}": ${attached.map((t) => t.name).join(", ")}. Call app_delete again with tasks="delete" to delete them too, or tasks="detach" to keep them paused and detached; ask the user if it is unclear which they want. Nothing was deleted.`,
          );
        if (!deps.auto(APP_DELETE)) {
          const r = await deps.ask(deleteCard(app, attached, p.tasks), signal);
          if (!(r.outcome === "answered" && r.optionId === "allow")) {
            deps.audit({
              op: APP_DELETE,
              summary: `deny ${APP_DELETE}: ${p.name}`,
              ok: false,
            });
            return refusal(r, "nothing was deleted");
          }
        }
        try {
          await removeApp(deps.service(), deps.tasks(), p.name, p.tasks);
        } catch (e) {
          return problem("delete the app", e);
        }
        deps.audit({
          op: APP_DELETE,
          summary: `${APP_DELETE}: ${p.name} (${app.kind})`,
          ok: true,
        });
        return text(
          `Deleted app "${p.name}" with its data and history.${attached.length > 0 ? ` Its scheduled tasks were ${p.tasks === "delete" ? "deleted" : "detached and paused"}.` : ""}`,
        );
      },
    });

    // 不审批（只重跑创建时已经批准的命令），但本会话得先有改这个应用的授权：
    // 写它的文件会过那道授权卡片，卡片写明命令会以 Server 的用户身份执行。
    pi.registerTool({
      name: APP_RESTART,
      label: "重启应用",
      description:
        'Build, restart and check an internal app after you changed its files: it runs app.yaml build if the source changed, starts the program again, waits for it to come up and answers with the result (the entry URL on success, the failing stage with the tail of the log on failure, or "still building/starting" when it takes longer than 2 minutes, in which case read host="ys", path="/apps/<name>/.status.json" later). Call it after every change you make under host="ys", path="/apps/<name>/", and once you wrote the program of an app created with app_create. Call it in a step after the writes have finished, never in the same batch of parallel tool calls as the writes (it would read the old files). It does not ask the user, but this session must already be allowed to change the app (which the Apps page or one approved write under host="ys", path="/apps/<name>/" gives). The build and start commands run on the Server as its user, like bash on this machine; a changed app.yaml is not re-approved by this tool.',
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description: "Name of the app to build, restart and check",
          },
        },
        required: ["name"],
      } as never,
      async execute(_id, params) {
        const p = params as RestartParams;
        let app: AppView;
        try {
          app = await deps.service().get(p.name);
        } catch (e) {
          return problem("restart the app", e);
        }
        if (!deps.granted(p.name)) {
          deps.audit({
            op: APP_RESTART,
            summary: `deny ${APP_RESTART}: ${p.name}`,
            ok: false,
          });
          return text(
            `This session has not been allowed to change app "${p.name}". Write one of its files under host="ys", path="/apps/${p.name}/" first (the user is asked once), or ask the user to restart it in the Apps page.`,
          );
        }
        const verdict = await deps
          .service()
          .applyWithin(p.name, RESTART_WAIT_MS, { enable: true, force: true });
        const peek = await deps
          .service()
          .peek(p.name)
          .catch(() => null);
        deps.audit({
          op: APP_RESTART,
          summary: `${APP_RESTART}: ${p.name} (${verdict.status})`,
          ok: verdict.status === "ok",
        });
        return text(
          verdictText(p.name, verdict, peek, {
            localPort: app.localPort,
            waitMs: RESTART_WAIT_MS,
          }),
        );
      },
    });

    pi.registerTool({
      name: APP_INSTALL,
      label: "安装应用",
      description:
        'Install an internal app from a git repository: the repository is cloned into host="ys", path="/apps/<name>/", so from then on it is an ordinary app whose history is the upstream history plus the changes made here (an install is more like a fork than a reference). Write the source the same way as for skill_install (https://host/owner/repo, owner/repo, host/owner/repo@branch-or-tag; https only, no user name or password, no subdirectory: the app is the root of its repository). Omit ref to follow the default branch; a branch can be updated later with app_update, a tag is pinned and has no updates. Before asking you get a preview of exactly what will run: the name, the type, the build and start commands, the names of the environment variables it needs and its size; the user approves it, and the commit shown in the preview is the one installed (if the repository moved in between, install nothing and preview again). Secrets from the user\'s secret store are not created here: variables that the store does not have must be added by the user. Never install a repository you have not looked at: its build and start commands run on the Server as its user, like bash on this machine.',
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            minLength: 1,
            maxLength: 2048,
            description:
              "Repository address: https://host/owner/repo, owner/repo, or host/owner/repo@branch-or-tag",
          },
          ref: {
            type: "string",
            minLength: 1,
            maxLength: 255,
            description:
              "Branch or tag to install instead of the default branch. Do not pass it when the address already carries one",
          },
        },
        required: ["source"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as InstallParams;
        const req: SourceRequest = {
          source: p.source,
          ...(p.ref === undefined ? {} : { ref: p.ref }),
        };
        let preview: InstallPreview;
        try {
          preview = await deps.service().previewInstall(req);
        } catch (e) {
          return problem("preview the repository", e);
        }
        if (!deps.auto(APP_INSTALL)) {
          const r = await deps.ask(installCard(preview), signal);
          if (!(r.outcome === "answered" && r.optionId === "allow")) {
            deps.audit({
              op: APP_INSTALL,
              summary: `deny ${APP_INSTALL}: ${preview.source.url}`,
              ok: false,
            });
            return refusal(r, "nothing was installed");
          }
        }
        let view: AppView;
        try {
          view = await deps
            .service()
            .installFromSource(req, preview.source.commit, {
              by: "agent",
              sessionId: deps.sessionId,
            });
        } catch (e) {
          return problem("install the app", e);
        }
        deps.grant(view.name);
        deps.audit({
          op: APP_INSTALL,
          summary: `${APP_INSTALL}: ${view.name} (${view.kind}) ← ${preview.source.url}`,
          ok: true,
        });
        // 安装已在后台触发了首次 apply：这里只是 join，拿到结论给模型
        const verdict = await deps
          .service()
          .applyWithin(view.name, REGISTER_WAIT_MS, { enable: true });
        const peek = await deps
          .service()
          .peek(view.name)
          .catch(() => null);
        return text(
          [
            `Installed ${view.kind} app "${view.name}" from ${preview.source.url} at commit ${preview.source.commit.slice(0, 7)} (${preview.source.ref ?? "default branch"}), served on forward port ${view.localPort} of the Server.`,
            `From now on edit the app under host="ys", path="/apps/${view.name}/" (this session is allowed to). Its history is the upstream history plus what is changed here.`,
            // dynamic 应用靠用户补上密码库没有的变量才能真正起来
            ...(preview.start === null
              ? []
              : [
                  `The app runs on this machine as the Server's user; variables the secret store does not have must be added by the user before the app can start.`,
                ]),
            verdictText(view.name, verdict, peek, {
              localPort: view.localPort,
              waitMs: REGISTER_WAIT_MS,
            }),
            "To pull newer upstream commits later, call app_update (it asks the user first).",
            "Record what the app is for and the decisions made so far in APP.md.",
          ].join("\n"),
        );
      },
    });

    pi.registerTool({
      name: APP_UPDATE,
      label: "更新应用",
      description:
        'Pull newer commits from the repository an app was installed from (fetch + merge, not overwrite), or finish and abort a merge that stopped on conflicts. Without action it pulls: it fetches the upstream branch, returns how many commits are new and what changes, and asks the user; after the user approves it merges and runs the app again (build, restart and check), so it answers with the same verdict as app_restart. If the merge conflicts, the app keeps running and the merge waits: edit the listed files under host="ys", path="/apps/<name>/", keep what both sides meant and remove every <<<<<<<, ======= and >>>>>>> marker, and only in a later step call app_update with action="finish" (never in the same batch of parallel tool calls as the writes). action="abort" drops the merge and puts everything back. finish and abort do not ask the user, but this session must already be allowed to change the app. Apps created with app_create / app_register on this server, and apps pinned to a tag, have no upstream and cannot be updated.',
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description: "Name of the app",
          },
          action: {
            type: "string",
            enum: ["pull", "finish", "abort"],
            description:
              '"pull" (default) fetches and merges upstream; "finish" commits a merge whose conflicts you resolved; "abort" drops the waiting merge',
          },
        },
        required: ["name"],
      } as never,
      async execute(_id, params, signal) {
        const p = params as UpdateParams;
        const action = p.action ?? "pull";
        let app: AppView;
        try {
          app = await deps.service().get(p.name);
        } catch (e) {
          return problem("update the app", e);
        }
        // finish 与 abort 只是收尾已批准的合并：不弹卡，但要有这个应用的写授权
        const needsGrant = action !== "pull";
        if (needsGrant && !deps.granted(p.name)) {
          deps.audit({
            op: APP_UPDATE,
            summary: `deny ${APP_UPDATE}: ${p.name}`,
            ok: false,
          });
          return text(
            `This session has not been allowed to change app "${p.name}". Write one of its files under host="ys", path="/apps/${p.name}/" first (the user is asked once), or ask the user to update it in the Apps page.`,
          );
        }
        if (action === "abort") {
          try {
            await deps.service().abortUpdate(p.name);
          } catch (e) {
            return problem("abort the update", e);
          }
          deps.audit({
            op: APP_UPDATE,
            summary: `${APP_UPDATE}: ${p.name} (abort)`,
            ok: true,
          });
          return text(
            `Dropped the waiting update of app "${p.name}": its files and history are back to before the merge.`,
          );
        }
        if (action === "finish") {
          let done: UpdateResult;
          try {
            done = await deps.service().finishUpdate(p.name, {
              by: "agent",
              sessionId: deps.sessionId,
            });
          } catch (e) {
            return problem("finish the update", e);
          }
          if (done.status === "conflict") {
            deps.audit({
              op: APP_UPDATE,
              summary: `${APP_UPDATE}: ${p.name} (conflict)`,
              ok: false,
            });
            return text(conflictText(p.name, done.files));
          }
          deps.audit({
            op: APP_UPDATE,
            summary: `${APP_UPDATE}: ${p.name} (finish)`,
            ok: true,
          });
          return text(
            await updatedText(
              deps,
              p.name,
              app.localPort,
              `${APP_UPDATE} finish`,
            ),
          );
        }
        let info: UpdateInfo;
        try {
          info = await deps.service().checkUpdate(p.name);
        } catch (e) {
          return problem("check for updates", e);
        }
        // 已经有更新停在冲突上：先收尾或放弃，别再拉一次
        if (info.merging) return text(conflictText(p.name, info.conflicts));
        if (!info.updatable)
          return text(
            info.reason === "pinned"
              ? `App "${p.name}" is pinned to a tag, so it has no updates. Install it again from a branch to follow upstream.`
              : `App "${p.name}" was created on this server and has no upstream repository to pull from.`,
          );
        if (info.to === null || info.upToDate)
          return text(`App "${p.name}" is up to date with its upstream.`);
        if (!deps.auto(APP_UPDATE)) {
          const r = await deps.ask(
            updateCard(p.name, info, app.source?.url ?? null),
            signal,
          );
          if (!(r.outcome === "answered" && r.optionId === "allow")) {
            deps.audit({
              op: APP_UPDATE,
              summary: `deny ${APP_UPDATE}: ${p.name}`,
              ok: false,
            });
            return refusal(r, "nothing was updated");
          }
        }
        let done: UpdateResult;
        try {
          done = await deps.service().update(p.name, info.to, {
            by: "agent",
            sessionId: deps.sessionId,
          });
        } catch (e) {
          return problem("update the app", e);
        }
        if (done.status === "up_to_date") {
          deps.audit({
            op: APP_UPDATE,
            summary: `${APP_UPDATE}: ${p.name} (up to date)`,
            ok: true,
          });
          return text(`App "${p.name}" is up to date with its upstream.`);
        }
        if (done.status === "conflict") {
          deps.audit({
            op: APP_UPDATE,
            summary: `${APP_UPDATE}: ${p.name} (conflict)`,
            ok: false,
          });
          return text(conflictText(p.name, done.files));
        }
        deps.audit({
          op: APP_UPDATE,
          summary: `${APP_UPDATE}: ${p.name} (updated)`,
          ok: true,
        });
        return text(
          await updatedText(deps, p.name, app.localPort, `${APP_UPDATE} pull`),
        );
      },
    });
  };
}

/** 合并在冲突上停下来时给模型的话：列文件、怎么做、怎么放弃。 */
function conflictText(name: string, files: string[]): string {
  return [
    `The update of app "${name}" stopped on conflicts in: ${files.join(", ")}.`,
    `The app keeps running as it was. Edit those files under host="ys", path="/apps/${name}/": keep what both sides meant and remove every <<<<<<<, ======= and >>>>>>> marker.`,
    'When they are gone, call app_update again in a later step with action="finish" (not in the same batch of parallel tool calls as the writes). To drop the update instead, call app_update with action="abort".',
  ].join("\n");
}

/** 合并完成之后与 app_restart 一样等结论；apply 已在后台触发，这里只是 join。 */
async function updatedText(
  deps: AppToolsDeps,
  name: string,
  localPort: number,
  what: string,
): Promise<string> {
  const verdict = await deps
    .service()
    .applyWithin(name, RESTART_WAIT_MS, { force: true });
  const peek = await deps
    .service()
    .peek(name)
    .catch(() => null);
  return [
    `The update of app "${name}" merged and was checked.`,
    verdictText(name, verdict, peek, {
      localPort,
      waitMs: RESTART_WAIT_MS,
    }),
    `The history now holds the merge (${what}); the user can still roll back to any earlier commit in the Apps page.`,
  ].join("\n");
}
