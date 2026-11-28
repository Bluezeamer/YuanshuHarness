import type { ImCredentialField } from "../../../api/im";
import { Field, Input } from "../../../ui";
import type { CredentialValues } from "./model";

/** 凭据表单的字段：密钥类用密码框，其余普通输入；两个弹窗共用。 */
export function CredentialFields({
  fields,
  values,
  onChange,
}: {
  fields: readonly ImCredentialField[];
  values: CredentialValues;
  onChange: (key: string, value: string) => void;
}) {
  return (
    <>
      {fields.map((f) => (
        <Field key={f.key} label={f.label}>
          {(c) => (
            <Input
              {...c}
              mono
              type={f.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              value={values[f.key] ?? ""}
              onChange={(e) => onChange(f.key, e.target.value)}
            />
          )}
        </Field>
      ))}
    </>
  );
}
