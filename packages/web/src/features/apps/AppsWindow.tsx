import { navigate } from "../../app/router";
import { Empty, Modal, Segmented } from "../../ui";
import { LeaveGuardProvider, useLeaveGuard } from "../settings/frame/leave";
import { appsRoutes } from "./routes";

const SECTIONS = appsRoutes.map((r) => ({ value: r.path, label: r.label }));

function Frame({ page }: { page: string | undefined }) {
  const guard = useLeaveGuard();
  const current =
    page === undefined
      ? appsRoutes[0]
      : appsRoutes.find((r) => r.path === page);
  return (
    <Modal
      open
      className="ap-win"
      title={
        <Segmented
          aria-label="应用分区"
          options={SECTIONS}
          value={current?.path ?? ""}
          onChange={(path) => guard(() => navigate(`/apps/${path}`))}
        />
      }
      onClose={() => guard(() => navigate("/"))}
    >
      <main className="st-main ap-win-main">
        {current ? (
          current.element
        ) : (
          <Empty
            title="没有这个应用页"
            description={`/apps/${page} 不在分区里，从上方选一个。`}
          />
        )}
      </main>
    </Modal>
  );
}

/**
 * 应用与定时任务：浮在工作区上的快速入口（不占满整屏）。地址 `/apps/<分区>` 照旧，刷新还在原处；
 * 关闭（右上角、Esc、点遮罩）回到 `/`，有未保存的修改时先问。内容是设置页的那套标准件。
 */
export function AppsWindow({ page }: { page: string | undefined }) {
  return (
    <LeaveGuardProvider>
      <Frame page={page} />
    </LeaveGuardProvider>
  );
}
