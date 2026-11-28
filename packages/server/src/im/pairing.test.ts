// IM 配对码：8 位字母表、一次性、1 小时过期、只对生成它的渠道有效、待用上限、
// 连续失败锁定与解除（设计见 docs/model/im.md §3）。
import { expect, test } from "vitest";
import {
  IM_PAIRING_LOCK_MS,
  IM_PAIRING_MAX_FAILURES,
  IM_PAIRING_MAX_PENDING,
  IM_PAIRING_TTL_MS,
  ImPairing,
  ImPairingError,
} from "./pairing.js";

const ALPHABET = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;
const WRONG = "AAAAAAAA";

const clockOf = (t = 1_000_000_000_000) => {
  const clock = { t };
  return { clock, pairing: new ImPairing(() => clock.t) };
};

test("码是 8 位、字符集里没有易混字符", () => {
  const { pairing } = clockOf();
  for (let i = 0; i < 50; i++) {
    const { code } = pairing.create(`ch-${i}`, "ws");
    expect(code).toMatch(ALPHABET);
    expect(code).not.toMatch(/[01OI]/);
  }
});

test("有效期 1 小时，expiresAt 是 ISO 字符串；过期即失效", () => {
  const { clock, pairing } = clockOf();
  const { code, expiresAt } = pairing.create("ch", "ws-1");
  expect(expiresAt).toBe(new Date(clock.t + IM_PAIRING_TTL_MS).toISOString());
  clock.t += IM_PAIRING_TTL_MS;
  expect(pairing.redeem("ch", "peer", code)).toEqual({
    ok: false,
    reason: "invalid",
  });
});

test("一次性、不区分大小写与首尾空白；成功返回绑定的工作区", () => {
  const { pairing } = clockOf();
  const { code } = pairing.create("ch", "ws-1");
  expect(pairing.redeem("ch", "peer", ` ${code.toLowerCase()} `)).toEqual({
    ok: true,
    workspaceId: "ws-1",
  });
  expect(pairing.redeem("ch", "peer", code)).toEqual({
    ok: false,
    reason: "invalid",
  });
});

test("码只对生成它的渠道有效，跨渠道用等于输错", () => {
  const { pairing } = clockOf();
  const { code } = pairing.create("ch-a", "ws-1");
  expect(pairing.redeem("ch-b", "peer", code)).toEqual({
    ok: false,
    reason: "invalid",
  });
  // 没被消耗
  expect(pairing.redeem("ch-a", "peer", code)).toEqual({
    ok: true,
    workspaceId: "ws-1",
  });
});

test("每个渠道最多 3 个待用码，过期后可以让位", () => {
  const { clock, pairing } = clockOf();
  const codes = Array.from(
    { length: IM_PAIRING_MAX_PENDING },
    () => pairing.create("ch", "ws").code,
  );
  expect(() => pairing.create("ch", "ws")).toThrow(ImPairingError);
  try {
    pairing.create("ch", "ws");
  } catch (err) {
    expect((err as ImPairingError).code).toBe("too_many_pending");
  }
  // 别的渠道不受影响
  expect(pairing.create("ch-2", "ws").code).toMatch(ALPHABET);
  // 用掉一个就腾出位置
  expect(pairing.redeem("ch", "peer", codes[0] as string).ok).toBe(true);
  expect(pairing.create("ch", "ws").code).toMatch(ALPHABET);
  // 全部过期后也能继续生成
  clock.t += IM_PAIRING_TTL_MS;
  expect(pairing.create("ch", "ws").code).toMatch(ALPHABET);
});

test("同一对端连续失败 5 次锁定 1 小时；锁过期后自动解除", () => {
  const { clock, pairing } = clockOf();
  for (let i = 1; i < IM_PAIRING_MAX_FAILURES; i++)
    expect(pairing.redeem("ch", "peer", WRONG)).toEqual({
      ok: false,
      reason: "invalid",
    });
  expect(pairing.redeem("ch", "peer", WRONG)).toEqual({
    ok: false,
    reason: "invalid",
  });
  // 锁定期内连正确的码也返回 locked
  const { code } = pairing.create("ch", "ws");
  expect(pairing.redeem("ch", "peer", code)).toEqual({
    ok: false,
    reason: "locked",
  });
  // 别的对端不受影响
  expect(pairing.redeem("ch", "peer-2", code)).toEqual({
    ok: true,
    workspaceId: "ws",
  });
  clock.t += IM_PAIRING_LOCK_MS;
  expect(
    pairing.redeem("ch", "peer", pairing.create("ch", "ws-2").code),
  ).toEqual({ ok: true, workspaceId: "ws-2" });
});

test("锁定期内的失败尝试不延长锁定，正确码也不被消耗", () => {
  const { clock, pairing } = clockOf();
  for (let i = 0; i < IM_PAIRING_MAX_FAILURES; i++)
    pairing.redeem("ch", "peer", WRONG);
  clock.t += IM_PAIRING_LOCK_MS / 2;
  expect(pairing.redeem("ch", "peer", WRONG)).toEqual({
    ok: false,
    reason: "locked",
  });
  // 锁快到期时生成的码，锁定那一刻刚好能用（中途的尝试没有把锁延长）
  clock.t += IM_PAIRING_LOCK_MS / 2 - 1000;
  const { code } = pairing.create("ch", "ws");
  clock.t += 1000;
  expect(pairing.redeem("ch", "peer", code)).toEqual({
    ok: true,
    workspaceId: "ws",
  });
});

test("成功兑换清零失败计数", () => {
  const { pairing } = clockOf();
  for (let i = 0; i < IM_PAIRING_MAX_FAILURES - 1; i++)
    pairing.redeem("ch", "peer", WRONG);
  expect(pairing.redeem("ch", "peer", pairing.create("ch", "ws").code).ok).toBe(
    true,
  );
  // 清零之后又能错 4 次而不锁
  for (let i = 0; i < IM_PAIRING_MAX_FAILURES - 1; i++)
    expect(pairing.redeem("ch", "peer", WRONG)).toEqual({
      ok: false,
      reason: "invalid",
    });
  expect(pairing.redeem("ch", "peer", pairing.create("ch", "ws").code).ok).toBe(
    true,
  );
});
