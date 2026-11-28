import { useState } from "react";
import type { ImCredentialField } from "../../../api/im";
import { FormDialog } from "../../../ui";
import { CredentialFields } from "./CredentialFields";
import { credentialsReady, emptyCredentials } from "./model";
import type { Done } from "./useIm";

/** 更换凭据：旧值不回显，所以整段重填；保存后渠道立刻按新凭据重连。 */
export function CredentialsDialog({
  open,
  fields,
  onClose,
  onSave,
}: {
  open: boolean;
  fields: readonly ImCredentialField[];
  onClose: () => void;
  onSave: (credentials: Record<string, string>) => Promise<Done<unknown>>;
}) {
  if (!open) return null;
  return <Form fields={fields} onClose={onClose} onSave={onSave} />;
}

function Form({
  fields,
  onClose,
  onSave,
}: {
  fields: readonly ImCredentialField[];
  onClose: () => void;
  onSave: (credentials: Record<string, string>) => Promise<Done<unknown>>;
}) {
  const [values, setValues] = useState(() => emptyCredentials(fields));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const r = await onSave(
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
      title="更换凭据"
      description="新凭据整段覆盖旧的，保存后立刻重新连接。"
      confirmLabel="保存并重连"
      canSubmit={credentialsReady(fields, values)}
      busy={busy}
      error={error}
      onSubmit={() => void submit()}
    >
      <CredentialFields
        fields={fields}
        values={values}
        onChange={(key, v) => setValues((cur) => ({ ...cur, [key]: v }))}
      />
    </FormDialog>
  );
}
