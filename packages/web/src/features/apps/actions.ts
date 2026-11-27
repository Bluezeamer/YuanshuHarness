import { createContext, useContext } from "react";
import type { AppView } from "../../api/apps";
import type { TaskView } from "../../api/tasks";

/** 应用页要壳帮忙做的事：都要碰工作区与对话，而且做完要回到工作区，所以由壳常驻的那一层实现。 */
export interface AppsActions {
  /** 在工作区里打开一个普通会话（任务由哪场对话创建、唤醒的是哪个会话）。 */
  openSession(sessionId: string): void;
  /** 打开任务某次运行出来的会话：它不在会话列表里，要先切到任务的工作区。 */
  openRunSession(workspaceId: string, sessionId: string): void;
  /** 新建一个会话并把「调整这个任务」的开场草稿放进输入框；返回失败原因，成功是 null。 */
  adjustTask(task: TaskView): Promise<string | null>;
  /** 在工作区里打开一个应用的标签，和对话并排。 */
  openApp(name: string): void;
  /** 新建一个已获得修改该应用授权的会话，把开场草稿放进输入框（缺省是「调整这个应用」；更新、处理冲突各给自己的）；返回失败原因，成功是 null。 */
  adjustApp(app: AppView, draft?: string): Promise<string | null>;
}

const idle: AppsActions = {
  openSession: () => {},
  openRunSession: () => {},
  adjustTask: async () => null,
  openApp: () => {},
  adjustApp: async () => null,
};

export const AppsActionsContext = createContext<AppsActions>(idle);
export const useAppsActions = (): AppsActions => useContext(AppsActionsContext);
