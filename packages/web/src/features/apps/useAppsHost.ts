import { useEffect, useMemo, useState } from "react";
import { grantApp } from "../../api/apps";
import { loadToken } from "../../api/http";
import { createSessionWithConfig } from "../../api/sessionConfig";
import { navigate } from "../../app/router";
import { useChatHub } from "../chat";
import { useLayoutState, useLayoutStore } from "../workspace/layoutContext";
import { useCurrentWorkspace } from "../workspace/library/LibraryProvider";
import { useOpenSession } from "../workspace/openSession";
import type { AppsActions } from "./actions";
import { adjustDraft as adjustAppDraft } from "./library/model";
import { adjustDraft } from "./tasks/model";

/**
 * 壳里常驻的那一层调用：实现应用页要的几件事（AppsActions）。
 * 应用页自己是盖在工作区上的全屏层，跳回工作区时它会卸载，所以「切工作区、等布局载入、再打开」的等待放在这里。
 */
export function useAppsHost(): AppsActions {
  const hub = useChatHub();
  const layout = useLayoutStore();
  const current = useCurrentWorkspace();
  const openLibrarySession = useOpenSession();
  const layoutWorkspace = useLayoutState((s) => s.workspaceId);
  const status = useLayoutState((s) => s.status);
  const [pending, setPending] = useState<{
    workspaceId: string;
    sessionId: string;
  } | null>(null);

  // 会话在别的工作区就先切过去，等那份布局载入完再显示。运行出来的会话不在会话列表里，先登记免得标签被当作失效会话关掉
  useEffect(() => {
    if (!pending) return;
    if (current.id !== pending.workspaceId) {
      current.select(pending.workspaceId);
      return;
    }
    if (layoutWorkspace !== pending.workspaceId || status !== "ready") return;
    layout.adoptSession(pending.sessionId);
    layout.showSession(pending.sessionId);
    navigate("/");
    setPending(null);
  }, [pending, current, layoutWorkspace, status, layout]);

  return useMemo(
    () => ({
      openSession: (sessionId) => {
        openLibrarySession(sessionId);
        navigate("/");
      },
      openRunSession: (workspaceId, sessionId) =>
        setPending({ workspaceId, sessionId }),
      adjustTask: async (task) => {
        const workspaceId = task.workspaceId ?? current.id;
        if (!workspaceId) return "先建一个工作区，再用会话调整任务";
        try {
          const { id } = await createSessionWithConfig(loadToken(), {
            workspaceId,
          });
          hub.setDraft(id, adjustDraft(task));
          setPending({ workspaceId, sessionId: id });
          return null;
        } catch {
          return "新建会话没有成功，请重试";
        }
      },
      openApp: (name) => {
        layout.openApp(name);
        navigate("/");
      },
      // 应用不属于哪个工作区：在当前工作区里新建，会话领到授权后才放进开场草稿
      adjustApp: async (app, draft) => {
        const workspaceId = current.id;
        if (!workspaceId) return "先建一个工作区，再用会话调整应用";
        try {
          const token = loadToken();
          const { id } = await createSessionWithConfig(token, { workspaceId });
          await grantApp(token, app.name, id);
          hub.setDraft(id, draft ?? adjustAppDraft(app));
          setPending({ workspaceId, sessionId: id });
          return null;
        } catch {
          return "新建会话没有成功，请重试";
        }
      },
    }),
    [hub, current, openLibrarySession, layout],
  );
}
