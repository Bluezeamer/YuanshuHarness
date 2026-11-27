// 对话标签要的会话元信息（标题、状态、agent 现在工作的目录）与主机展示名：桌面壳与手机端共用这一份。
import { useCallback, useEffect, useMemo } from "react";
import type { ChatTabEnv, SessionMeta } from "../../features/chat/tab";
import { labelHosts } from "../../features/workspace/hostLabels";
import type { HostInfo } from "../../features/workspace/layoutContext";
import { useLibraryState } from "../../features/workspace/library/LibraryProvider";
import { hostIdOf, hostLabelOf } from "./hosts";
import { refreshHosts } from "./useShellHosts";

export function useChatMeta(hosts: readonly HostInfo[]): {
  /** 提供给 ChatTabContext */
  env: ChatTabEnv;
  hostLabel(environmentId: string): string;
} {
  const sessions = useLibraryState((s) => s.sessions);
  const workspaces = useLibraryState((s) => s.workspaces);
  const titleOf = useMemo(
    () => new Map(sessions.map((s) => [s.id, s] as const)),
    [sessions],
  );
  // 工作区引用了清单里没有的主机（别处刚登记的连接）：马上重取，不等下一轮轮询，免得这段时间里名字显示成 id
  useEffect(() => {
    const known = new Set(hosts.map((h) => h.id));
    if (
      workspaces.some((w) =>
        w.directories.some((d) => !known.has(hostIdOf(d.environmentId))),
      )
    )
      refreshHosts();
  }, [workspaces, hosts]);
  const hostLabel = useCallback(
    (environmentId: string) => hostLabelOf(hosts, environmentId),
    [hosts],
  );
  // 目录 → 它所在工作区的主目录所在的环境：对话页脚里的主机名按那个工作区的叫法（local / server / 连接名）
  const directoryById = useMemo(
    () =>
      new Map(
        workspaces.flatMap((w) =>
          w.directories.map(
            (d) => [d.id, { d, main: w.directories[0] }] as const,
          ),
        ),
      ),
    [workspaces],
  );
  const placeName = useCallback(
    (environmentId: string, main: { environmentId: string } | undefined) =>
      labelHosts(hosts, main && hostIdOf(main.environmentId)).find(
        (h) => h.id === hostIdOf(environmentId),
      )?.name ?? environmentId,
    [hosts],
  );
  const env = useMemo<ChatTabEnv>(
    () => ({
      meta: (id: string): SessionMeta | undefined => {
        const s = titleOf.get(id);
        if (!s) return undefined;
        // agent 现在工作的目录：会话的当前目录 → 在哪台主机、哪个路径
        const hit = s.directoryId
          ? directoryById.get(s.directoryId)
          : undefined;
        const d = hit?.d;
        return {
          title: s.title,
          agentName: "agent",
          status: s.status,
          ...(d
            ? {
                place: {
                  host: hostIdOf(d.environmentId),
                  hostName: placeName(d.environmentId, hit?.main),
                  path: d.path,
                },
              }
            : {}),
        };
      },
    }),
    [titleOf, directoryById, placeName],
  );
  return { env, hostLabel };
}
