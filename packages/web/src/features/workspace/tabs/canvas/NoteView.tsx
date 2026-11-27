// 笔记视图：canvas 标签主区显示一篇笔记（.canvas 里的 .md）。读写走画布接口（带基线，写入记进画布仓库的历史），
// 不借文件预览；同一个编辑器两种外观：渲染（[[链接]] 按 Ctrl+点击打开）与源码，切换不重建编辑器。
// 控件（显示方式、未保存、保存）放进标签顶部工具条的槽位，没有保存的改动只在这里，离开前由标签确认。
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { readCard, saveCard } from "../../../../api/canvas";
import { loadToken } from "../../../../api/http";
import {
  Button,
  Dot,
  Empty,
  InlineNotice,
  Loading,
  Segmented,
  toast,
} from "../../../../ui";
import { ChatIcon } from "../../../../ui/icons";
import { useFsWatch } from "../../../chat";
import type { ImageBase } from "../../../markdown/imageRef";
import { LiveOffHint } from "../../../markdown/LiveOffHint";
import { LIVE_MAX } from "../../../markdown/liveLimit";
import { getFileDrag } from "../files/dndStore";
import { joinPath } from "../files/paths";
import { BarPortal } from "../preview/BarSlots";
import { ConflictDialog } from "../preview/ConflictDialog";
import {
  dropFileDraft,
  loadFileDraft,
  stashFileDraft,
} from "../preview/fileDraft";
import { type EditorHandle, mountEditor } from "../preview/mountEditor";
import { useAddToChat } from "../useAddToChat";
import { saveNoteImages } from "./noteImages";
import { canvasFileLabel, wholeLines } from "./quote";
import { dropTextOf, fileDirOf } from "./refText";

type Base = { mtimeMs: number | null; sha256: string | null };
type Loaded =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; text: string; base: Base };
type Mode = "rendered" | "source";

// 自己保存后这么久之内收到的变更认为是自己的写入，不弹「已被改动」
const OWN_SAVE_MS = 2000;

export interface NoteViewProps {
  env: string;
  /** 画布所在目录（绝对路径） */
  dir: string;
  /** 画布所在主机的展示名：引用来源标签里写它 */
  hostLabel: string;
  /** 笔记路径，相对 `.canvas/` */
  path: string;
  sessionId: string | null;
  /** 有没有没保存的改动：标签据此在离开前确认 */
  onDirtyChange(dirty: boolean): void;
  /** 点了正文里的 `[[目标]]`（目标相对 `.canvas/`） */
  onWikilink(target: string): void;
  /** 标签的 Ctrl+S 通过它存这篇笔记（在预览态也要能存） */
  saveRef: RefObject<(() => void) | null>;
  /** 上次的显示方式（窗格被重挂载后还原）；没有就是渲染 */
  initialMode?: Mode;
  /** 模式变了 */
  onMode?(mode: Mode): void;
}

export function NoteView({
  env,
  dir,
  hostLabel,
  path,
  sessionId,
  onDirtyChange,
  onWikilink,
  saveRef,
  initialMode,
  onMode,
}: NoteViewProps) {
  const [loaded, setLoaded] = useState<Loaded>({ phase: "loading" });
  const [mode, setMode] = useState<Mode>("rendered");
  const changeMode = (m: Mode) => {
    setMode(m);
    onMode?.(m);
  };
  // 笔记文件的绝对路径：草稿按它存（与文件预览里编辑同一个文件共用一份）、变更按它监听
  const file = joinPath(joinPath(dir, ".canvas"), path);
  // 正文里的相对图片地址相对这篇笔记所在文件夹，走画布接口（读 Server 本机副本，ssh 项目也不等镜像推完）
  const imageBase = useMemo<ImageBase>(
    () => ({ kind: "canvas", env, project: dir, note: path }),
    [env, dir, path],
  );
  // 编辑器里改过的正文；null = 和磁盘上读到的一样
  const [draft, setDraft] = useState<string | null>(null);
  // 换了磁盘版本（载入、重载、冲突里选了一边）：编辑器要按新的重建
  const [epoch, setEpoch] = useState(0);
  const [saving, setSaving] = useState(false);
  const [moved, setMoved] = useState(false);
  const [conflict, setConflict] = useState<{
    disk: { text: string; base: Base };
    mine: string;
  } | null>(null);
  const savedAt = useRef(0);
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorHandle | null>(null);
  const addToChat = useAddToChat(sessionId);
  const text = loaded.phase === "ready" ? loaded.text : "";
  const dirty = draft !== null && draft !== text;
  // 编辑器回调里要读最新的磁盘版本与基线
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  // 没保存的正文暂存在浏览器本地：切走、窗格被重挂载、刷新都不丢；基线是开始编辑时的那一版
  const stash = (next: string) => {
    const l = loadedRef.current;
    if (l.phase !== "ready") return;
    if (next === l.text) dropFileDraft(env, file);
    else stashFileDraft(env, file, next, l.base);
  };
  const clearDraft = () => {
    setDraft(null);
    dropFileDraft(env, file);
  };

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  // 离开这篇笔记（卸载）时不再算有未保存的改动
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const fetchDisk = useCallback(async () => {
    const r = await readCard(loadToken(), env, dir, path);
    return r.ok
      ? {
          text: r.data.text,
          base: { mtimeMs: r.data.mtimeMs, sha256: r.data.sha256 },
        }
      : null;
  }, [env, dir, path]);

  // 首次载入
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换了笔记组件会重建（key），只在挂载时载入
  useEffect(() => {
    let alive = true;
    void readCard(loadToken(), env, dir, path).then((r) => {
      if (!alive) return;
      if (!r.ok) {
        setLoaded({
          phase: "error",
          message:
            r.kind === "not_found" ? "这篇笔记不存在了" : "读不出这篇笔记",
        });
        return;
      }
      const base = { mtimeMs: r.data.mtimeMs, sha256: r.data.sha256 };
      // 上次没保存的草稿：恢复它，基线用当时开始编辑的那一版，磁盘变过则保存时走冲突合并
      const kept = loadFileDraft(env, file, r.data.text);
      setLoaded({
        phase: "ready",
        text: r.data.text,
        base: kept ? kept.base : base,
      });
      if (kept) {
        setDraft(kept.text);
        setMoved(
          kept.base.sha256 !== null &&
            base.sha256 !== null &&
            kept.base.sha256 !== base.sha256,
        );
        toast("已恢复上次没保存的改动", { tone: "ok" });
      }
      setMode(initialMode ?? "rendered");
      setEpoch((e) => e + 1);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 磁盘上的变化：没有未保存的改动就直接换成新的，有就只提示
  const rev = useFsWatch(sessionId ?? undefined, env, [file]);
  const handled = useRef(rev);
  useEffect(() => {
    if (rev === handled.current) return;
    handled.current = rev;
    if (Date.now() - savedAt.current < OWN_SAVE_MS) return;
    if (dirty) {
      // 有未保存的改动：不替换内容。变更事件按主机计数、不分文件，所以要核对磁盘相对开始编辑时的版本
      // （基线）是不是真的变了；编辑中的正文不参与比较
      void fetchDisk().then((disk) => {
        const l = loadedRef.current;
        if (disk && l.phase === "ready")
          setMoved(disk.base.sha256 !== l.base.sha256);
      });
      return;
    }
    void fetchDisk().then((disk) => {
      if (!disk) return;
      setLoaded((cur) =>
        cur.phase === "ready" && cur.base.sha256 === disk.base.sha256
          ? cur
          : { phase: "ready", ...disk },
      );
      setEpoch((e) => e + 1);
    });
  }, [rev, dirty, fetchDisk]);

  // 编辑器：载入后建一次，磁盘版本换了才重建；正文每次按键都在 draft 里，不进依赖；显示方式切换不重建
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // 太长的笔记只给源码；按载入时的长度定，免得敲字敲过阈值时显示方式突然变掉
  const live = loaded.phase === "ready" && loaded.text.length <= LIVE_MAX;
  const shownMode = live ? mode : "source";
  const modeRef = useRef(shownMode);
  modeRef.current = shownMode;
  const wikilinkRef = useRef(onWikilink);
  wikilinkRef.current = onWikilink;
  const saveNow = useRef<() => void>(() => {});
  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch 变了要按新的磁盘版本重建
  useEffect(() => {
    const el = host.current;
    if (!el || loaded.phase !== "ready") return;
    let alive = true;
    let handle: EditorHandle | null = null;
    void mountEditor({
      parent: el,
      doc: draftRef.current ?? loaded.text,
      path: "笔记.md",
      readOnly: false,
      onChange: (_d, next) => {
        setDraft(next);
        stash(next);
      },
      onSave: () => saveNow.current(),
      markdown: {
        rendered: modeRef.current === "rendered",
        wikilinks: true,
        onOpenWikilink: (target) => wikilinkRef.current(target),
        imageBase,
      },
      // 把树里的笔记 / 画布、文件管理器里的文件拖进来：自动写成 [[链接]] / 标准链接
      onDropText: (e) =>
        dropTextOf(e, {
          fileDir: fileDirOf(dir, path),
          env,
          projectDir: dir,
          getFileDrag,
        }),
      // 粘贴 / 从系统拖入图片：存进笔记旁边的 <笔记名>.assets/，插入相对笔记的链接
      onFiles: async (files, via) => {
        const r = await saveNoteImages(env, dir, path, files, via);
        if (r.ok) return r.text;
        toast(`图片没能存下来：${r.why}`, { tone: "danger" });
        return null;
      },
    }).then((h) => {
      if (!alive) return h.destroy();
      handle = h;
      editor.current = h;
      // 空笔记与源码模式直接聚焦；渲染态先看排好版的样子，点进去才露出标记
      if (
        modeRef.current === "source" ||
        (draftRef.current ?? loaded.text).trim() === ""
      )
        h.focus();
    });
    return () => {
      alive = false;
      editor.current = null;
      handle?.destroy();
    };
  }, [loaded.phase, epoch, dir, env, path, imageBase]);

  useEffect(() => {
    editor.current?.setRendered(shownMode === "rendered");
  }, [shownMode]);

  const write = async (body: string, base: Base): Promise<boolean> => {
    setSaving(true);
    savedAt.current = Date.now();
    const r = await saveCard(loadToken(), env, dir, path, body, base);
    setSaving(false);
    if (r.ok) {
      setLoaded({ phase: "ready", text: body, base: r.data });
      clearDraft();
      setMoved(false);
      return true;
    }
    if ("conflict" in r) {
      const disk = await fetchDisk();
      if (disk) setConflict({ disk, mine: body });
      else toast("读不出磁盘上的版本，稍后再保存", { tone: "danger" });
    } else toast("保存失败，请重试", { tone: "danger" });
    return false;
  };
  const save = () => {
    if (loaded.phase !== "ready" || !dirty || saving) return;
    void write(draft as string, loaded.base).then((ok) => {
      if (ok) toast("已保存", { tone: "ok" });
    });
  };

  saveNow.current = save;
  useEffect(() => {
    saveRef.current = () => saveNow.current();
    return () => {
      saveRef.current = null;
    };
  }, [saveRef]);

  // 选中了就引用选中的（按编辑器选区，两种显示方式都是原文），没选就引用整篇
  const quote = () => {
    const source = draft ?? text;
    const picked = editor.current?.selection();
    const body = picked ? picked.text : source;
    if (body.trim() === "") {
      toast("这篇笔记还是空的", { tone: "warn" });
      return;
    }
    const lines = picked
      ? { from: picked.from, to: picked.to }
      : wholeLines(source);
    addToChat(canvasFileLabel(hostLabel, dir, path, lines), body);
  };

  const discard = () => {
    clearDraft();
    setEpoch((e) => e + 1);
  };
  const loadDisk = () => {
    void fetchDisk().then((disk) => {
      if (!disk) return;
      setLoaded({ phase: "ready", ...disk });
      clearDraft();
      setMoved(false);
      setEpoch((e) => e + 1);
    });
  };

  if (loaded.phase === "loading") return <Loading>正在读取</Loading>;
  if (loaded.phase === "error")
    return <Empty tone="danger" title={loaded.message} />;

  return (
    <div className="cv-note">
      <BarPortal slot="tail">
        {live ? (
          <Segmented
            size="sm"
            aria-label="显示方式"
            options={[
              { value: "rendered", label: "渲染" },
              { value: "source", label: "源码" },
            ]}
            value={mode}
            onChange={changeMode}
          />
        ) : (
          <LiveOffHint />
        )}
        <Button
          size="sm"
          variant="ghost"
          className="cv-quote"
          icon={<ChatIcon />}
          aria-label="添加到对话"
          title="把选中的内容（没有选中就是整篇）连同来源加进对话的输入框"
          // 点按钮不要让选区丢掉
          onMouseDown={(e) => e.preventDefault()}
          onClick={quote}
        >
          <span className="cv-quotetxt">添加到对话</span>
        </Button>
        <span className="cv-gap" />
        {dirty && (
          <span className="cv-save t-aux" aria-live="polite" title="未保存">
            <Dot tone="warn" size="sm" />
            <span className="cv-save-text">未保存</span>
          </span>
        )}
        {dirty && (
          <Button size="sm" variant="ghost" onClick={discard}>
            还原
          </Button>
        )}
        <Button
          size="sm"
          variant={dirty ? "primary" : "ghost"}
          loading={saving}
          disabled={!dirty}
          title="Ctrl+S"
          onClick={save}
        >
          保存
        </Button>
      </BarPortal>
      {moved && (
        <InlineNotice tone="warn">
          这篇笔记在别处被改动了。
          <Button size="sm" variant="ghost" onClick={loadDisk}>
            放弃我的修改，加载磁盘版本
          </Button>
        </InlineNotice>
      )}
      <div className="cv-note-edit" ref={host} />
      {conflict && (
        <ConflictDialog
          path={path}
          diskText={conflict.disk.text}
          mineText={conflict.mine}
          onCancel={() => setConflict(null)}
          onKeepDisk={() => {
            setLoaded({ phase: "ready", ...conflict.disk });
            clearDraft();
            setConflict(null);
            setMoved(false);
            setEpoch((e) => e + 1);
          }}
          onOverwrite={() => {
            const { mine, disk } = conflict;
            setConflict(null);
            void write(mine, disk.base);
          }}
          onMerge={(merged) => {
            const disk = conflict.disk;
            setConflict(null);
            void write(merged, disk.base).then((ok) => {
              if (ok) setEpoch((e) => e + 1);
            });
          }}
        />
      )}
    </div>
  );
}
