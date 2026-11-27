// DualError：两句读者不同；界面取 userText，模型取 message。
import { describe, expect, test } from "vitest";
import { DualError, userText } from "./dual-error.js";

describe("DualError", () => {
  test("message 与 userMessage 各存一份，是 Error 的实例", () => {
    const err = new DualError("Host not found: nope", "找不到主机 nope");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Host not found: nope");
    expect(err.userMessage).toBe("找不到主机 nope");
  });

  test("userText：DualError 取 userMessage", () => {
    expect(userText(new DualError("File too large", "文件太大"))).toBe(
      "文件太大",
    );
  });

  test("userText：别的错误取 message，非 Error 的转成字符串", () => {
    expect(userText(new Error("普通错误"))).toBe("普通错误");
    expect(userText("裸字符串")).toBe("裸字符串");
    expect(userText(42)).toBe("42");
  });
});
