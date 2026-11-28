import { useState } from "react";
import type {
  ImChannelView,
  ImPlatform,
  ImPlatformInfo,
} from "../../../api/im";
import { Field, FormDialog, Input, Select } from "../../../ui";
import { CredentialFields } from "./CredentialFields";
import {
  type CredentialValues,
  credentialsReady,
  emptyCredentials,
} from "./model";
import type { Done } from "./useIm";

/** 新建渠道：选平台、起个名字、填凭据；成功后由页面选中新渠道。 */
export function NewChannelDialog({
  open,
  platforms,
  onClose,
  onCreate,
}: {
  open: boolean;
  platforms: readonly ImPlatformInfo[];
  onClose: () => void;
  onCreate: (
    platform: ImPlatform,
    name: string,
    credentials: CredentialValues,
  ) => Promise<Done<ImChannelView>>;
}) {
  if (!open || platforms.length === 0) return null;
  return <Form platforms={platforms} onClose={onClose} onCreate={onCreate} />;
}

function Form({
  platforms,
  onClose,
  onCreate,
}: {
  platforms: readonly ImPlatformInfo[];
  onClose: () => void;
  onCreate: (
    platform: ImPlatform,
    name: string,
    credentials: CredentialValues,
  ) => Promise<Done<ImChannelView>>;
}) {
  const first = platforms[0] as ImPlatformInfo;
  const [platform, setPlatform] = useState<ImPlatformInfo>(first);
  const [name, setName] = useState(first.label);
  const [values, setValues] = useState(() =>
    emptyCredentials(first.credentialFields),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = (value: string) => {
    const next = platforms.find((p) => p.platform === value);
    if (!next) return;
    setPlatform(next);
    setName(next.label);
    setValues(emptyCredentials(next.credentialFields));
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const r = await onCreate(
      platform.platform,
      name.trim(),
      Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()])),
    );
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.message);
  };

  return (
    <FormDialog
      open
      onClose={onClose}
      title="新建渠道"
      description="渠道是机器人的一个账号。凭据加密保存在 Server 里，保存后不会再显示。"
      confirmLabel="创建并连接"
      canSubmit={
        name.trim() !== "" &&
        credentialsReady(platform.credentialFields, values)
      }
      busy={busy}
      error={error}
      onSubmit={() => void submit()}
    >
      <Field label="平台">
        {(c) => (
          <Select
            {...c}
            value={platform.platform}
            onChange={pick}
            options={platforms.map((p) => ({
              value: p.platform,
              label: p.label,
            }))}
          />
        )}
      </Field>
      <Field label="名称">
        {(c) => (
          <Input
            {...c}
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <CredentialFields
        fields={platform.credentialFields}
        values={values}
        onChange={(key, v) => setValues((cur) => ({ ...cur, [key]: v }))}
      />
    </FormDialog>
  );
}
