// IM 设置页的数据：渠道、平台清单、工作区，以及增删改与配对的动作。
// 动作立即执行并返回结果由调用方展示；渠道列表以服务端为准，每隔几秒静默刷新一次
// （连接状态会变，配对成功的聊天要自己冒出来）。
import { useCallback, useEffect, useState } from "react";
import { loadToken } from "../../../api/http";
import {
  createImChannel,
  createImPairing,
  deleteImChannel,
  deleteImChat,
  type ImChannelPatch,
  type ImChannelView,
  type ImPlatform,
  type ImPlatformInfo,
  listImChannels,
  listImPlatforms,
  patchImChannel,
  rebindImChat,
} from "../../../api/im";
import { listWorkspaces, type Workspace } from "../../../api/workspaces";
import { failureText } from "./model";

const REFRESH_MS = 4000;

export type ImState =
  | { phase: "loading" }
  | { phase: "error" }
  | {
      phase: "ready";
      platforms: ImPlatformInfo[];
      channels: ImChannelView[];
      workspaces: Workspace[];
    };

export type Done<T = undefined> =
  | { ok: true; data: T }
  | { ok: false; message: string };

const failed = (kind: string): Done<never> => ({
  ok: false,
  message: failureText(kind),
});

export function useIm() {
  const [state, setState] = useState<ImState>({ phase: "loading" });

  const load = useCallback(async () => {
    const token = loadToken();
    try {
      const [platforms, channels, workspaces] = await Promise.all([
        listImPlatforms(token),
        listImChannels(token),
        listWorkspaces(token),
      ]);
      if (!platforms.ok || !channels.ok) return setState({ phase: "error" });
      setState({
        phase: "ready",
        platforms: platforms.data,
        channels: channels.data,
        workspaces,
      });
    } catch {
      setState({ phase: "error" });
    }
  }, []);
  useEffect(() => void load(), [load]);

  // 静默刷新渠道：失败就留着旧数据，下一轮再试
  const refresh = useCallback(async () => {
    const r = await listImChannels(loadToken());
    if (!r.ok) return;
    setState((s) => (s.phase === "ready" ? { ...s, channels: r.data } : s));
  }, []);
  useEffect(() => {
    const t = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  /** 用服务端回来的渠道替换（或追加）列表里的那一条 */
  const put = (c: ImChannelView) =>
    setState((s) =>
      s.phase !== "ready"
        ? s
        : {
            ...s,
            channels: s.channels.some((x) => x.id === c.id)
              ? s.channels.map((x) => (x.id === c.id ? c : x))
              : [...s.channels, c],
          },
    );

  const create = async (
    platform: ImPlatform,
    name: string,
    credentials: Record<string, string>,
  ): Promise<Done<ImChannelView>> => {
    const r = await createImChannel(loadToken(), {
      platform,
      name,
      credentials,
    });
    if (!r.ok) return failed(r.kind);
    put(r.data);
    return { ok: true, data: r.data };
  };

  const patch = async (
    id: string,
    p: ImChannelPatch,
  ): Promise<Done<ImChannelView>> => {
    const r = await patchImChannel(loadToken(), id, p);
    if (!r.ok) return failed(r.kind);
    put(r.data);
    return { ok: true, data: r.data };
  };

  const remove = async (id: string): Promise<Done> => {
    const r = await deleteImChannel(loadToken(), id);
    if (!r.ok && r.kind !== "not_found") return failed(r.kind);
    await load();
    return { ok: true, data: undefined };
  };

  const pair = async (
    channelId: string,
    workspaceId: string,
  ): Promise<Done<{ code: string; expiresAt: string }>> => {
    const r = await createImPairing(loadToken(), channelId, workspaceId);
    return r.ok ? { ok: true, data: r.data } : failed(r.kind);
  };

  const rebind = async (chatId: string, workspaceId: string): Promise<Done> => {
    const r = await rebindImChat(loadToken(), chatId, workspaceId);
    if (!r.ok) return failed(r.kind);
    await refresh();
    return { ok: true, data: undefined };
  };

  const unpair = async (chatId: string): Promise<Done> => {
    const r = await deleteImChat(loadToken(), chatId);
    if (!r.ok && r.kind !== "not_found") return failed(r.kind);
    await refresh();
    return { ok: true, data: undefined };
  };

  return { state, load, create, patch, remove, pair, rebind, unpair };
}

export type ImActions = Omit<ReturnType<typeof useIm>, "state" | "load">;
