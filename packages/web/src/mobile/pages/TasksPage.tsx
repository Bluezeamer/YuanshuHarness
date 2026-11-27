import { useEffect, useState } from "react";
import type { TaskRun, TaskView } from "../../api/tasks";
import { markTasksSeen } from "../../features/apps/tasks/attention";
import {
  durationText,
  KIND_LABEL,
  RUN_LABEL,
  RUN_TONE,
  sectionsOf,
  statusOf,
  TRIGGER_LABEL,
  whenText,
} from "../../features/apps/tasks/model";
import type { TasksStore } from "../../features/apps/tasks/store";
import { useTasks } from "../../features/apps/tasks/useTasks";
import {
  Button,
  Chip,
  Dot,
  Empty,
  fmtDateTime,
  ListRow,
  Loading,
  relTime,
  toast,
} from "../../ui";
import { useNav } from "../nav/NavProvider";
import { TopBar } from "../ui/TopBar";

const RUNS_SHOWN = 5;

// 手机上的定时任务（apps.md §6）：看运行情况、暂停或继续、立即运行；新建与编辑只在桌面。
export function TasksPage() {
  const nav = useNav();
  const { store, state } = useTasks();
  const [open, setOpen] = useState<string | null>(null);

  // 页面开着就是在看：这时到的失败不算「没看过」
  useEffect(() => {
    if (state.phase === "ready") markTasksSeen();
  }, [state]);

  return (
    <div className="m-page">
      <TopBar title="定时任务" onBack={nav.back} />
      <div className="m-scroll">
        {state.phase === "loading" ? (
          <Loading>读取定时任务…</Loading>
        ) : state.phase === "error" ? (
          <Empty
            tone="danger"
            title="读取定时任务失败"
            description={state.message}
            action={<Button onClick={() => void store.load()}>重试</Button>}
          />
        ) : state.tasks.length === 0 ? (
          <Empty
            title="还没有定时任务"
            description="在电脑上新建，或在对话里让 agent 帮你设。"
          />
        ) : (
          sectionsOf(state.tasks, "").map((sec) => (
            <section key={sec.key} className="m-sec">
              <h2 className="m-sec-h t-group">{sec.name}</h2>
              {sec.items.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  store={store}
                  open={open === t.id}
                  onToggle={() => setOpen(open === t.id ? null : t.id)}
                />
              ))}
            </section>
          ))
        )}
      </div>
    </div>
  );
}

function TaskRow({
  task,
  store,
  open,
  onToggle,
}: {
  task: TaskView;
  store: TasksStore;
  open: boolean;
  onToggle: () => void;
}) {
  const st = statusOf(task);
  return (
    <div className="m-task">
      <ListRow
        className="m-row"
        label={task.name}
        sub={`${KIND_LABEL[task.kind]} · ${task.scheduleText}`}
        lead={<Dot tone={st.tone} motion={st.motion} label={st.text} />}
        trail={
          task.lastRun ? relTime(task.lastRun.startedAt, Date.now()) : undefined
        }
        expanded={open}
        onClick={onToggle}
      />
      {open && <TaskBody task={task} store={store} />}
    </div>
  );
}

const notify = (problem: string | null, done: string) =>
  toast(problem ?? done, { tone: problem ? "danger" : "ok" });

function TaskBody({ task, store }: { task: TaskView; store: TasksStore }) {
  const st = statusOf(task);
  const [runs, setRuns] = useState<TaskRun[] | null>(null);
  // 任务有新的运行、或在跑的状态变了，就重读一遍
  const key = `${task.lastRun?.id}:${task.lastRun?.status}:${task.running}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: key 变了就重读
  useEffect(() => {
    let alive = true;
    void store.runs(task).then((r) => {
      if (alive && r.ok) setRuns(r.data.slice(0, RUNS_SHOWN));
    });
    return () => {
      alive = false;
    };
  }, [store, task.id, key]);

  const toggle = async () => {
    const r = await store.setEnabled(task, !task.enabled);
    notify(r.ok ? null : r.message, task.enabled ? "已暂停" : "已继续");
  };
  const run = async () => {
    const r = await store.runNow(task);
    notify(r.ok ? null : r.message, "已开始运行");
  };

  return (
    <div className="m-task-body">
      <p className="t-aux">
        {st.text}
        {task.enabled && task.nextAt
          ? ` · 下次运行 ${whenText(task, task.nextAt)}`
          : ""}
      </p>
      <div className="m-actions">
        <Button disabled={task.running} onClick={() => void run()}>
          立即运行
        </Button>
        {(task.enabled || task.pausedReason !== "completed") && (
          <Button onClick={() => void toggle()}>
            {task.enabled ? "暂停" : "继续"}
          </Button>
        )}
      </div>
      {runs !== null && runs.length === 0 && (
        <p className="t-aux">还没有运行记录</p>
      )}
      {runs?.map((r) => (
        <div key={r.id} className="m-run">
          <div className="m-run-h">
            <Dot tone={RUN_TONE[r.status]} />
            <span className="t-entry">{RUN_LABEL[r.status]}</span>
            {r.denials.length > 0 && (
              <Chip tone="warn">{`${r.denials.length} 个被拒`}</Chip>
            )}
            <span className="m-run-when t-aux">
              {TRIGGER_LABEL[r.trigger]} · {fmtDateTime(r.startedAt).slice(5)}
              {durationText(r) ? ` · ${durationText(r)}` : ""}
            </span>
          </div>
          {r.summary && (
            <p className="m-run-sum t-aux">{r.summary.split("\n")[0]}</p>
          )}
        </div>
      ))}
    </div>
  );
}
