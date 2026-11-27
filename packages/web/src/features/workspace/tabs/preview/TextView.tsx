// 文本类内容的统一外壳：渲染态（可渲染的格式才有）与源码态。
// Markdown：同一个编辑器的两种外观，「渲染 / 源码」，切换不重建编辑器（光标、滚动、撤销栈、未保存的改动都保留）；
// html / svg：渲染态是只读的渲染结果，源码态才是编辑器，两段是「预览 / 编辑」。没有渲染态的格式只有编辑器一种形态。
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { SaveBase } from "../../../../api/files";
import { Segmented } from "../../../../ui";
import type { ImageBase } from "../../../markdown/imageRef";
import { LiveOffHint } from "../../../markdown/LiveOffHint";
import { LIVE_MAX } from "../../../markdown/liveLimit";
import { BarPortal } from "./BarSlots";
import { CodeEditor } from "./CodeEditor";
import type { EditorPos } from "./mountEditor";
import type { PreviewMode } from "./viewState";

export interface TextViewProps {
  env: string;
  path: string;
  text: string;
  base: SaveBase;
  /** html / svg 的渲染结果；没有渲染态的格式不给 */
  rendered?: ReactNode;
  /** html / svg 渲染态那一段的字，默认「预览」 */
  previewLabel?: string;
  /** Markdown：渲染态是编辑器的排好版外观；`[[链接]]` 只有笔记里（wikilinks）才是链接 */
  markdown?: {
    wikilinks: boolean;
    onOpenWikilink?(target: string): void;
    imageBase?: ImageBase;
  };
  editable: boolean;
  /** 未保存改动变化：外层据此决定文件被外部改动时要不要自动重载（有改动就不能顶掉用户内容） */
  onDirtyChange?: (dirty: boolean) => void;
  /** 磁盘文件的变更计数；有未保存改动时编辑器据此核对磁盘相对基线是否真的变了 */
  diskRev?: number;
  /** 磁盘相对编辑基线变没变（外层据此显示「已被改动」提示） */
  onMoved?: (moved: boolean) => void;
  /** 保存成功（外层据此分辨「这次改动是我自己写的」，并把内容灌回预览） */
  onSaved?: (next: { text: string; base: SaveBase }) => void;
  /** 上次的显示方式与编辑器光标、滚动位置（窗格切走会卸载，靠外层存浏览器本地后还原） */
  restore?: { mode: PreviewMode | null; view: EditorPos } | null;
  /** 粘贴 / 拖入了文件：返回要插入的文本（md 里存图片用）；不给就不处理文件 */
  onFiles?: (files: File[], via: "paste" | "drop") => Promise<string | null>;
  /** 显示方式或光标、滚动位置变了 */
  onViewState?: (patch: { mode: PreviewMode } | { view: EditorPos }) => void;
}

export function TextView({
  env,
  path,
  text,
  base,
  rendered,
  previewLabel = "预览",
  markdown,
  editable,
  onDirtyChange,
  diskRev,
  onMoved,
  onSaved,
  restore,
  onViewState,
  onFiles,
}: TextViewProps) {
  // Markdown 默认渲染，其余默认源码；换文件时回到默认，别把上一个文件的显示方式带过来
  const initial: PreviewMode = markdown ? "rendered" : "source";
  const [mode, setMode] = useState<PreviewMode>(restore?.mode ?? initial);
  const lastPath = useRef(path);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在换文件时复位（挂载时不复位：那是刚恢复出来的）
  useEffect(() => {
    if (lastPath.current === path) return;
    lastPath.current = path;
    setMode(initial);
  }, [path]);
  const changeMode = (m: PreviewMode) => {
    setMode(m);
    onViewState?.({ mode: m });
  };

  // 没有渲染态（纯代码 / 文本 / JSON）、文件大到不可编辑、Markdown 太长时，只有源码一种形态
  const canRender =
    editable && (markdown ? text.length <= LIVE_MAX : rendered !== undefined);
  const editorOnly = markdown ? true : !canRender || mode === "source";
  const tooLong = markdown && text.length > LIVE_MAX;

  return (
    <div className="ws-pv-tv">
      {canRender && (
        <BarPortal slot="lead">
          <Segmented
            size="sm"
            aria-label="显示方式"
            options={[
              {
                value: "rendered",
                label: markdown ? "渲染" : previewLabel,
              },
              { value: "source", label: markdown ? "源码" : "编辑" },
            ]}
            value={mode}
            onChange={changeMode}
          />
        </BarPortal>
      )}
      {tooLong && (
        <BarPortal slot="lead">
          <LiveOffHint />
        </BarPortal>
      )}
      <div className="ws-pv-tv-body">
        {editorOnly ? (
          <CodeEditor
            env={env}
            path={path}
            text={text}
            base={base}
            readOnly={!editable}
            onDirtyChange={onDirtyChange}
            {...(diskRev !== undefined ? { diskRev } : {})}
            {...(onMoved ? { onMoved } : {})}
            onSaved={(next) => onSaved?.(next)}
            {...(restore ? { initialView: restore.view } : {})}
            {...(onFiles && editable ? { onFiles } : {})}
            {...(markdown && canRender
              ? { markdown: { ...markdown, rendered: mode === "rendered" } }
              : {})}
            {...(onViewState
              ? { onViewChange: (view: EditorPos) => onViewState({ view }) }
              : {})}
          />
        ) : (
          rendered
        )}
      </div>
    </div>
  );
}
