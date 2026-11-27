import type { TaskView } from "../../../api/tasks";
import { Dot, Empty, Table, Td, Th } from "../../../ui";
import { KIND_LABEL, statusOf } from "../tasks/model";

const WIDTHS = ["34%", "14%", "30%", "22%"];

// 挂在这个应用上的任务；点一行跳到任务页并选中它。
export function TasksPane({
  tasks,
  onOpen,
}: {
  tasks: readonly TaskView[];
  onOpen: (task: TaskView) => void;
}) {
  if (tasks.length === 0)
    return (
      <Empty
        compact
        title="还没有任务挂在这个应用上"
        description="让 agent 建任务时指定这个应用，或在任务的设置里选「所属应用」。挂上之后，任务每次运行都能改这个应用的文件。"
      />
    );
  return (
    <section className="st-block" aria-label="任务">
      <Table widths={WIDTHS} caption="挂在这个应用上的任务" className="ap-tbl">
        <thead>
          <tr>
            <Th>名称</Th>
            <Th>类型</Th>
            <Th>触发</Th>
            <Th>状态</Th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => {
            const st = statusOf(t);
            const open = () => onOpen(t);
            return (
              <tr
                key={t.id}
                className="ap-row"
                tabIndex={0}
                onClick={open}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    open();
                  }
                }}
              >
                <Td truncate title={t.name}>
                  {t.name}
                </Td>
                <Td>{KIND_LABEL[t.kind]}</Td>
                <Td truncate title={t.scheduleText}>
                  {t.scheduleText}
                </Td>
                <Td>
                  <span className="ap-res">
                    <Dot tone={st.tone} motion={st.motion} />
                    {st.text}
                  </span>
                </Td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </section>
  );
}
