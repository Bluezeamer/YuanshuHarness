import { useState } from "react";
import type { AppView, TaskFate } from "../../../api/apps";
import type { TaskView } from "../../../api/tasks";
import { navigate } from "../../../app/router";
import {
  Button,
  ConfirmDialog,
  Empty,
  Loading,
  Menu,
  Segmented,
  TabPanel,
  Tabs,
  toast,
} from "../../../ui";
import { BlocksIcon, ExternalIcon } from "../../../ui/icons";
import { DetailHead } from "../../settings/frame/DetailHead";
import { FormColumn } from "../../settings/frame/layout";
import { useAppsActions } from "../actions";
import { focusTask } from "../tasks/focus";
import { AccessPane } from "./AccessPane";
import { HistoryPane } from "./HistoryPane";
import { KIND_LABEL, originText, statusOf } from "./model";
import { OverviewPane } from "./OverviewPane";
import { openInNewWindow } from "./open";
import { RunPane } from "./RunPane";
import type { AppsStore } from "./store";
import { TasksPane } from "./TasksPane";
import { useAppDetail } from "./useAppDetail";

type View = "overview" | "run" | "tasks" | "history" | "access";

const FATE_OPTIONS = [
  { value: "detach", label: "取消挂靠并暂停" },
  { value: "delete", label: "一并删除" },
] as const;

export interface AppDetailProps {
  app: AppView;
  store: AppsStore;
  /** 删除成功之后：页面换选别的应用。 */
  onDeleted: () => void;
}

// 一个应用：头（状态与主操作）+ 页签。应用的设置都在 APP.md 里，由 agent 改，所以这里没有草稿与保存条。
export function AppDetail({ app, store, onDeleted }: AppDetailProps) {
  const actions = useAppsActions();
  const { state, reload } = useAppDetail(store, app.name);
  const [view, setView] = useState<View>("overview");
  const [removing, setRemoving] = useState(false);
  const [fate, setFate] = useState<TaskFate>("detach");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const status = statusOf(app);
  const origin = app.origin;
  const tasks = state.phase === "ready" ? state.app.tasks : [];

  const adjust = async () => {
    const err = await actions.adjustApp(app);
    if (err) toast(err, { tone: "danger" });
  };
  const openTask = (t: TaskView) => {
    focusTask(t.id);
    navigate("/apps/tasks");
  };
  const closeRemove = () => {
    setRemoving(false);
    setError(null);
  };
  const remove = async () => {
    setBusy(true);
    const r = await store.remove(app.name, tasks.length > 0 ? fate : undefined);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    toast("已删除应用", { tone: "ok" });
    closeRemove();
    onDeleted();
  };

  return (
    <FormColumn>
      <article aria-label={`${app.name} 详情`}>
        <DetailHead
          icon={<BlocksIcon size={18} />}
          title={app.name}
          sub={`${KIND_LABEL[app.kind]} · ${originText(app)}`}
          status={status}
          actions={
            <>
              <Button
                size="sm"
                variant="outline"
                icon={<ExternalIcon size={12} />}
                onClick={() => openInNewWindow(app)}
              >
                在新窗口打开
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => actions.openApp(app.name)}
              >
                在工作区里打开
              </Button>
              <Menu
                label="更多操作"
                items={[
                  ...(origin.by === "agent"
                    ? [
                        {
                          id: "origin",
                          label: "回到登记它的对话",
                          onSelect: () => actions.openSession(origin.sessionId),
                        },
                      ]
                    : []),
                  { id: "adjust", label: "用会话调整", onSelect: adjust },
                  {
                    id: "remove",
                    label: "删除应用",
                    tone: "danger",
                    separatorBefore: true,
                    onSelect: () => setRemoving(true),
                  },
                ]}
              />
            </>
          }
        />
        <Tabs
          idBase="ap"
          aria-label="应用视图"
          className="ap-tabs"
          value={view}
          onChange={(v) => setView(v as View)}
          tabs={[
            { id: "overview", label: "概览" },
            ...(app.kind === "dynamic" || app.status.build.state !== "none"
              ? [{ id: "run", label: "运行" }]
              : []),
            { id: "tasks", label: "任务", count: tasks.length },
            { id: "history", label: "历史" },
            { id: "access", label: "访问" },
          ]}
        />
        <TabPanel idBase="ap" id="overview" value={view}>
          {state.phase === "ready" ? (
            <OverviewPane app={state.app} store={store} onChanged={reload} />
          ) : (
            <Pending state={state} />
          )}
        </TabPanel>
        <TabPanel idBase="ap" id="run" value={view}>
          {/* 详情带「改动还没应用」，列表没有：详情读到了就用详情 */}
          <RunPane
            app={state.phase === "ready" ? { ...app, ...state.app } : app}
            store={store}
          />
        </TabPanel>
        <TabPanel idBase="ap" id="tasks" value={view}>
          {state.phase === "ready" ? (
            <TasksPane tasks={tasks} onOpen={openTask} />
          ) : (
            <Pending state={state} />
          )}
        </TabPanel>
        <TabPanel idBase="ap" id="history" value={view}>
          <HistoryPane store={store} name={app.name} onRestored={reload} />
        </TabPanel>
        <TabPanel idBase="ap" id="access" value={view}>
          <AccessPane app={app} />
        </TabPanel>
      </article>

      <ConfirmDialog
        open={removing}
        title={`删除应用「${app.name}」`}
        confirmLabel="删除"
        busy={busy}
        error={error}
        onClose={closeRemove}
        onConfirm={() => void remove()}
      >
        应用目录连同 data/
        里的数据和全部修改历史都会删掉，地址随之失效，不能撤销。
        {tasks.length > 0 && (
          <>
            <p>
              有 {tasks.length} 个任务挂在它上面（
              {tasks.map((t) => `「${t.name}」`).join("")}
              ），怎么处理它们？
            </p>
            <Segmented
              size="sm"
              aria-label="挂着的任务怎么处理"
              value={fate}
              onChange={setFate}
              options={FATE_OPTIONS}
            />
          </>
        )}
      </ConfirmDialog>
    </FormColumn>
  );
}

function Pending({
  state,
}: {
  state: { phase: "loading" } | { phase: "error"; message: string };
}) {
  return state.phase === "loading" ? (
    <Loading>正在读取应用…</Loading>
  ) : (
    <Empty
      tone="danger"
      compact
      title="读取应用失败"
      description={state.message}
    />
  );
}
