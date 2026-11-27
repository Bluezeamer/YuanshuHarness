// 图片内容的内存缓存：同一张图反复挂载（渲染态里光标挪进挪出图片会在「行内图」与「源码 + 下方的图」之间互换小部件、
// 切标签页、对话重渲染）时直接用上次取回的内容，不再请求、也不闪「图片加载中」。
// 键由调用方给（`imageKey`）；对应的文件有没有变由 fetcher 用「版本标记」（sig）判断，FRESH_MS 之内不问。
// 内容与 object URL 一起存：URL 在条目被淘汰、或被新版取代且没人用了才回收。

/** 拿到的图：sig 是它的版本标记（文件的大小 + 修改时间、画布图片的 ETag） */
export interface FetchedImage {
  blob: Blob;
  name: string;
  sig: string;
}

/** 取图。prior 是缓存里那份的 sig；确认没变就返回 null（不再取内容） */
export type ImageFetcher = (
  prior: string | undefined,
) => Promise<FetchedImage | null>;

export interface ImageEntry {
  readonly url: string;
  readonly name: string;
  readonly sig: string;
  readonly bytes: number;
  checkedAt: number;
  /** 正在显示它的组件数；有人用着的条目不会被淘汰 */
  refs: number;
  /** 已被淘汰或被新版取代：没人用了就回收 URL */
  dead: boolean;
  /** 显示出来之后量到的原始尺寸：再挂载时先按它占位，图还没解码（懒加载、动图）布局也不变，滚动位置才对得上 */
  size?: { width: number; height: number };
}

const FRESH_MS = 10_000;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 200;

// Map 的插入顺序就是使用顺序（用到就挪到最后），从头开始淘汰最久没用的
const cache = new Map<string, ImageEntry>();
const inflight = new Map<string, Promise<ImageEntry>>();

export const imageKey = (
  src: string,
  sessionId: string | undefined,
  base: unknown,
): string => JSON.stringify([sessionId ?? null, base ?? null, src]);

function touch(key: string, e: ImageEntry): ImageEntry {
  cache.delete(key);
  cache.set(key, e);
  return e;
}

function retire(e: ImageEntry): void {
  e.dead = true;
  if (e.refs === 0) URL.revokeObjectURL(e.url);
}

/** 超出上限就淘汰最久没用的；刚取回的（keep）要马上显示，不动它 */
function evict(keep: string): void {
  let bytes = 0;
  for (const e of cache.values()) bytes += e.bytes;
  for (const [key, e] of cache) {
    if (cache.size <= MAX_ENTRIES && bytes <= MAX_BYTES) return;
    if (e.refs > 0 || key === keep) continue;
    cache.delete(key);
    bytes -= e.bytes;
    retire(e);
  }
}

/** 缓存里现成的（同步）；没有或已过期都给出来，由 loadImage 去确认有没有变 */
export const peekImage = (key: string): ImageEntry | undefined => {
  const e = cache.get(key);
  return e && touch(key, e);
};

export const holdImage = (e: ImageEntry): void => {
  e.refs++;
};

export function dropImage(e: ImageEntry): void {
  e.refs--;
  if (e.dead && e.refs === 0) URL.revokeObjectURL(e.url);
}

/** 取图：缓存新鲜就直接给；过了期就让 fetcher 判断有没有变；同一个键同时只有一次在取 */
export function loadImage(
  key: string,
  fetcher: ImageFetcher,
): Promise<ImageEntry> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.checkedAt < FRESH_MS)
    return Promise.resolve(touch(key, hit));
  const running = inflight.get(key);
  if (running) return running;
  // 判断期间占着旧条目：不会被淘汰，被取代了也先不回收
  if (hit) holdImage(hit);
  const p = fetcher(hit?.sig)
    .then((got) => {
      if (got === null && hit) {
        hit.checkedAt = Date.now();
        return touch(key, hit);
      }
      if (got === null) throw new Error("没有可比对的旧版本");
      const e: ImageEntry = {
        url: URL.createObjectURL(got.blob),
        name: got.name,
        sig: got.sig,
        bytes: got.blob.size,
        checkedAt: Date.now(),
        refs: 0,
        dead: false,
      };
      if (hit) retire(hit);
      touch(key, e);
      evict(key);
      return e;
    })
    .finally(() => {
      if (hit) dropImage(hit);
      inflight.delete(key);
    });
  inflight.set(key, p);
  return p;
}

/** 测试用：清空缓存，回收所有 URL */
export function resetImageCache(): void {
  for (const e of cache.values()) URL.revokeObjectURL(e.url);
  cache.clear();
  inflight.clear();
}
