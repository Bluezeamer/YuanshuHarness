import { useState } from "react";
import type { TaskKind } from "../../../api/tasks";
import { FormDialog, Segmented, toast } from "../../../ui";
import {
  blankEditable,
  type Editable,
  KIND_HINT,
  KIND_LABEL,
  newTaskOf,
  problemOf,
} from "./model";
import type { Brief, TasksStore } from "./store";
import { TaskFields } from "./TaskFields";

type NewKind = Extract<TaskKind, "script" | "session">;

const KINDS: NewKind[] = ["script", "session"];

export interface NewTaskDialogProps {
  store: TasksStore;
  hosts: readonly Brief[];
  workspaces: readonly Brief[];
  sessions: readonly Brief[];
  apps: readonly Brief[];
  /** 会话任务缺省放进哪个工作区。 */
  workspaceId: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}

// 新建任务：先选类型，再填与设置页同一套字段。唤醒类任务只由 agent 设（给自己设闹钟），这里不建。
export function NewTaskDialog({
  store,
  hosts,
  workspaces,
  sessions,
  apps,
  workspaceId,
  onClose,
  onCreated,
}: NewTaskDialogProps) {
  const [kind, setKind] = useState<NewKind>("script");
  const [d, setD] = useState<Editable>(() =>
    blankEditable(hosts[0]?.id ?? "local", workspaceId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const problem = problemOf(kind, d);
    if (problem) return setError(problem);
    setBusy(true);
    const r = await store.create(newTaskOf(kind, d));
    setBusy(false);
    if (!r.ok) return setError(r.message);
    toast("已创建任务", { tone: "ok" });
    onCreated(r.data.id);
  };

  return (
    <FormDialog
      open
      size="lg"
      title="新建定时任务"
      description={KIND_HINT[kind]}
      confirmLabel="创建"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => void submit()}
    >
      <Segmented
        aria-label="任务类型"
        value={kind}
        onChange={setKind}
        options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
      />
      <TaskFields
        kind={kind}
        d={d}
        patch={(c) => setD({ ...d, ...c })}
        hosts={hosts}
        workspaces={workspaces}
        sessions={sessions}
        apps={apps}
      />
    </FormDialog>
  );
}
