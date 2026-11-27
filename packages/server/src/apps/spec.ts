// 一个应用的完整声明（docs/model/apps.md §2）：APP.md 给名字与描述、app.yaml 给「怎么运行」。
// 两处的合并只写在这一份里：本机同步读（登记后的对账、视图、启动）与经 ExecEnv 读（登记前的草稿检查）共用它。
import { readFileSync } from "node:fs";
import path from "node:path";
import { MANIFEST_FILE, type Manifest, parseManifest } from "./manifest.js";
import { APP_FILE, parseAppMd } from "./meta.js";

export interface AppSpec {
  name: string;
  description: string;
  manifest: Manifest;
}

/** 合并两个文件；先报 APP.md 的问题，再报 app.yaml 的。 */
export function parseAppSpec(
  appMd: string,
  appYaml: string,
  expectedName?: string,
): { spec: AppSpec } | { problem: string } {
  const meta = parseAppMd(appMd, expectedName);
  if ("problem" in meta) return meta;
  const manifest = parseManifest(appYaml);
  if ("problem" in manifest) return manifest;
  return { spec: { ...meta.meta, manifest: manifest.manifest } };
}

/** 读 <dir>/APP.md 与 <dir>/app.yaml（本机同步读）。 */
export function readAppSpec(
  dir: string,
  expectedName?: string,
): { spec: AppSpec } | { problem: string } {
  let appMd: string;
  try {
    appMd = readFileSync(path.join(dir, APP_FILE), "utf8");
  } catch {
    return {
      problem: `${APP_FILE} cannot be read: the app directory may have been removed.`,
    };
  }
  let appYaml: string;
  try {
    appYaml = readFileSync(path.join(dir, MANIFEST_FILE), "utf8");
  } catch {
    return {
      problem: `${MANIFEST_FILE} is missing: write it next to APP.md (see the yuanshu-apps skill)`,
    };
  }
  return parseAppSpec(appMd, appYaml, expectedName);
}
