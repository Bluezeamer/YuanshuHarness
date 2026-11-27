// ys 的写判定与授权卡片：按子树、按应用分别授权；只读的拒绝；无人值守的拒绝；未登记的应用不弹卡片。
import { expect, test } from "vitest";
import type { YsGrant } from "../env/ys-map.js";
import { YS_UNATTENDED, ysGrantCard, ysWriteVerdict } from "./ys-gate.js";

const opts = (granted: YsGrant[] = [], more: object = {}) => ({
  granted: (g: YsGrant) => granted.includes(g),
  unattended: false,
  ...more,
});

test("应用按应用授权：授权 tech 不等于授权 board；授权过直接放行，没授权要问", () => {
  expect(ysWriteVerdict("/apps/tech/public/index.html", opts())).toEqual({
    verdict: "ask",
    grant: "app:tech",
  });
  expect(ysWriteVerdict("/apps/tech/APP.md", opts(["app:tech"]))).toEqual({
    verdict: "allow",
  });
  expect(ysWriteVerdict("/apps/board/APP.md", opts(["app:tech"]))).toEqual({
    verdict: "ask",
    grant: "app:board",
  });
  // 技能子树的授权不管应用
  expect(ysWriteVerdict("/apps/tech/APP.md", opts(["skills"]))).toMatchObject({
    verdict: "ask",
  });
});

test("未登记的应用：不弹授权卡片，直接拒绝并指向 app_create / app_register", () => {
  const v = ysWriteVerdict(
    "/apps/ghost/x",
    opts([], { appExists: () => false }),
  );
  expect(v).toMatchObject({ verdict: "deny" });
  expect(v.verdict === "deny" && v.reason).toContain("app_register");
  // 已登记的照常问
  expect(
    ysWriteVerdict(
      "/apps/tech/x",
      opts([], { appExists: (n: string) => n === "tech" }),
    ),
  ).toEqual({ verdict: "ask", grant: "app:tech" });
});

test("/apps 本身只读；无人值守没授权的应用拒绝，授权过的（登记它的会话、挂靠任务的运行）放行", () => {
  expect(ysWriteVerdict("/apps", opts())).toMatchObject({ verdict: "deny" });
  expect(
    ysWriteVerdict("/apps/tech/x", { ...opts(), unattended: true }),
  ).toEqual({
    verdict: "deny",
    reason: YS_UNATTENDED,
    unattended: true,
  });
  expect(
    ysWriteVerdict("/apps/tech/x", { ...opts(["app:tech"]), unattended: true }),
  ).toEqual({ verdict: "allow" });
});

test("授权卡片：应用的卡片写明应用名与「立即对访问它的人生效」，不说全局生效", () => {
  const card = ysGrantCard("app:tech", "write", "ys:/apps/tech/public/a.html");
  expect(card.title).toBe("允许本会话修改应用 tech？");
  expect(card.body).toContain("改动立即对访问它的人生效");
  expect(card.body).not.toContain("全局生效");
  expect(card.detail).toEqual({
    tool: "write",
    summary: "ys:/apps/tech/public/a.html",
  });
  expect(ysGrantCard("skills", "write", "x").body).toContain("全局生效");
});

test("授权卡片：应用的那句补上「构建与启动命令会以 Server 的用户身份执行」", () => {
  const card = ysGrantCard("app:tech", "write", "ys:/apps/tech/app.yaml");
  expect(card.body).toContain(
    "app.yaml 里的构建与启动命令会在这台机器上以 Server 的用户身份执行，授权也包括修改它们。",
  );
  // 别的子树的卡片不多这一句
  expect(ysGrantCard("skills", "write", "x").body).not.toContain(
    "构建与启动命令",
  );
});

test("应用的状态文件只读：有 why、不弹授权卡片，也不说「没有这个应用」", () => {
  const v = ysWriteVerdict(
    "/apps/tech/.status.json",
    opts([], { appExists: () => true }),
  );
  expect(v).toMatchObject({ verdict: "deny" });
  expect(v.verdict === "deny" && v.reason).toContain("read-only");
  expect(v.verdict === "deny" && v.reason).toContain("app_restart");
});

test("未登记应用的文案指向 app_create 与 app_register", () => {
  const v = ysWriteVerdict(
    "/apps/ghost/x",
    opts([], { appExists: () => false }),
  );
  expect(v.verdict === "deny" && v.reason).toBe(
    'There is no registered app named "ghost". Create one with app_create or app_register.',
  );
});
