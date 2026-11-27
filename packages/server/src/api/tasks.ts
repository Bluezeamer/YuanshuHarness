// 定时任务接口（schedule.md）：列表、创建、修改（含暂停 / 继续）、删除、立即运行、运行记录。
// 调用者是用户本人；agent 创建任务走工具（带 origin），不经这里。
import type { FastifyInstance } from "fastify";
import { posInt } from "../lib/validate.js";
import { parseNewTask, parseTaskPatch } from "../schedule/input.js";
import type { TaskService } from "../schedule/service.js";
import { bad, toHttp } from "./lib/reply.js";

const RUNS_MAX = 500;

export function tasksApi(
  app: FastifyInstance,
  opts: { tasks: TaskService },
): void {
  const { tasks } = opts;

  app.get("/api/v1/tasks", async () => ({ tasks: tasks.views() }));

  app.post("/api/v1/tasks", async (req, reply) => {
    try {
      const task = tasks.create(parseNewTask(req.body), { by: "user" });
      return reply.code(201).send(tasks.view(task));
    } catch (err) {
      return toHttp(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>(
    "/api/v1/tasks/:id",
    async (req, reply) => {
      try {
        return tasks.view(tasks.get(req.params.id));
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/v1/tasks/:id",
    async (req, reply) => {
      try {
        const { kind } = tasks.get(req.params.id);
        return tasks.view(
          tasks.update(req.params.id, parseTaskPatch(req.body, kind)),
        );
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/tasks/:id",
    async (req, reply) => {
      try {
        await tasks.remove(req.params.id);
        return reply.code(204).send();
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  // 立即运行：记录建好就返回，运行在后台继续
  app.post<{ Params: { id: string } }>(
    "/api/v1/tasks/:id/run",
    async (req, reply) => {
      try {
        return reply.code(201).send(await tasks.runNow(req.params.id));
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  // 脚本运行的日志（只留尾部，随运行记录清理）
  app.get<{ Params: { id: string; runId: string } }>(
    "/api/v1/tasks/:id/runs/:runId/log",
    async (req, reply) => {
      try {
        return { text: tasks.runLog(req.params.id, req.params.runId) };
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/v1/tasks/:id/runs",
    async (req, reply) => {
      const raw = req.query.limit;
      const limit = raw === undefined ? undefined : posInt(raw, RUNS_MAX);
      if (limit === null)
        return bad(reply, "bad_request", `limit 须为 1–${RUNS_MAX} 的整数`);
      try {
        return { runs: tasks.runs(req.params.id, limit) };
      } catch (err) {
        return toHttp(reply, err);
      }
    },
  );
}
