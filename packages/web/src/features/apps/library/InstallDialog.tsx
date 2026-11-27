import { useEffect, useState } from "react";
import type { InstallPreview, SourceRequest } from "../../../api/apps";
import { Button, Field, FormDialog, InlineNotice, Input } from "../../../ui";
import { KIND_LABEL, shortUrl, sizeText } from "./model";
import type { AppsStore } from "./store";

export interface InstallDialogProps {
  open: boolean;
  store: AppsStore;
  onClose: () => void;
  /** 装好之后：页面选中这个应用。 */
  onInstalled: (name: string) => void;
}

// 从 git 仓库安装（apps.md §8）：先填地址让 Server 取一份来检查（不装、不跑），把会执行什么摆出来，确认后才装。
// 确认的是提交号：来源在两步之间有了新提交，服务端会拒绝，要重新检查。
export function InstallDialog({
  open,
  store,
  onClose,
  onInstalled,
}: InstallDialogProps) {
  const [source, setSource] = useState("");
  const [ref, setRef] = useState("");
  const [preview, setPreview] = useState<InstallPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSource("");
    setRef("");
    setPreview(null);
    setBusy(false);
    setError(null);
  }, [open]);

  const req: SourceRequest = {
    source: source.trim(),
    ...(ref.trim() === "" ? {} : { ref: ref.trim() }),
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    if (preview === null) {
      const r = await store.previewInstall(req);
      setBusy(false);
      if (r.ok) setPreview(r.data);
      else setError(r.message);
      return;
    }
    const r = await store.install(req, preview.source.commit);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    onInstalled(r.data.name);
    onClose();
  };

  return (
    <FormDialog
      open={open}
      onClose={onClose}
      size={preview === null ? "md" : "lg"}
      title={
        preview === null ? "从仓库安装应用" : `安装应用「${preview.name}」？`
      }
      description={
        preview === null
          ? "先把仓库取到这台 Server 上检查一遍，不会安装，也不会运行任何东西。"
          : undefined
      }
      confirmLabel={preview === null ? "检查" : "安装"}
      canSubmit={req.source !== ""}
      busy={busy}
      error={error}
      onSubmit={() => void submit()}
      aside={
        preview !== null && (
          <Button
            variant="ghost"
            size="lg"
            disabled={busy}
            onClick={() => setPreview(null)}
          >
            返回修改
          </Button>
        )
      }
    >
      {preview === null ? (
        <>
          <Field
            label="仓库地址"
            hint="https 地址、owner/repo（GitHub）或 host/owner/repo；不要带用户名口令，暂不支持私有仓库。"
          >
            {(c) => (
              <Input
                {...c}
                large
                mono
                autoFocus
                placeholder="github.com/owner/repo"
                value={source}
                onChange={(e) => setSource(e.target.value)}
              />
            )}
          </Field>
          <Field
            label="分支或标签（可选）"
            hint="留空 = 默认分支，之后可以跟着它更新；写标签则固定在那个版本，没有更新。"
          >
            {(c) => (
              <Input
                {...c}
                large
                mono
                placeholder="main"
                value={ref}
                onChange={(e) => setRef(e.target.value)}
              />
            )}
          </Field>
        </>
      ) : (
        <PreviewBody preview={preview} />
      )}
    </FormDialog>
  );
}

function PreviewBody({ preview: p }: { preview: InstallPreview }) {
  return (
    <>
      <div className="ap-facts">
        <span className="t-aux">描述</span>
        <span className="t-plain">{p.description}</span>
        <span className="t-aux">类型</span>
        <span className="t-plain">{KIND_LABEL[p.type]}</span>
        <span className="t-aux">来源</span>
        <span className="t-plain ap-url">
          {shortUrl(p.source.url)} · {p.source.ref ?? "默认分支"} ·{" "}
          <span className="t-mono">{p.source.commit.slice(0, 7)}</span>
        </span>
        <span className="t-aux">内容</span>
        <span className="t-plain">
          {p.files} 个文件，共 {sizeText(p.bytes)}
        </span>
        {p.env.length > 0 && (
          <>
            <span className="t-aux">环境变量</span>
            <span className="t-plain ap-url">
              {p.env
                .map((e) => `${e.name}（${e.secret ? "密码库" : "明文"}）`)
                .join("、")}
            </span>
          </>
        )}
        {p.health !== null && (
          <>
            <span className="t-aux">健康检查</span>
            <span className="t-mono">{p.health}</span>
          </>
        )}
      </div>
      {p.build !== null && <Command label="构建命令" text={p.build} />}
      {p.start !== null && (
        <Command
          label={p.cwd === null ? "启动命令" : `启动命令（在 ${p.cwd} 下）`}
          text={p.start}
        />
      )}
      <InlineNotice tone="warn">
        {p.build !== null || p.start !== null
          ? "上面的命令会以 Server 的用户身份在这台机器上执行，与 Server 本机的 bash 同级信任；只安装你信得过的仓库。"
          : "它只是一些静态页面，没有要执行的命令。"}
        安装后会在转发端口上提供，任何能登录这台 Server 的人都能访问。
        {p.env.some((e) => e.secret) &&
          "密码库里没有的变量要你自己补上，否则程序起不来。"}
      </InlineNotice>
    </>
  );
}

function Command({ label, text }: { label: string; text: string }) {
  return (
    <div className="ap-cmd-block">
      <span className="t-aux">{label}</span>
      <pre className="ap-cmd t-mono">{text}</pre>
    </div>
  );
}
