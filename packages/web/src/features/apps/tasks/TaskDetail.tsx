import { useState } from "react";
import type { TaskView } from "../../../api/tasks";
import { Button, Menu, TabPanel, Tabs } from "../../../ui";
import { ClockIcon, PauseIcon, PlayIcon } from "../../../ui/icons";
import { DetailHead } from "../../settings/frame/DetailHead";
import { FormColumn } from "../../settings/frame/layout";
import { useBindDirty } from "../../settings/frame/leave";
import { SaveBar } from "../../settings/frame/SaveBar";
import { useDraft } from "../../settings/frame/useDraft";
import { useAppsActions } from "../actions";
import { type Editable, editableOf, KIND_LABEL, statusOf } from "./model";
import { RunsPane } from "./RunsPane";
import type { Brief, TasksStore } from "./store";
import { TaskFields } from "./TaskFields";

type View = "settings" | "runs";

export interface TaskDetailProps {
  task: TaskView;
  store: TasksStore;
  hosts: readonly Brief[];
  workspaces: readonly Brief[];
  sessions: readonly Brief[];
  apps: readonly Brief[];
  /** 暂停 / 继续 / 立即运行 / 用会话调整 / 删除是立即执行的动作，由页面统一做并弹提示。 */
  onToggle: () => void;
  onRun: () => void;
  onAdjust: () => void;
  onRemove: () => void;
}

// 一个任务：头（状态与主操作）+ 两个页签。设置进草稿、点保存才落（X06），草稿在页签之间保留。
export function TaskDetail({
  task,
  store,
  hosts,
  workspaces,
  sessions,
  apps,
  onToggle,
  onRun,
  onAdjust,
  onRemove,
}: TaskDetailProps) {
  const actions = useAppsActions();
  const d = useDraft(editableOf(task), async (draft) => {
    const r = await store.save(task, draft);
    return r.ok ? null : r.message;
  });
  useBindDirty(d);
  const [view, setView] = useState<View>("settings");
  const patch = (c: Partial<Editable>) => d.setDraft({ ...d.draft, ...c });

  const status = statusOf(task);
  const resumable = !task.enabled && task.pausedReason !== "completed";
  const openRunSession =
    task.kind === "wake"
      ? actions.openSession
      : task.workspaceId !== null
        ? (sid: string) =>
            actions.openRunSession(task.workspaceId as string, sid)
        : null;

  return (
    <>
      <FormColumn>
        <article aria-label={`${task.name} 详情`}>
          <DetailHead
            icon={<ClockIcon size={18} />}
            title={task.name}
            sub={
              <>
                {KIND_LABEL[task.kind]} · {task.scheduleText}
                {task.origin.by === "agent" && (
                  <>
                    {" · "}由 agent 创建
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        task.origin.by === "agent" &&
                        actions.openSession(task.origin.sessionId)
                      }
                    >
                      回到那场对话
                    </Button>
                  </>
                )}
              </>
            }
            status={status}
            actions={
              <>
                <Button
                  size="sm"
                  variant="outline"
                  icon={<PlayIcon size={12} />}
                  disabled={task.running}
                  onClick={onRun}
                >
                  立即运行
                </Button>
                {(task.enabled || resumable) && (
                  <Button
                    size="sm"
                    variant="outline"
                    icon={
                      task.enabled ? (
                        <PauseIcon size={12} />
                      ) : (
                        <PlayIcon size={12} />
                      )
                    }
                    onClick={onToggle}
                  >
                    {task.enabled ? "暂停" : "继续"}
                  </Button>
                )}
                <Menu
                  label="更多操作"
                  items={[
                    {
                      id: "adjust",
                      label: "用会话调整",
                      onSelect: onAdjust,
                    },
                    {
                      id: "remove",
                      label: "删除任务",
                      tone: "danger",
                      separatorBefore: true,
                      onSelect: onRemove,
                    },
                  ]}
                />
              </>
            }
          />
          <Tabs
            idBase="tk"
            aria-label="任务视图"
            className="tk-tabs"
            value={view}
            onChange={(v) => setView(v as View)}
            tabs={[
              { id: "settings", label: "设置" },
              { id: "runs", label: "运行记录" },
            ]}
          />
          <TabPanel idBase="tk" id="settings" value={view}>
            <TaskFields
              kind={task.kind}
              d={d.draft}
              patch={patch}
              hosts={hosts}
              workspaces={workspaces}
              sessions={sessions}
              apps={apps}
              task={task}
              onOpenTarget={() =>
                task.kind === "wake" &&
                actions.openSession(task.spec.targetSessionId)
              }
            />
          </TabPanel>
          <TabPanel idBase="tk" id="runs" value={view}>
            <section className="st-block" aria-label="运行记录">
              <RunsPane
                task={task}
                store={store}
                onOpenSession={openRunSession}
              />
            </section>
          </TabPanel>
        </article>
      </FormColumn>
      <SaveBar
        dirty={d.dirty}
        saving={d.saving}
        onSave={() => void d.save()}
        onDiscard={d.discard}
      />
    </>
  );
}
