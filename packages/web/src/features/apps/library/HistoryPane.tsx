import { useCallback, useEffect, useState } from "react";
import type { AppCommit } from "../../../api/apps";
import {
  ConfirmButton,
  Empty,
  fmtDateTime,
  Loading,
  Table,
  Td,
  Th,
  toast,
} from "../../../ui";
import { sourceLabel, summaryOf } from "./model";
import type { AppsStore } from "./store";

const WIDTHS = ["22%", "22%", "36%", "20%"];

type Phase =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; commits: AppCommit[] };

// 历史：应用目录自己的 git 记录（data/ 不进历史），新的在前；可以回退到某一版，回退本身记成一次新提交。
export function HistoryPane({
  store,
  name,
  onRestored,
}: {
  store: AppsStore;
  name: string;
  /** 回退成功后：调用方重读详情（内容指纹变了，打开着的应用标签会刷新）。 */
  onRestored: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const load = useCallback(async () => {
    const r = await store.history(name);
    setPhase(
      r.ok
        ? { kind: "ready", commits: r.data }
        : { kind: "error", message: r.message },
    );
  }, [store, name]);
  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (c: AppCommit) => {
    const r = await store.restore(name, c.sha);
    if (!r.ok) return void toast(r.message, { tone: "danger" });
    toast(r.data.sha === null ? "已经是这一版" : "已回退，记成了一次新提交", {
      tone: "ok",
    });
    await load();
    onRestored();
  };

  if (phase.kind === "loading") return <Loading>正在读取历史…</Loading>;
  if (phase.kind === "error")
    return (
      <Empty
        tone="danger"
        compact
        title="读取历史失败"
        description={phase.message}
      />
    );
  if (phase.commits.length === 0)
    return (
      <Empty
        compact
        title="没有历史"
        description="这台机器上没有 git，或这个应用目录还没有提交。"
      />
    );

  return (
    <section className="st-block" aria-label="历史">
      <Table widths={WIDTHS} caption="应用的修改历史" className="ap-tbl">
        <thead>
          <tr>
            <Th>时间</Th>
            <Th>来源</Th>
            <Th>说明</Th>
            <Th align="end">操作</Th>
          </tr>
        </thead>
        <tbody>
          {phase.commits.map((c, i) => (
            <tr key={c.sha}>
              <Td mono>{fmtDateTime(new Date(c.ts).toISOString())}</Td>
              <Td truncate title={sourceLabel(c.source)}>
                {sourceLabel(c.source)}
              </Td>
              <Td truncate title={summaryOf(c)}>
                {summaryOf(c)}
              </Td>
              <Td align="end">
                {i === 0 ? (
                  <span className="t-aux">当前</span>
                ) : (
                  <ConfirmButton
                    size="sm"
                    variant="ghost"
                    armedLabel="确认回退"
                    onConfirm={() => void restore(c)}
                  >
                    回退到这一版
                  </ConfirmButton>
                )}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}
