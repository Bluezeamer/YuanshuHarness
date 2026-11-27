// markdown 里的图片（对话流、文件预览与笔记）：按 file:<主机>:<路径> / 相对路径解析到 directory 文件，
// 带鉴权取回 blob 显示（内容缓存在 imageCache，反复挂载不重取）；点击复用现有图片查看器放大。
import { useEffect, useState } from "react";
import { attachmentBlob } from "../../api/attachments";
import { canvasImageUrl } from "../../api/canvas";
import { readBlob, statFile } from "../../api/files";
import { loadToken } from "../../api/http";
import { Button, ImageViewer } from "../../ui";
import {
  dropImage,
  type FetchedImage,
  holdImage,
  type ImageEntry,
  imageKey,
  loadImage,
  peekImage,
} from "./imageCache";
import {
  ATTACHMENT_ENV,
  canvasRelOf,
  type ImageBase,
  RefError,
  resolveImageTarget,
} from "./imageRef";
import { useSessionId } from "./session";

type State =
  | { status: "loading" }
  | { status: "ready"; entry: ImageEntry; name: string }
  | { status: "error"; reason: string };

const nameOf = (path: string) => path.split("/").pop() || "图片";

const readyOf = (
  e: ImageEntry,
  alt: string | undefined,
): Extract<State, { status: "ready" }> => ({
  status: "ready",
  entry: e,
  name: alt || e.name,
});

const READ_FAILURES = {
  not_found: "文件不存在",
  forbidden: "没有权限读取",
  unauthorized: "登录已失效",
  too_large: "文件太大",
  conflict: "文件正被占用",
  network: "网络错误",
  server: "读取失败",
} as const;

/**
 * 取回图片内容；解析不了或读不到就抛 RefError（message 显示在占位里）。
 * prior 是缓存里那份的版本标记：没变就返回 null，不再取内容（文件看大小与修改时间，画布图片看 ETag）。
 */
async function fetchImage(
  src: string,
  sessionId: string | undefined,
  base: ImageBase | undefined,
  prior: string | undefined,
): Promise<FetchedImage | null> {
  if (base?.kind === "canvas") {
    const rel = canvasRelOf(src, base.note);
    if (rel !== null) {
      const res = await fetch(
        canvasImageUrl(base.env, base.project, rel, undefined, ""),
      );
      if (!res.ok) throw new Error(String(res.status));
      const sig = res.headers.get("ETag") ?? "";
      if (sig !== "" && sig === prior) {
        void res.body?.cancel();
        return null;
      }
      return { blob: await res.blob(), name: nameOf(rel), sig };
    }
  }
  const target = await resolveImageTarget(
    src,
    sessionId,
    base?.kind === "file" ? base : undefined,
  );
  if (target.env === ATTACHMENT_ENV) {
    // 附件区的文件不会原地改：缓存里有就不再取
    if (prior !== undefined) return null;
    if (!sessionId) throw new RefError("没有会话，读不到附件区");
    const a = await attachmentBlob(loadToken(), sessionId, `.${target.path}`);
    if (!a.ok) throw new RefError(a.message);
    return { blob: a.data, name: nameOf(target.path), sig: "attachment" };
  }
  const stat = await statFile(loadToken(), target.env, target.path);
  const sig = stat.ok ? `${stat.data.size}:${stat.data.mtimeMs}` : "";
  if (sig !== "" && sig === prior) return null;
  const r = await readBlob(loadToken(), target.env, target.path);
  if (!r.ok) throw new RefError(READ_FAILURES[r.kind]);
  return { blob: r.data, name: nameOf(target.path), sig };
}

export function ImageBlock({
  src,
  alt,
  base,
}: {
  src?: string;
  alt?: string;
  /** 相对地址相对于谁；不给就按会话 directory（对话里） */
  base?: ImageBase;
}) {
  const sessionId = useSessionId();
  const key = imageKey(src ?? "", sessionId, base);
  // 缓存里有就一开始就是图，不经过「加载中」
  const [state, setState] = useState<State>(() => {
    const cached = peekImage(key);
    return cached ? readyOf(cached, alt) : { status: "loading" };
  });
  const [open, setOpen] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: key 已经由 src、sessionId、base 算出，换了才重取
  useEffect(() => {
    let alive = true;
    let held: ImageEntry | null = null;
    const show = (e: ImageEntry) => {
      if (!alive) return;
      if (held !== e) {
        holdImage(e);
        if (held) dropImage(held);
        held = e;
      }
      const next = readyOf(e, alt);
      setState((cur) =>
        cur.status === "ready" &&
        cur.entry === next.entry &&
        cur.name === next.name
          ? cur
          : next,
      );
    };
    const cached = peekImage(key);
    if (cached) show(cached);
    else setState({ status: "loading" });
    loadImage(key, (prior) => fetchImage(src ?? "", sessionId, base, prior))
      .then(show)
      .catch((e) => {
        if (alive)
          setState({
            status: "error",
            reason: e instanceof RefError ? e.message : "图片读取失败",
          });
      });
    return () => {
      alive = false;
      if (held) dropImage(held);
    };
  }, [key, alt]);

  if (state.status === "loading")
    return (
      <span className="md-img-note t-aux" data-state="loading" aria-busy="true">
        图片加载中…
      </span>
    );
  if (state.status === "error")
    return (
      <span className="md-img-note t-aux" data-state="fail" title={src}>
        [图片：{alt || src || "无来源"}] {state.reason}
      </span>
    );

  return (
    <>
      <Button
        variant="ghost"
        className="md-img"
        title="点击放大"
        onClick={() => setOpen(true)}
      >
        <img
          src={state.entry.url}
          alt={state.name}
          loading="lazy"
          {...state.entry.size}
          onLoad={(e) => {
            const { naturalWidth: width, naturalHeight: height } =
              e.currentTarget;
            if (width > 0 && height > 0) state.entry.size = { width, height };
          }}
        />
      </Button>
      {open && (
        <ImageViewer
          images={[{ id: src ?? "", name: state.name, src: state.entry.url }]}
          index={0}
          onIndex={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
