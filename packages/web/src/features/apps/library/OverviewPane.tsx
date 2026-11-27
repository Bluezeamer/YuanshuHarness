import { lazy, Suspense } from "react";
import type { AppDetail } from "../../../api/apps";
import { Empty, InlineNotice, Loading } from "../../../ui";
import { bodyOf } from "./model";
import { SourcePane } from "./SourcePane";
import type { AppsStore } from "./store";

// 渲染器要按需加载：它的样式一旦进了首屏，会排在 tailwind 之前，@layer 顺序就乱了（见 main.tsx 开头）。
const MarkdownView = lazy(() =>
  import("../../workspace/tabs/preview/MarkdownView").then((m) => ({
    default: m.MarkdownView,
  })),
);

// 概览：渲染 APP.md 的正文（只读）；自述有问题时先写在上面，从仓库装来的应用在最上面多一行来源与更新。
export function OverviewPane({
  app,
  store,
  onChanged,
}: {
  app: AppDetail;
  store: AppsStore;
  /** 更新或放弃更新之后：详情重读。 */
  onChanged: () => void;
}) {
  const body = bodyOf(app.readme);
  return (
    <section className="st-block" aria-label="概览">
      <SourcePane app={app} store={store} onChanged={onChanged} />
      {app.problem && (
        <InlineNotice tone="danger" className="ap-note">
          {app.problem}
        </InlineNotice>
      )}
      {app.description && <p className="t-plain ap-desc">{app.description}</p>}
      {body ? (
        <Suspense fallback={<Loading>正在读取</Loading>}>
          <MarkdownView text={body} />
        </Suspense>
      ) : (
        <Empty
          compact
          title="APP.md 没有正文"
          description="让 agent 在 APP.md 里写清结构、数据格式和已做的决定，后来的会话才接得住。"
        />
      )}
    </section>
  );
}
