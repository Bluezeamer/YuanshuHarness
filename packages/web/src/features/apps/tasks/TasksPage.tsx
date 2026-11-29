import { useEffect, useState } from "react";
import type { TaskView } from "../../../api/tasks";
import {
  Button,
  ConfirmDialog,
  Dot,
  Empty,
  Loading,
  PeekCard,
  toast,
} from "../../../ui";
import { FormColumn, Page, SplitPane } from "../../settings/frame/layout";
import { useLeaveGuard } from "../../settings/frame/leave";
import { notify } from "../../settings/frame/notify";
import { RailList, type RailSection } from "../../settings/frame/RailList";
import { useAppsActions } from "../actions";
import { markTasksSeen } from "./attention";
import { takeFocusedTask } from "./focus";
import { KIND_LABEL, peekFacts, sectionsOf, statusOf } from "./model";
import { NewTaskDialog } from "./NewTaskDialog";
import type { TasksStore } from "./store";
import { TaskDetail } from "./TaskDetail";
import { useTasks } from "./useTasks";

/** 定时任务页（schedule.md §7）。`store` 仅测试注入；正常使用不传。 */
export function TasksPage({ store: injected }: { store?: TasksStore }) {
  const { store, state } = useTasks(injected);
  const actions = useAppsActions();
  const guard = useLeaveGuard();
  // 从应用详情跳来时，先选中那个任务
  const [sel, setSel] = useState<string | null>(takeFocusedTask);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<TaskView | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // 页面开着就是在看：这时到的失败不算「没看过」，左轨的小点不亮
  useEffect(() => {
    if (state.phase === "ready") markTasksSeen();
  }, [state]);

  const ready = state.phase === "ready" ? state : null;
  const shown = ready ? sectionsOf(ready.tasks, query) : [];
  const current = ready
    ? (ready.tasks.find((t) => t.id === sel) ??
      shown[0]?.items[0] ??
      ready.tasks[0])
    : undefined;
  // 选中的任务要固定下来：暂停、失败会让它换分组，不能让详情跟着「第一项」跳到别的任务
  useEffect(() => {
    if (current && current.id !== sel) setSel(current.id);
  }, [current, sel]);

  if (state.phase === "loading") return <Loading>正在读取定时任务…</Loading>;
  if (state.phase === "error")
    return (
      <Empty
        tone="danger"
        title="读取定时任务失败"
        description={state.message}
        action={<Button onClick={() => void store.load()}>重试</Button>}
      />
    );

  const { tasks, hosts, workspaces, apps, sessions } = state;
  const now = Date.now();

  const toggle = async (t: TaskView) => {
    const r = await store.setEnabled(t, !t.enabled);
    notify(r.ok ? null : r.message, t.enabled ? "已暂停" : "已继续");
  };
  const run = async (t: TaskView) => {
    const r = await store.runNow(t);
    notify(r.ok ? null : r.message, "已开始运行，结果见运行记录");
  };
  const adjust = async (t: TaskView) => {
    const err = await actions.adjustTask(t);
    if (err) toast(err, { tone: "danger" });
  };
  const closeConfirm = () => {
    setRemoving(null);
    setConfirmError(null);
  };
  const remove = async (t: TaskView) => {
    setBusy(true);
    const r = await store.remove(t);
    setBusy(false);
    if (r.ok) {
      toast("已删除任务", { tone: "ok" });
      closeConfirm();
    } else setConfirmError(r.message);
  };

  const sections: RailSection[] = shown.map((s) => ({
    key: s.key,
    name: s.name,
    items: s.items.map((t) => {
      const st = statusOf(t);
      return {
        id: t.id,
        label: t.name,
        sub: `${KIND_LABEL[t.kind]} · ${t.scheduleText}`,
        trail: <Dot tone={st.tone} motion={st.motion} label={st.text} />,
        peek: (
          <PeekCard
            title={t.name}
            text={t.description}
            facts={peekFacts(t, now)}
          />
        ),
        menu: [
          {
            id: "run",
            label: "立即运行",
            disabled: t.running,
            onSelect: () => void run(t),
          },
          ...(t.enabled || t.pausedReason !== "completed"
            ? [
                {
                  id: "toggle",
                  label: t.enabled ? "暂停" : "继续",
                  onSelect: () => void toggle(t),
                },
              ]
            : []),
          {
            id: "remove",
            label: "删除任务",
            tone: "danger" as const,
            separatorBefore: true,
            onSelect: () => setRemoving(t),
          },
        ],
      };
    }),
  }));

  return (
    <Page>
      <SplitPane
        rail={
          <RailList
            title="定时任务"
            total={tasks.length}
            query={query}
            onQuery={setQuery}
            searchLabel="筛选名称、描述或触发"
            sections={sections}
            sel={current?.id ?? null}
            onSel={(id) => guard(() => setSel(id))}
            addLabel="新建任务"
            onAdd={() => setAdding(true)}
            noneText={tasks.length === 0 ? "还没有任务" : "没有匹配的任务"}
          />
        }
      >
        {current ? (
          <TaskDetail
            key={current.id}
            task={current}
            store={store}
            hosts={hosts}
            workspaces={workspaces}
            sessions={sessions}
            apps={apps}
            onToggle={() => void toggle(current)}
            onRun={() => void run(current)}
            onAdjust={() => void adjust(current)}
            onRemove={() => setRemoving(current)}
          />
        ) : (
          <FormColumn>
            <Empty
              title="还没有定时任务"
              description="让元枢到点替你做事：跑一条脚本，或新开一个会话按提示词干活。也可以在对话里让 agent 帮你设。"
              action={
                <Button variant="primary" onClick={() => setAdding(true)}>
                  新建任务
                </Button>
              }
            />
          </FormColumn>
        )}
      </SplitPane>

      {adding && (
        <NewTaskDialog
          store={store}
          hosts={hosts}
          workspaces={workspaces}
          sessions={sessions}
          apps={apps}
          workspaceId={workspaces[0]?.id ?? ""}
          onClose={() => setAdding(false)}
          onCreated={(id) => {
            setAdding(false);
            setQuery("");
            setSel(id);
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        title={removing ? `删除任务「${removing.name}」` : ""}
        confirmLabel="删除"
        busy={busy}
        error={confirmError}
        onClose={closeConfirm}
        onConfirm={() => removing && void remove(removing)}
      >
        删除任务连同它的运行记录与脚本日志，不能撤销。
        {removing?.kind === "session" &&
          "每次运行新开的会话里，你还没写过消息的也一并删除；你接手过的会话保留。"}
      </ConfirmDialog>
    </Page>
  );
}
