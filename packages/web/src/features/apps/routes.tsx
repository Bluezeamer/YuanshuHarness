import type { ReactNode } from "react";
import { AppsPage } from "./library/AppsPage";
import { TasksPage } from "./tasks/TasksPage";

/** 应用浮窗的一个分区。 */
export interface AppsSection {
  /** URL 片段：地址是 `/apps/<path>`。 */
  path: string;
  label: string;
  element: ReactNode;
}

/** 浮窗的分区，顺序即窗头上的顺序。 */
export const appsRoutes: AppsSection[] = [
  { path: "apps", label: "应用", element: <AppsPage /> },
  { path: "tasks", label: "定时任务", element: <TasksPage /> },
];
