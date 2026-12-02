import { Fragment, useState } from "react";
import {
  Button,
  Dot,
  ImageViewer,
  type ImageViewerItem,
  ListRow,
} from "../../../ui";
import { CodeBlock } from "../../markdown/CodeBlock";
import { splitDelivered } from "./delivered";
import { Delta, FlowGroup } from "./FlowGroup";
import { MessageAttachments } from "./MessageAttachments";
import { groupMeta, groupTools, previewOf, type ToolGroup } from "./toolGroups";
import {
  callOf,
  isExpandable,
  langOf,
  resultOf,
  rowMeta,
  type ToolRow,
  viewOf,
} from "./toolRows";
import { useToolImageSrcs } from "./useToolImageSrcs";

// 工具结果里的图片行：展开时取字节并显示缩略图，点一下看大图。
function ToolImages({ sessionId, row }: { sessionId: string; row: ToolRow }) {
  const count = row.images?.length ?? 0;
  const srcs = useToolImageSrcs(sessionId, row.id, count);
  const [viewing, setViewing] = useState<number | null>(null);
  if (count === 0) return null;

  const viewerImages: ImageViewerItem[] = srcs.flatMap((s, i) =>
    s.status === "ready" && row.images?.[i]
      ? [{ id: String(i), name: `图片 ${i + 1}`, src: s.src }]
      : [],
  );

  return (
    <>
      <div className="ch-tool-imgs">
        {srcs.map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 序号稳定
          <span key={i} className="ch-tool-img">
            {s.status === "ready" ? (
              <Button
                variant="ghost"
                className="ch-tool-img-btn"
                aria-label={`查看图片 ${i + 1}`}
                onClick={() => {
                  const vi = viewerImages.findIndex((v) => v.id === String(i));
                  if (vi >= 0) setViewing(vi);
                }}
              >
                <img src={s.src} alt={`图片 ${i + 1}`} />
              </Button>
            ) : s.status === "loading" ? (
              <span className="ch-tool-img-spin" />
            ) : (
              <span className="ch-tool-img-fail t-aux" title={s.message}>
                ✕
              </span>
            )}
          </span>
        ))}
      </div>
      {viewing !== null && viewerImages[viewing] && (
        <ImageViewer
          images={viewerImages}
          index={viewing}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
        />
      )}
    </>
  );
}

function Call({ row }: { row: ToolRow }) {
  const call = callOf(row);
  if (!call) return null;
  return (
    <>
      {call.fields.length > 0 && (
        <dl className="ch-call">
          {call.fields.map((f) => (
            <Fragment key={f.key}>
              <dt className="ch-k t-mono">{f.key}</dt>
              <dd className="ch-v t-code">{f.text}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      {call.body && (
        <CodeBlock
          code={call.body.text}
          lang={langOf(row.name, viewOf(row.name, row.args).primary)}
        />
      )}
    </>
  );
}

// 下半部分：工具的输出，失败的标红。
function Output({ row }: { row: ToolRow }) {
  const result = resultOf(row);
  if (!result) return null;
  return (
    <pre className="ch-out t-code" data-kind={result.kind}>
      {result.text}
    </pre>
  );
}

// 组里的一行：状态点、工具名、参数摘要、行数 / 耗时。点一下展开成「调用 + 输出 + 图片」，失败的行也默认折叠（行上有红点）。
function ToolLine({ row, sessionId }: { row: ToolRow; sessionId: string }) {
  const [picked, setPicked] = useState(false);
  const expandable = isExpandable(row);

  const open = expandable && picked;
  const meta = rowMeta(row);
  return (
    <div className="ch-row">
      <ListRow
        size="compact"
        lead={
          <Dot
            size="sm"
            tone={row.status === "error" ? "danger" : "live"}
            motion={row.status === "running" ? "pulse" : undefined}
          />
        }
        label={
          <span className="ch-line">
            <span className="t-plain">{row.name}</span>
            <span className="ch-arg t-code">
              {viewOf(row.name, row.args).primary}
            </span>
          </span>
        }
        trail={
          meta.delta || meta.text ? (
            <span className="ch-trail">
              {meta.delta && <Delta {...meta.delta} />}
              {meta.text && <span className="t-mono">{meta.text}</span>}
            </span>
          ) : undefined
        }
        {...(expandable ? { expanded: open } : {})}
        onClick={expandable ? () => setPicked(!open) : undefined}
      />
      {open && (
        <div className="ch-detail">
          <Call row={row} />
          <Output row={row} />
          <ToolImages sessionId={sessionId} row={row} />
        </div>
      )}
      {row.children && row.children.length > 0 && (
        <div className="ch-kids">
          {row.children.map((c) => (
            <ToolLine key={c.id} row={c} sessionId={sessionId} />
          ))}
        </div>
      )}
    </div>
  );
}

function GroupCard({
  group,
  sessionId,
}: {
  group: ToolGroup;
  sessionId: string;
}) {
  const meta = groupMeta(group);
  const [first] = group.rows;
  if (group.rows.length === 1 && first) {
    // 只有一条调用：直接作为一行，省去 FlowGroup 那一层，一次点击即展开
    return <ToolLine key={first.id} row={first} sessionId={sessionId} />;
  }
  return (
    <FlowGroup
      label={group.label}
      hint={previewOf(group)}
      trail={
        <>
          {group.failed && <Dot size="sm" tone="danger" />}
          {group.running && <Dot size="sm" tone="live" motion="pulse" />}
          {meta && <span className="t-mono">{meta}</span>}
        </>
      }
    >
      {group.rows.map((r) => (
        <ToolLine key={r.id} row={r} sessionId={sessionId} />
      ))}
    </FlowGroup>
  );
}

// 一串连续的工具调用：相邻同类折成一组，每组一行摘要；send_file 交给用户的文件不折叠，直接显示成附件卡片（点开下载）。
export function ToolRuns({
  rows,
  sessionId,
}: {
  rows: readonly ToolRow[];
  sessionId: string;
}) {
  return (
    <>
      {splitDelivered(rows).map((p) =>
        p.kind === "files" ? (
          <MessageAttachments
            key={p.id}
            sessionId={sessionId}
            attachments={p.attachments}
          />
        ) : (
          <Fragment key={p.rows[0]?.id}>
            {groupTools(p.rows).map((g) => (
              <GroupCard key={g.id} group={g} sessionId={sessionId} />
            ))}
          </Fragment>
        ),
      )}
    </>
  );
}
