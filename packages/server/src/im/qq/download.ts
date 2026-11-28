// 入站附件的下载（设计见 docs/model/im.md §4 第 7 项、§11）：平台给的直链是不可信输入，
// 只认 QQ 的 CDN 域名、只要 https、不跟随跳转、边读边卡大小。不记日志。

import { Readable, Transform } from "node:stream";

/** 入站附件的大小上限。 */
export const QQ_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** 整个下载的超时。 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** 允许的主机名后缀：等于它或以 `.` + 它结尾。 */
const ALLOWED_HOSTS = [
  "qq.com",
  "qq.com.cn",
  "qpic.cn",
  "qlogo.cn",
  "myqcloud.com",
  // 语音转好的 wav（voice_wav_url）在这个域名上，别放开整个 ugcimg.cn
  "qqbot.ugcimg.cn",
];

const OVER_LIMIT = "附件超过 50MB";

const hostAllowed = (host: string): boolean =>
  ALLOWED_HOSTS.some((s) => host === s || host.endsWith(`.${s}`));

/**
 * 整理并校验地址：平台给的直链常不带协议头（`host/path`）或以 `//` 开头，都补 https；`http:` 升成 https
 * （明文不连，主机仍要过白名单）。错误里带主机名（不带路径与查询：那里有签名），方便对照白名单。
 */
function checkUrl(url: string): URL {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url)
    ? url
    : `https:${url.startsWith("//") ? "" : "//"}${url}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme.replace(/^http:/i, "https:"));
  } catch {
    throw new Error("附件地址无法解析");
  }
  if (parsed.protocol !== "https:" || !hostAllowed(parsed.hostname))
    throw new Error(`附件来源不在允许范围：${parsed.hostname}`);
  return parsed;
}

/**
 * 打开一个入站附件的流：来源不合格、HTTP 失败、超过上限都在开始读时抛（中文原因）。
 * 读到一半超限时销毁流并以同一个原因报错。
 */
export async function openQqAttachment(
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<Readable> {
  const target = checkUrl(url);
  const res = await fetchFn(target.href, {
    redirect: "error",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const length = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > QQ_DOWNLOAD_MAX_BYTES)
    throw new Error(OVER_LIMIT);
  if (!res.body) throw new Error("下载失败（没有内容）");

  const source = Readable.fromWeb(res.body);
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      // 边读边卡：不能先整份读进内存再判断。
      done(bytes > QQ_DOWNLOAD_MAX_BYTES ? new Error(OVER_LIMIT) : null, chunk);
    },
  });
  // 超限时销毁源流（连带中断请求）；源的错误从返回的流上抛给调用方。
  source.on("error", (err) => counter.destroy(err));
  counter.on("error", () => source.destroy());
  source.pipe(counter);
  return counter;
}
