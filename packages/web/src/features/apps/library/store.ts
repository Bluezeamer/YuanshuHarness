import {
  type AppCommit,
  type AppDetail,
  type AppView,
  abortUpdate,
  checkUpdate,
  deleteApp,
  fetchApp,
  fetchAppHistory,
  fetchAppLog,
  fetchApps,
  type InstallPreview,
  installApp,
  previewInstall,
  restartApp,
  restoreApp,
  type SourceRequest,
  startApp,
  stopApp,
  type TaskFate,
  type UpdateInfo,
  type UpdateResult,
  updateApp,
} from "../../../api/apps";
import { loadToken } from "../../../api/http";
import type { Outcome } from "../tasks/store";
import { describeAppError } from "./errors";

export type PageState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; apps: AppView[] };

export interface StoreDeps {
  token?: () => string | null;
}

/** 检查更新会联网：详情来回切换时 5 分钟内沿用上次的结论，「检查更新」按钮强制重查。 */
const UPDATE_FRESH_MS = 5 * 60_000;

/**
 * 应用页的外部 store（配合 useSyncExternalStore）：列表由它持有；详情、历史按需读，不进状态。
 * 删除与回退是立即执行的动作，结果的提示（右下角）由调用方弹。
 */
export function createAppsStore(deps: StoreDeps = {}) {
  const token = deps.token ?? loadToken;
  let state: PageState = { phase: "loading" };
  const subs = new Set<() => void>();
  const updates = new Map<string, { at: number; info: UpdateInfo }>();

  const set = (next: PageState) => {
    state = next;
    for (const f of subs) f();
  };

  const run = async <T>(job: () => Promise<T>): Promise<Outcome<T>> => {
    try {
      return { ok: true, data: await job() };
    } catch (e) {
      return { ok: false, ...describeAppError(e) };
    }
  };

  /** 静默刷新：失败留着旧列表，下一轮再试。 */
  const refresh = async (): Promise<void> => {
    if (state.phase !== "ready") return;
    try {
      set({ phase: "ready", apps: await fetchApps(token()) });
    } catch {
      // 下一轮再试
    }
  };

  return {
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    getSnapshot: (): PageState => state,

    /** 首次加载显示 loading；已有数据时静默刷新。 */
    async load(): Promise<void> {
      if (state.phase !== "ready") set({ phase: "loading" });
      try {
        set({ phase: "ready", apps: await fetchApps(token()) });
      } catch (e) {
        if (state.phase !== "ready")
          set({ phase: "error", message: describeAppError(e).message });
      }
    },

    refresh,

    detail: (name: string): Promise<Outcome<AppDetail>> =>
      run(() => fetchApp(token(), name)),

    history: (name: string): Promise<Outcome<AppCommit[]>> =>
      run(() => fetchAppHistory(token(), name)),

    /** 回退到某个提交；data.sha 为 null 表示已经是那一版。 */
    restore: (name: string, sha: string) =>
      run(() => restoreApp(token(), name, sha)),

    /** dynamic 应用的启停与重启（有 build 的 static 应用只有重启 = 重新构建）：落库的开关随之改变，成功后刷新列表（状态点跟着变）。 */
    async control(
      name: string,
      action: "start" | "stop" | "restart",
    ): Promise<Outcome<void>> {
      const call = { start: startApp, stop: stopApp, restart: restartApp }[
        action
      ];
      const r = await run(() => call(token(), name));
      await refresh();
      return r;
    },

    log: (
      name: string,
      source: "run" | "build" = "run",
    ): Promise<Outcome<string>> =>
      run(() => fetchAppLog(token(), name, source)),

    /** 浅克隆来源并检查，什么都不装（会联网，可能要几十秒）。 */
    previewInstall: (req: SourceRequest): Promise<Outcome<InstallPreview>> =>
      run(() => previewInstall(token(), req)),

    /** 安装：commit 是预览给出的提交号；成功后刷新列表，返回装好的应用。 */
    async install(
      req: SourceRequest,
      commit: string,
    ): Promise<Outcome<AppView>> {
      const r = await run(() => installApp(token(), { ...req, commit }));
      if (r.ok) await refresh();
      return r;
    },

    /** 取回上游并算出能更新什么（会联网）；force 跳过 5 分钟内的缓存。 */
    async checkUpdate(
      name: string,
      force = false,
    ): Promise<Outcome<UpdateInfo>> {
      const hit = updates.get(name);
      if (!force && hit && Date.now() - hit.at < UPDATE_FRESH_MS)
        return { ok: true, data: hit.info };
      const r = await run(() => checkUpdate(token(), name));
      if (r.ok) updates.set(name, { at: Date.now(), info: r.data });
      return r;
    },

    /** 合并上游：to 是检查更新给出的提交号；成功后刷新列表（状态跟着变）。 */
    async update(name: string, to: string): Promise<Outcome<UpdateResult>> {
      updates.delete(name);
      const r = await run(() => updateApp(token(), name, to));
      await refresh();
      return r;
    },

    /** 放弃停在冲突上的更新。 */
    async abortUpdate(name: string): Promise<Outcome<void>> {
      updates.delete(name);
      const r = await run(() => abortUpdate(token(), name));
      await refresh();
      return r;
    },

    /** 删除应用；挂着任务时必须说清 tasks，否则服务端回 409。 */
    async remove(name: string, tasks?: TaskFate): Promise<Outcome<void>> {
      const r = await run(() => deleteApp(token(), name, tasks));
      if (r.ok) await refresh();
      return r;
    },
  };
}

export type AppsStore = ReturnType<typeof createAppsStore>;
