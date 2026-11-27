import { filterApps, statusOf } from "../../features/apps/library/model";
import { appAddress } from "../../features/apps/library/open";
import { useApps } from "../../features/apps/library/useApps";
import { Button, Dot, Empty, ListRow, Loading, toast } from "../../ui";
import { useNav } from "../nav/NavProvider";
import { TopBar } from "../ui/TopBar";

// 手机上的应用（apps.md §6）：看有哪些、在不在线，点一行在新窗口打开；登记、调整、历史与删除只在桌面。
export function AppsPage() {
  const nav = useNav();
  const { store, state } = useApps();

  const open = (app: Parameters<typeof appAddress>[0]) => {
    const at = appAddress(app);
    if ("blocked" in at) toast(at.blocked, { tone: "danger" });
    else window.open(at.url, "_blank", "noopener");
  };

  return (
    <div className="m-page">
      <TopBar title="应用" onBack={nav.back} />
      <div className="m-scroll">
        {state.phase === "loading" ? (
          <Loading>读取应用…</Loading>
        ) : state.phase === "error" ? (
          <Empty
            tone="danger"
            title="读取应用失败"
            description={state.message}
            action={<Button onClick={() => void store.load()}>重试</Button>}
          />
        ) : state.apps.length === 0 ? (
          <Empty
            title="还没有应用"
            description="在对话里让 agent 把做出来的页面登记成应用，批准后会出现在这里。"
          />
        ) : (
          <section className="m-sec">
            {filterApps(state.apps, "").map((a) => {
              const st = statusOf(a);
              return (
                <ListRow
                  key={a.name}
                  className="m-row"
                  label={a.name}
                  sub={a.description}
                  lead={
                    <Dot tone={st.tone} motion={st.motion} label={st.text} />
                  }
                  trail={st.text}
                  onClick={() => open(a)}
                />
              );
            })}
          </section>
        )}
      </div>
    </div>
  );
}
