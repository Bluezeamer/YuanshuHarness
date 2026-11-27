// 内部应用接口（docs/model/apps.md §6）：列表、详情（自述与挂着的任务）、删除（先问挂着的任务怎么办）、历史与回退、
// 「用会话调整」的授权、dynamic 应用的启停与日志。登记只经 app_register（要用户批准），不在这里；agent 删除经 app_delete（同样要批准）。
// 从 git 仓库安装与从上游更新（§8）在这里：预览与确认都带提交号，服务端不留预览状态。
import type { FastifyInstance } from "fastify";
import { removeApp } from "../apps/remove.js";
import { parseSubject } from "../apps/repo.js";
import type { AppService } from "../apps/service.js";
import { HttpError } from "../lib/http-error.js";
import { isObject, posInt, str } from "../lib/validate.js";
import type { TaskService } from "../schedule/service.js";
import { bad, toHttp } from "./lib/reply.js";

const HISTORY_MAX = 200;
const LOG_MAX = 64 * 1024;
const COMMIT_RE = /^[0-9a-f]{40}$/;

/** 安装与更新的来源：用户在界面里做的。 */
const user = { by: "user" } as const;

/** body 里的来源与 ref；字段不对时给要回给界面的那句话。 */
function sourceOf(body: unknown): { source: string; ref?: string } | string {
  if (!isObject(body)) return "source is required";
  const source = str(body.source, 2048);
  if (source === null) return "source is required";
  if (body.ref === undefined) return { source };
  const ref = str(body.ref, 255);
  return ref === null ? "ref must be a branch or tag name" : { source, ref };
}

export function appsApi(
  app: FastifyInstance,
  opts: {
    apps: Pick<
      AppService,
      | "list"
      | "get"
      | "readme"
      | "remove"
      | "history"
      | "restoreTo"
      | "setRunning"
      | "restartProcess"
      | "logTail"
      | "previewInstall"
      | "installFromSource"
      | "checkUpdate"
      | "update"
      | "abortUpdate"
    >;
    tasks: Pick<TaskService, "forApp" | "releaseApp" | "view">;
    /** 让会话获得修改应用的授权；会话不在返回 false。 */
    grantApp(sessionId: string, name: string): boolean;
  },
): void {
  const { apps, tasks } = opts;

  app.get("/api/v1/apps", async () => ({ apps: await apps.list() }));

  app.get<{ Params: { name: string } }>(
    "/api/v1/apps/:name",
    async (req, reply) => {
      try {
        const view = await apps.get(req.params.name);
        return {
          ...view,
          readme: apps.readme(req.params.name),
          tasks: tasks.forApp(req.params.name).map((t) => tasks.view(t)),
        };
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  // 挂着任务时要用户定：delete 一并删，detach 取消挂靠并暂停（app-removed）
  app.delete<{ Params: { name: string }; Querystring: { tasks?: string } }>(
    "/api/v1/apps/:name",
    async (req, reply) => {
      try {
        await removeApp(apps, tasks, req.params.name, req.query.tasks);
        return reply.code(204).send();
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.get<{ Params: { name: string }; Querystring: { limit?: string } }>(
    "/api/v1/apps/:name/history",
    async (req, reply) => {
      const limit =
        req.query.limit === undefined
          ? 50
          : posInt(req.query.limit, HISTORY_MAX);
      if (limit === null) return bad(reply, "bad_limit");
      try {
        const commits = await apps.history(req.params.name, limit);
        return {
          commits: commits.map((c) => ({
            sha: c.sha,
            ts: c.ts,
            ...parseSubject(c.subject),
          })),
        };
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.post<{ Params: { name: string } }>(
    "/api/v1/apps/:name/restore",
    async (req, reply) => {
      const sha = isObject(req.body) ? str(req.body.sha, 40) : null;
      if (sha === null) return bad(reply, "bad_request", "sha is required");
      try {
        return { sha: await apps.restoreTo(req.params.name, sha) };
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  // 「用会话调整」：界面新建的会话在发出第一条消息前先领到修改这个应用的授权
  app.post<{ Params: { name: string } }>(
    "/api/v1/apps/:name/grant",
    async (req, reply) => {
      const sessionId = isObject(req.body)
        ? str(req.body.sessionId, 200)
        : null;
      if (sessionId === null)
        return bad(reply, "bad_request", "sessionId is required");
      try {
        await apps.get(req.params.name);
        if (!opts.grantApp(sessionId, req.params.name))
          throw new HttpError("not_found", "Session not found.", 404);
        return reply.code(204).send();
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  for (const action of ["start", "stop", "restart"] as const)
    app.post<{ Params: { name: string } }>(
      `/api/v1/apps/:name/${action}`,
      async (req, reply) => {
        try {
          if (action === "restart") await apps.restartProcess(req.params.name);
          else await apps.setRunning(req.params.name, action === "start");
          return reply.code(204).send();
        } catch (err) {
          return toHttp(reply, err);
        }
      },
    );

  app.get<{ Params: { name: string }; Querystring: { source?: string } }>(
    "/api/v1/apps/:name/log",
    async (req, reply) => {
      const source = req.query.source ?? "run";
      if (source !== "run" && source !== "build")
        return bad(reply, "bad_source", 'source must be "run" or "build"');
      try {
        return { text: apps.logTail(req.params.name, LOG_MAX, source) };
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  // ---- 从 git 仓库安装与从上游更新（§8）：两个确认都带提交号，服务端不留预览状态 ----

  app.post("/api/v1/apps/install/preview", async (req, reply) => {
    const requested = sourceOf(req.body);
    if (typeof requested === "string")
      return bad(reply, "bad_request", requested);
    try {
      return await apps.previewInstall(requested);
    } catch (err) {
      return toHttp(reply, err);
    }
  });

  app.post("/api/v1/apps/install", async (req, reply) => {
    const requested = sourceOf(req.body);
    if (typeof requested === "string")
      return bad(reply, "bad_request", requested);
    const commit = isObject(req.body) ? str(req.body.commit, 40) : null;
    if (commit === null || !COMMIT_RE.test(commit))
      return bad(reply, "bad_request", "commit is required");
    try {
      return reply
        .code(201)
        .send(await apps.installFromSource(requested, commit, user));
    } catch (err) {
      return toHttp(reply, err);
    }
  });

  app.post<{ Params: { name: string } }>(
    "/api/v1/apps/:name/update/check",
    async (req, reply) => {
      try {
        return await apps.checkUpdate(req.params.name);
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.post<{ Params: { name: string } }>(
    "/api/v1/apps/:name/update",
    async (req, reply) => {
      const to = isObject(req.body) ? str(req.body.to, 40) : null;
      if (to === null || !COMMIT_RE.test(to))
        return bad(reply, "bad_request", "to is required");
      try {
        return await apps.update(req.params.name, to, user);
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.post<{ Params: { name: string } }>(
    "/api/v1/apps/:name/update/abort",
    async (req, reply) => {
      try {
        await apps.abortUpdate(req.params.name);
        return reply.code(204).send();
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );
}
