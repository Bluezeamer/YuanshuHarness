import { useState } from "react";
import { Field, FormDialog, Input } from "../../../ui";
import type { Done } from "./useIm";

/** 重命名渠道。 */
export function RenameDialog({
  open,
  name,
  onClose,
  onSave,
}: {
  open: boolean;
  name: string;
  onClose: () => void;
  onSave: (name: string) => Promise<Done<unknown>>;
}) {
  if (!open) return null;
  return <Form name={name} onClose={onClose} onSave={onSave} />;
}

function Form({
  name,
  onClose,
  onSave,
}: {
  name: string;
  onClose: () => void;
  onSave: (name: string) => Promise<Done<unknown>>;
}) {
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const r = await onSave(value.trim());
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.message);
  };

  return (
    <FormDialog
      open
      onClose={onClose}
      title="重命名渠道"
      canSubmit={value.trim() !== "" && value.trim() !== name}
      busy={busy}
      error={error}
      onSubmit={() => void submit()}
    >
      <Field label="名称">
        {(c) => (
          <Input
            {...c}
            value={value}
            maxLength={64}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
