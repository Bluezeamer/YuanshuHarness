import { Fragment, useEffect, useState } from "react";
import type { TaskRun, TaskView } from "../../../api/tasks";
import {
  Button,
  Chip,
  DetailRow,
  Dot,
  Empty,
  Loading,
  Table,
  Td,
  Th,
} from "../../../ui";
import { ChevronRightIcon } from "../../../ui/icons";
import { durationText, RUN_LABEL, RUN_TONE, TRIGGER_LABEL } from "./model";
import type { TasksStore } from "./store";

const WIDTHS = ["24%", "12%", "18%", "14%", "32%"];

type Phase =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; runs: TaskRun[] };

const clock = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

export interface RunsPaneProps {
  task: TaskView;
  store: TasksStore;
  /** 在工作区里打开某次运行的会话；这个任务的会话打不开（没有所属工作区）时为 null。 */
  onOpenSession: ((sessionId: string) => void) | null;
}

// 运行记录：时间、触发方式、状态、耗时、摘要；点开一条看被拒的动作、会话或脚本日志。
export function RunsPane({ task, store, onOpenSession }: RunsPaneProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [open, setOpen] = useState<string | null>(null);
  // 任务有新的运行、或在跑的状态变了，就重读一遍
  const key = `${task.lastRun?.id}:${task.lastRun?.status}:${task.running}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: key 变了就重读
  useEffect(() => {
    let alive = true;
    void store.runs(task).then((r) => {
      if (!alive) return;
      setPhase(
        r.ok
          ? { kind: "ready", runs: r.data }
          : { kind: "error", message: r.message },
      );
    });
    return () => {
      alive = false;
    };
  }, [store, task.id, key]);

  if (phase.kind === "loading") return <Loading>正在读取运行记录…</Loading>;
  if (phase.kind === "error")
    return (
      <Empty
        tone="danger"
        compact
        title="读取运行记录失败"
        description={phase.message}
      />
    );
  if (phase.runs.length === 0)
    return (
      <Empty
        compact
        title="还没有运行记录"
        description="到点运行，或点「立即运行」后会出现在这里。"
      />
    );

  return (
    <Table widths={WIDTHS} caption="运行记录" className="tk-tbl">
      <thead>
        <tr>
          <Th>时间</Th>
          <Th>触发</Th>
          <Th>状态</Th>
          <Th>耗时</Th>
          <Th>摘要</Th>
        </tr>
      </thead>
      <tbody>
        {phase.runs.map((r) => {
          const isOpen = open === r.id;
          const toggle = () => setOpen(isOpen ? null : r.id);
          return (
            <Fragment key={r.id}>
              <tr
                className="tk-row"
                data-run={r.id}
                aria-expanded={isOpen}
                tabIndex={0}
                onClick={toggle}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggle();
                  }
                }}
              >
                <Td mono>{clock(r.startedAt)}</Td>
                <Td>{TRIGGER_LABEL[r.trigger]}</Td>
                <Td>
                  <span className="tk-res">
                    <Dot tone={RUN_TONE[r.status]} />
                    {RUN_LABEL[r.status]}
                    {r.denials.length > 0 && (
                      <Chip tone="warn">{`${r.denials.length} 个被拒`}</Chip>
                    )}
                  </span>
                </Td>
                <Td>{durationText(r) || "—"}</Td>
                <Td truncate title={r.summary}>
                  <span className="tk-sum">
                    {r.summary.split("\n")[0] || "—"}
                    <ChevronRightIcon className="tk-chev" />
                  </span>
                </Td>
              </tr>
              {isOpen && (
                <DetailRow colSpan={WIDTHS.length}>
                  <RunDetail
                    task={task}
                    run={r}
                    store={store}
                    onOpenSession={onOpenSession}
                  />
                </DetailRow>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

const APPEAL_TEXT = { allowed: "申诉获准", denied: "申诉被拒" } as const;

function RunDetail({
  task,
  run,
  store,
  onOpenSession,
}: {
  task: TaskView;
  run: TaskRun;
  store: TasksStore;
  onOpenSession: ((sessionId: string) => void) | null;
}) {
  const [log, setLog] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const showLog = async () => {
    setLoading(true);
    const r = await store.log(task, run.id);
    setLoading(false);
    setLog(r.ok ? r.data || "（日志是空的）" : r.message);
  };

  return (
    <div className="tk-rd">
      <p className="tk-rd-facts t-mono">
        {[
          `应触发 ${clock(run.dueAt)}`,
          run.endedAt ? `结束 ${clock(run.endedAt)}` : null,
          run.exitCode === null ? null : `退出码 ${run.exitCode}`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {run.summary && <p className="tk-rd-sum t-plain">{run.summary}</p>}
      {run.denials.length > 0 && (
        <ul className="tk-denials" aria-label="被拒绝的动作">
          {run.denials.map((d, i) => (
            // 同一次运行里的拒绝没有稳定 id，顺序固定
            // biome-ignore lint/suspicious/noArrayIndexKey: 只读列表
            <li key={i} className="tk-denial">
              <div className="tk-denial-h">
                <Dot tone="warn" />
                <span className="t-mono">{d.tool}</span>
                {d.appeal !== "none" && <Chip>{APPEAL_TEXT[d.appeal]}</Chip>}
              </div>
              <div className="t-plain tk-denial-t">{d.summary}</div>
              <div className="t-aux">{d.reason}</div>
            </li>
          ))}
        </ul>
      )}
      <div className="tk-rd-act">
        {run.sessionId && onOpenSession && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onOpenSession(run.sessionId as string)}
          >
            {task.kind === "wake" ? "打开被唤醒的会话" : "打开这次运行的会话"}
          </Button>
        )}
        {run.logPath && (
          <Button
            size="sm"
            variant="outline"
            loading={loading}
            onClick={showLog}
          >
            查看日志
          </Button>
        )}
      </div>
      {log !== null && <pre className="tk-log t-mono">{log}</pre>}
    </div>
  );
}
