// 转发出口的监听件：转发与内部应用共用同一段端口、同一套来源限制与连接收尾。
// 一个监听 = 一个 http server 绑在 Server 所在机器的独立端口上；端口分配要稳定（落库 + restore），因为用户会把地址收藏起来。
import httpMod from "node:http";
import type net from "node:net";
import type { Duplex } from "node:stream";
import { createSourceMatcher } from "../auth.js";

export interface ListenerHandlers {
  request(req: httpMod.IncomingMessage, res: httpMod.ServerResponse): void;
  upgrade(req: httpMod.IncomingMessage, socket: Duplex, head: Buffer): void;
}

export interface Listener {
  port: number;
  /** 销毁已有连接并关监听。 */
  close(): Promise<void>;
}

export interface ListenerDeps {
  /** 转发监听的地址，与 Server 一致 */
  host: string;
  /** 来源网段限制（与 Server 一致）；空表示不限制 */
  allowCidrs: string[];
}

/** 在 port 上起监听；端口被占返回 null，由调用方决定跳过还是保留记录。 */
export type Listen = (
  port: number,
  handlers: ListenerHandlers,
) => Promise<Listener | null>;

export function createListen(deps: ListenerDeps): Listen {
  const inSource =
    deps.allowCidrs.length > 0 ? createSourceMatcher(deps.allowCidrs) : null;
  return async (port, handlers) => {
    const server = httpMod.createServer((req, res) => {
      try {
        handlers.request(req, res);
      } catch {
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      }
    });
    server.on("upgrade", (req, socket, head) => {
      try {
        handlers.upgrade(req, socket, head);
      } catch {
        socket.destroy();
      }
    });
    const sockets = new Set<Duplex>();
    server.on("connection", (socket: net.Socket) => {
      // 来源网段不符的连接不给任何回应，直接断开（与 Server 的 allowCidrs 同一套判定）
      if (inSource && !inSource(socket.remoteAddress)) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    return await new Promise<Listener | null>((done) => {
      const onError = () => done(null);
      server.once("error", onError);
      server.listen(port, deps.host, () => {
        server.off("error", onError);
        // 监听后的运行期错误不该把整个 Server 带下去
        server.on("error", () => {});
        done({
          port,
          async close() {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          },
        });
      });
    });
  };
}

/**
 * 从 range.from 起找最小的、不在 used 里、不是 Server 自己的端口、且真的能监听的端口；找不到返回 null。
 * 转发与应用各记各的端口（used 要把对方的也算进去），真正占着端口的是监听本身，所以两边同时分配也不会撞。
 */
export async function listenFree(
  listen: Listen,
  range: { from: number; to: number },
  used: ReadonlySet<number>,
  serverPort: number | null,
  handlers: ListenerHandlers,
): Promise<Listener | null> {
  for (let port = range.from; port <= range.to; port++) {
    if (used.has(port) || port === serverPort) continue;
    const listener = await listen(port, handlers);
    if (listener !== null) return listener;
  }
  return null;
}
