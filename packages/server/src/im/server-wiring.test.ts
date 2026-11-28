// server.ts 里的 IM 接线：渠道经 REST 建出来、网关按 options.imAdapters 起适配器、停 Server 时收摊。
// 真 Server（假会话工厂）+ 假适配器；不起任何外部连接。
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { FakeAdapter } from "../../test/support/im-gateway.js";
import { startStub, stubSessionFactory } from "../../test/support/stub.js";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { createServer, type YuanshuServer } from "../server.js";
import type { ImAdapterFactories } from "./platforms.js";

const stub = await startStub((n) => `reply-${n}`);
afterAll(() => stub.close());

let base = "";
let server: YuanshuServer | undefined;
let adapters: FakeAdapter[] = [];
let http = "";

beforeEach(async () => {
  base = makeTmpDir("yuanshu-im-wiring-");
  adapters = [];
  await launch({
    qq: ({ channelId, credentials }) => {
      // 适配器拿得到自己的渠道 id 与解密后的凭据
      expect(channelId).not.toBe("");
      expect(credentials).toEqual({ appId: "1", appSecret: "2" });
      const a = new FakeAdapter();
      adapters.push(a);
      return a;
    },
  });
});

/** 起一个真 Server；工厂表给不给决定渠道能不能起来（给了就整张替换默认表）。 */
async function launch(factories?: ImAdapterFactories) {
  const web = path.join(base, "web");
  await mkdir(web, { recursive: true });
  await writeFile(path.join(web, "index.html"), "<title>x</title>");
  const started = createServer(
    {
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(base, "data"),
      allowCidrs: [],
    },
    {
      webRoot: web,
      sessionFactory: stubSessionFactory(stub),
      ...(factories === undefined ? {} : { imAdapters: factories }),
      logStream: { write() {} },
    },
  );
  server = started;
  const addr = await started.start();
  http = `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  await server?.stop().catch(() => {});
  server = undefined;
  await rm(base, { recursive: true, force: true });
});

const call = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${http}${url}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : JSON.parse(text),
  };
};

test("在真 Server 上建渠道：工厂表里没有的平台报错记在状态里，有的起适配器；停 Server 时停掉", async () => {
  // 渠道建出来时网关按 options.imAdapters 起适配器（真网关、真 ImStore）
  const created = await call("POST", "/api/v1/im/channels", {
    platform: "qq",
    name: "机器人",
    credentials: { appId: "1", appSecret: "2" },
  });
  expect(created.status).toBe(201);
  const channel = created.body as {
    id: string;
    status: { state: string };
    credentialsSet: string[];
  };
  expect(channel.credentialsSet).toEqual(["appId", "appSecret"]);
  expect(channel.status.state).toBe("running");
  expect(adapters).toHaveLength(1);
  expect(adapters[0]?.started).toBe(1);

  // 列表也能读到状态
  const list = await call("GET", "/api/v1/im/channels");
  expect(
    (list.body as { channels: { id: string; status: { state: string } }[] })
      .channels[0],
  ).toMatchObject({ id: channel.id, status: { state: "running" } });

  // 关开关：适配器停掉
  const off = await call("PATCH", `/api/v1/im/channels/${channel.id}`, {
    enabled: false,
  });
  expect((off.body as { status: { state: string } }).status.state).toBe(
    "stopped",
  );
  expect(adapters[0]?.stopped).toBe(1);

  // 再打开：新的适配器起来
  await call("PATCH", `/api/v1/im/channels/${channel.id}`, { enabled: true });
  expect(adapters).toHaveLength(2);

  // 停 Server：适配器跟着停
  await server?.stop();
  server = undefined;
  expect(adapters[1]?.stopped).toBe(1);
});

test("没有对应的适配器工厂：渠道照样建得出来，状态是 error，不影响 REST", async () => {
  await server?.stop();
  server = undefined;
  // 必须显式给一张空表：不传就会用默认表（真实平台）而真去连 QQ
  await launch({});

  const res = await call("POST", "/api/v1/im/channels", {
    platform: "qq",
    name: "机器人",
    credentials: { appId: "app-1", appSecret: "secret-value" },
  });
  expect(res.status).toBe(201);
  const channel = res.body as { status: { state: string; error?: string } };
  expect(channel.status.state).toBe("error");
  expect(channel.status.error).toContain("不支持的平台");
  // 凭据的值不出现在状态与错误里（只剩键名）
  expect(res.body).not.toContain("secret-value");
});
