// 窗口条：一排浅灰胶囊，切换 / 新增 / 关闭 / 改名；胶囊也是拖放落点（把窗格拖到窗口标签上）。
// 键盘：←/→ 在胶囊间循环并切换，F2 改名。改名：双击胶囊、右键菜单或 F2，Enter / 失焦确认，Esc 取消，清空 = 恢复默认名。
// 落点的判定由调用方给（droppable），放下时回调 onDropTo。

import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { CloseIcon, PlusIcon } from "../icons";
import { Menu, type MenuItem } from "../Menu";

export interface WindowBarProps {
  labels: readonly string[];
  active: number;
  onSwitch(i: number): void;
  onAdd(): void;
  /** 给了才出现 ×（调用方在只剩一个窗口时不给） */
  onClose?(i: number): void;
  /** 给了才能改名；name 已 trim，空串 = 恢复默认名；没改动不会回调 */
  onRename?(i: number, name: string): void;
  /** 改名输入框的长度上限 */
  nameMax?: number;
  /** 此刻拖着的东西能放到窗口标签上 */
  droppable?: boolean;
  onDropTo?(i: number): void;
  /** 右端的提示，平时不放，拖拽时才给 */
  hint?: ReactNode;
  "aria-label": string;
  addLabel: string;
}

export function WindowBar({
  labels,
  active,
  onSwitch,
  onAdd,
  onClose,
  onRename,
  nameMax = 24,
  droppable = false,
  onDropTo,
  hint,
  addLabel,
  "aria-label": ariaLabel,
}: WindowBarProps) {
  const list = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState<number | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ i: number; x: number; y: number } | null>(
    null,
  );

  const focusTab = (i: number) =>
    requestAnimationFrame(() =>
      list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus(),
    );

  const finishRename = (i: number, value: string, commit: boolean) => {
    setEditing(null);
    const name = value.trim();
    if (commit && name !== labels[i]) onRename?.(i, name);
    focusTab(i);
  };

  const onContextMenu = (e: MouseEvent, i: number) => {
    if (!onRename && !onClose) return;
    e.preventDefault();
    setMenu({ i, x: e.clientX, y: e.clientY });
  };

  const menuItems = (i: number): MenuItem[] => [
    ...(onRename
      ? [{ id: "rename", label: "重命名", onSelect: () => setEditing(i) }]
      : []),
    ...(onClose
      ? [
          {
            id: "close",
            label: "关闭窗口",
            tone: "danger" as const,
            separatorBefore: !!onRename,
            onSelect: () => onClose(i),
          },
        ]
      : []),
  ];

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "F2" && onRename) {
      e.preventDefault();
      setEditing(active);
      return;
    }
    const n = labels.length;
    const to =
      e.key === "ArrowRight"
        ? (active + 1) % n
        : e.key === "ArrowLeft"
          ? (active - 1 + n) % n
          : undefined;
    if (to === undefined) return;
    e.preventDefault();
    onSwitch(to);
    focusTab(to);
  };

  const onOver = (e: DragEvent<HTMLElement>, i: number) => {
    if (!droppable) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setOver(i);
  };

  const onDrop = (e: DragEvent<HTMLElement>, i: number) => {
    setOver(null);
    if (!droppable) return;
    e.preventDefault();
    onDropTo?.(i);
  };

  return (
    <div className="u-wbar">
      <div
        ref={list}
        className="u-wbar-list"
        role="tablist"
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
      >
        {labels.map((label, i) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: 包裹层只作拖放的落点，交互在内部 button 上
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: 窗口按位置识别
            key={i}
            className="u-wbar-tab"
            role="presentation"
            data-on={i === active || undefined}
            data-drop={(droppable && over === i) || undefined}
            data-closable={onClose ? true : undefined}
            data-editing={editing === i || undefined}
            onDragOver={(e) => onOver(e, i)}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => onDrop(e, i)}
            onContextMenu={(e) => onContextMenu(e, i)}
          >
            {editing === i ? (
              <RenameField
                value={label}
                max={nameMax}
                onDone={(value, commit) => finishRename(i, value, commit)}
              />
            ) : (
              <button
                type="button"
                role="tab"
                className="u-wbar-main t-entry"
                title={label}
                aria-selected={i === active}
                tabIndex={i === active ? 0 : -1}
                onClick={() => onSwitch(i)}
                onDoubleClick={onRename ? () => setEditing(i) : undefined}
              >
                <span className="u-wbar-label">{label}</span>
              </button>
            )}
            {onClose && editing !== i && (
              <button
                type="button"
                className="u-icon-btn u-reveal u-wbar-x"
                data-size="sm"
                tabIndex={-1}
                aria-label={`关闭${label}`}
                onClick={() => onClose(i)}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>
        ))}
      </div>
      <button
        type="button"
        className="u-icon-btn"
        aria-label={addLabel}
        title={addLabel}
        onClick={onAdd}
      >
        <PlusIcon />
      </button>
      {hint && <span className="u-wbar-hint t-aux">{hint}</span>}
      {menu && (
        <Menu
          label="窗口操作"
          open
          point={{ x: menu.x, y: menu.y }}
          onOpenChange={(o) => !o && setMenu(null)}
          trigger={() => null}
          items={menuItems(menu.i)}
        />
      )}
    </div>
  );
}

// 胶囊里的改名输入：进入即全选；Enter / 失焦确认，Esc 取消（失焦与 Enter 只落一次）。
function RenameField({
  value,
  max,
  onDone,
}: {
  value: string;
  max: number;
  onDone(value: string, commit: boolean): void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(value);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(text, commit);
  };
  return (
    <input
      ref={ref}
      className="u-wbar-input t-entry"
      value={text}
      maxLength={max}
      aria-label="窗口名称"
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}
