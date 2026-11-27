import { useEffect, useState } from "react";
import type { AppView } from "../../../api/apps";
import { Button, Dot, Empty, Loading, PeekCard, toast } from "../../../ui";
import { FormColumn, Page, SplitPane } from "../../settings/frame/layout";
import { RailList, type RailSection } from "../../settings/frame/RailList";
import { useAppsActions } from "../actions";
import { AppDetail } from "./AppDetail";
import { InstallDialog } from "./InstallDialog";
import { filterApps, peekFacts, statusOf } from "./model";
import { openInNewWindow } from "./open";
import type { AppsStore } from "./store";
import { useApps } from "./useApps";

/** 应用页（apps.md §6）。`store` 仅测试注入；正常使用不传。创建只经 agent 的 app_register / app_create，这里没有「新建」，只有从仓库安装（§8）。 */
export function AppsPage({ store: injected }: { store?: AppsStore }) {
  const { store, state } = useApps(injected);
  const actions = useAppsActions();
  const [sel, setSel] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [installing, setInstalling] = useState(false);

  const ready = state.phase === "ready" ? state : null;
  const shown = ready ? filterApps(ready.apps, query) : [];
  const current = ready
    ? (ready.apps.find((a) => a.name === sel) ?? shown[0] ?? ready.apps[0])
    : undefined;
  // 选中的应用要固定下来，别让详情跟着「第一项」跳走
  useEffect(() => {
    if (current && current.name !== sel) setSel(current.name);
  }, [current, sel]);

  if (state.phase === "loading") return <Loading>正在读取应用…</Loading>;
  if (state.phase === "error")
    return (
      <Empty
        tone="danger"
        title="读取应用失败"
        description={state.message}
        action={<Button onClick={() => void store.load()}>重试</Button>}
      />
    );

  const now = Date.now();
  const sections: RailSection[] = [
    {
      key: "all",
      items: shown.map((a: AppView) => {
        const st = statusOf(a);
        return {
          id: a.name,
          label: a.name,
          sub: a.description,
          trail: <Dot tone={st.tone} motion={st.motion} label={st.text} />,
          peek: (
            <PeekCard
              title={a.name}
              text={a.description}
              facts={peekFacts(a, now)}
            />
          ),
          menu: [
            {
              id: "open",
              label: "在新窗口打开",
              onSelect: () => openInNewWindow(a),
            },
            {
              id: "workspace",
              label: "在工作区里打开",
              onSelect: () => actions.openApp(a.name),
            },
          ],
        };
      }),
    },
  ];

  return (
    <Page>
      <SplitPane
        rail={
          <RailList
            title="应用"
            total={state.apps.length}
            query={query}
            onQuery={setQuery}
            searchLabel="筛选名称或描述"
            sections={sections}
            sel={current?.name ?? null}
            onSel={setSel}
            noneText={state.apps.length === 0 ? "还没有应用" : "没有匹配的应用"}
            addLabel="从仓库安装"
            onAdd={() => setInstalling(true)}
          />
        }
      >
        {current ? (
          <AppDetail
            key={current.name}
            app={current}
            store={store}
            onDeleted={() => setSel(null)}
          />
        ) : (
          <FormColumn>
            <Empty
              title="还没有应用"
              description="对话里做出来的页面或小工具，值得长期留着、以后还要调整，就让 agent 把它登记成应用：它会先问你，你批准后应用才出现在这里；也可以从别人分享的 git 仓库安装。"
              action={
                <Button variant="outline" onClick={() => setInstalling(true)}>
                  从仓库安装
                </Button>
              }
            />
          </FormColumn>
        )}
      </SplitPane>
      <InstallDialog
        open={installing}
        store={store}
        onClose={() => setInstalling(false)}
        onInstalled={(name) => {
          setSel(name);
          toast(`已安装应用「${name}」，正在构建`, { tone: "ok" });
        }}
      />
    </Page>
  );
}
