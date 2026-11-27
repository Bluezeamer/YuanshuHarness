// static 应用的托管（docs/model/apps.md §5）：目标是目录，不是 TCP。`/data/*` 映射到应用的 data/（只读），
// 其余映射到 app.yaml 声明的页面目录（缺省 public/），缺省文档 index.html，不做单页应用回落。与转发共用同一道门（会话 Cookie）。
// data/ 与页面目录都是 no-cache + ETag：应用正在被反复调整，数据每天变。

import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { contentType } from "mime-types";
import { unauthorized } from "../forward/handler.js";
import type { ListenerHandlers } from "../forward/listener.js";
import { isInside } from "../permission/paths.js";

export interface StaticAppDeps {
  /** 应用目录（`<ysHome>/apps/<名>`）。 */
  dir: string;
  /** 应用目录下的页面子目录（app.yaml 的 static.output），每个请求现取。 */
  output(): string;
  /** 请求是否带了有效的会话令牌；Server 没配令牌时恒为 true（由接线处决定）。 */
  authorize(headers: http.IncomingHttpHeaders): boolean;
}

const posix = path.posix;

function plain(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/**
 * 内嵌只许访问 Server 用的同一个主机名（任意端口）：取请求里的 Host 去掉端口。
 * Host 里有奇怪字符就收紧成谁都不能嵌（不拼进响应头）。
 */
export function frameAncestors(host: string | undefined): string {
  const name = (host ?? "").replace(/:\d+$/, "");
  return /^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:.]+\]$/.test(name)
    ? `frame-ancestors http://${name}:* https://${name}:*`
    : "frame-ancestors 'none'";
}

/** `bytes=a-b` 的单段范围；不合法或越界返回 null（整文件回 200）。 */
function rangeOf(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return null;
  const start = m[1] === "" ? size - Number(m[2]) : Number(m[1]);
  const end = m[1] === "" || m[2] === "" ? size - 1 : Number(m[2]);
  return start >= 0 && start <= end && end < size ? { start, end } : null;
}

export function createStaticHandlers(deps: StaticAppDeps): ListenerHandlers {
  async function serve(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!deps.authorize(req.headers)) return unauthorized(res);
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return plain(res, 405, "只支持 GET 与 HEAD");
    }
    const url = new URL(req.url ?? "/", "http://app.invalid");
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return plain(res, 400, "地址不合法");
    }
    if (pathname.includes("\0")) return plain(res, 400, "地址不合法");
    // `..` 归一化后再交给 realpath；归一化的结果总是以 / 开头
    const rel = posix.normalize(pathname);
    const isData = rel === "/data" || rel.startsWith("/data/");
    const base = path.join(deps.dir, isData ? "data" : deps.output());
    const sub = isData ? rel.slice("/data".length) : rel;

    const baseReal = await realpath(base).catch(() => null);
    let real = await realpath(path.join(base, sub)).catch(() => null);
    // 符号链接指到范围外的一律当不存在（登记时不收符号链接，之后别处造出来的在这里挡住）
    if (baseReal === null || real === null || !isInside(baseReal, real))
      return plain(res, 404, "文件不存在");

    let info = await stat(real).catch(() => null);
    if (info?.isDirectory()) {
      // 目录要带斜杠：页面里的相对链接才会指对地方
      if (!pathname.endsWith("/")) {
        res.writeHead(301, { Location: `${url.pathname}/${url.search}` });
        return res.end();
      }
      real = path.join(real, "index.html");
      info = await stat(real).catch(() => null);
    }
    if (!info?.isFile()) return plain(res, 404, "文件不存在");
    // index.html 也可能是链到范围外的
    const finalReal = await realpath(real).catch(() => null);
    if (finalReal === null || !isInside(baseReal, finalReal))
      return plain(res, 404, "文件不存在");

    const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const headers: http.OutgoingHttpHeaders = {
      "Content-Type":
        contentType(posix.extname(finalReal)) || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag,
      "Last-Modified": info.mtime.toUTCString(),
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": frameAncestors(req.headers.host),
    };
    const noneMatch = req.headers["if-none-match"];
    const since = req.headers["if-modified-since"];
    // 带了 If-None-Match 就只看它（RFC 9110 §13.1.3）
    const fresh =
      noneMatch !== undefined
        ? noneMatch === etag
        : since !== undefined &&
          Date.parse(since) >= Math.floor(info.mtimeMs / 1000) * 1000;
    if (fresh) {
      res.writeHead(304, headers);
      return res.end();
    }
    const range = rangeOf(req.headers.range, info.size);
    if (range) {
      res.writeHead(206, {
        ...headers,
        "Content-Length": String(range.end - range.start + 1),
        "Content-Range": `bytes ${range.start}-${range.end}/${info.size}`,
      });
    } else {
      res.writeHead(200, { ...headers, "Content-Length": String(info.size) });
    }
    if (req.method === "HEAD") return res.end();
    const stream = createReadStream(finalReal, range ?? undefined);
    stream.pipe(res);
    // 头已经发出去了，读流出错只能中断
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
  }

  return {
    request(req, res) {
      serve(req, res).catch(() => {
        if (!res.headersSent) plain(res, 500, "读取文件失败");
        else res.destroy();
      });
    },
    // static 应用没有后台程序，没有 WebSocket 可升级
    upgrade(_req: http.IncomingMessage, socket: Duplex) {
      socket.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
      socket.end();
    },
  };
}
