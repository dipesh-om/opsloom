"use client";

// Edits one TypeSchema (a function's input or output): a field list for the common shapes, or the JSON for anything
// the list cannot express (`canEditVisually`). Rows are kept locally so a half-finished edit (an empty name, a
// select with no options) is shown with its problem and is not saved until it is valid.
import * as React from "react";
import { PlusIcon, XIcon } from "lucide-react";
import { TypeSchemaSchema, type TypeSchema, type WbType } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { canEditVisually, FIELD_TYPES, fieldsFromSchema, schemaFromFields, validateFields, type SchemaField } from "./schema-fields";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const selectClass = `${nativeSelectClass} disabled:opacity-50`;

const isChoice = (t: WbType) => t === "select" || t === "multi_select";

function blankField(existing: readonly SchemaField[]): SchemaField {
  let n = existing.length + 1;
  while (existing.some((f) => f.key === `field_${n}`)) n += 1;
  return { key: `field_${n}`, type: "text", required: false, nullable: false };
}

/** The field with its type changed: the parts the new type does not use are dropped, the ones it needs are added. */
function retype(f: SchemaField, type: WbType): SchemaField {
  const { options: _o, items: _i, fields: _f, ...rest } = f;
  void _o; void _i; void _f;
  const next: SchemaField = { ...rest, type };
  if (isChoice(type)) next.options = f.options ?? [];
  if (type === "list") next.items = f.items ?? { key: "item", type: "text", required: true, nullable: false };
  if (type === "object") next.fields = f.fields ?? [];
  return next;
}

function TypeSelect({ value, onChange, disabled, label }: { value: WbType; onChange: (t: WbType) => void; disabled: boolean; label: string }) {
  return (
    <select aria-label={label} className={selectClass} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as WbType)}>
      {FIELD_TYPES.map((t) => (
        <option key={t.type} value={t.type}>{t.label}</option>
      ))}
    </select>
  );
}

function OptionsInput({ f, onChange, disabled }: { f: SchemaField; onChange: (f: SchemaField) => void; disabled: boolean }) {
  const joined = (f.options ?? []).join(", ");
  const [text, setText] = React.useState(joined);
  // Take a change that did not come from typing here (another row was removed, the version was resynced).
  const [seen, setSeen] = React.useState(joined);
  if (seen !== joined) {
    setSeen(joined);
    if (text.split(",").map((s) => s.trim()).filter(Boolean).join(", ") !== joined) setText(joined);
  }
  return (
    <Input
      aria-label="Options"
      className="h-8 w-48"
      placeholder="a, b, c"
      value={text}
      disabled={disabled}
      onChange={(e) => {
        setText(e.target.value);
        onChange({ ...f, options: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) });
      }}
    />
  );
}

function FieldRow({ field, path, errors, disabled, isItem, onChange, onRemove }: {
  field: SchemaField;
  path: string;
  errors: Record<string, string>;
  disabled: boolean;
  isItem?: boolean;
  onChange: (f: SchemaField) => void;
  onRemove?: () => void;
}) {
  const error = errors[path];
  return (
    <li data-testid="schema-field" className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {isItem ? (
          <span className="w-32 text-xs text-muted-foreground">Each item is</span>
        ) : (
          <Input aria-label="Field name" className="h-8 w-32 font-mono text-xs" value={field.key} disabled={disabled} onChange={(e) => onChange({ ...field, key: e.target.value })} />
        )}
        <TypeSelect label="Field type" value={field.type} disabled={disabled} onChange={(t) => onChange(retype(field, t))} />
        {isChoice(field.type) && <OptionsInput f={field} onChange={onChange} disabled={disabled} />}
        {!isItem && (
          <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={field.required} disabled={disabled} onChange={(e) => onChange({ ...field, required: e.target.checked })} />
            Required
          </label>
        )}
        <label className="flex items-center gap-1 text-xs">
          <input type="checkbox" checked={field.nullable} disabled={disabled} onChange={(e) => onChange({ ...field, nullable: e.target.checked })} />
          Can be empty
        </label>
        {onRemove && !disabled && (
          <Button size="icon-sm" variant="ghost" aria-label={`Remove ${field.key || "field"}`} onClick={onRemove}>
            <XIcon />
          </Button>
        )}
      </div>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      {field.type === "list" && field.items && (
        <ul className="ml-6 border-l pl-3">
          <FieldRow field={field.items} path={`${path}.items`} errors={errors} disabled={disabled} isItem onChange={(items) => onChange({ ...field, items })} />
        </ul>
      )}
      {field.type === "object" && (
        <div className="ml-6 border-l pl-3">
          <FieldList fields={field.fields ?? []} prefix={`${path}.fields.`} errors={errors} disabled={disabled} onChange={(fields) => onChange({ ...field, fields })} />
        </div>
      )}
    </li>
  );
}

function FieldList({ fields, prefix, errors, disabled, onChange }: {
  fields: SchemaField[];
  prefix: string;
  errors: Record<string, string>;
  disabled: boolean;
  onChange: (fields: SchemaField[]) => void;
}) {
  return (
    <div className="space-y-2">
      <ul className="space-y-2">
        {fields.map((f, i) => (
          <FieldRow
            key={i}
            field={f}
            path={`${prefix}${i}`}
            errors={errors}
            disabled={disabled}
            onChange={(next) => onChange(fields.map((x, j) => (j === i ? next : x)))}
            onRemove={() => onChange(fields.filter((_, j) => j !== i))}
          />
        ))}
      </ul>
      {!disabled && (
        <Button size="xs" variant="outline" onClick={() => onChange([...fields, blankField(fields)])}>
          <PlusIcon />
          Add field
        </Button>
      )}
    </div>
  );
}

export function SchemaEditor({ label, value, editable, onChange, onInvalid }: {
  /** "Input" or "Output" (names the controls and the test ids). */
  label: string;
  value: TypeSchema;
  editable: boolean;
  onChange: (schema: TypeSchema) => void;
  /** Whether the editor holds edits that are not valid (and so not part of the draft). */
  onInvalid?: (invalid: boolean) => void;
}) {
  const visual = canEditVisually(value);
  const [json, setJson] = React.useState(false);
  const [rows, setRows] = React.useState<SchemaField[]>(() => fieldsFromSchema(value));
  const [emitted, setEmitted] = React.useState<TypeSchema>(value);
  const [jsonText, setJsonText] = React.useState<string | null>(null);
  const [jsonError, setJsonError] = React.useState<string | null>(null);

  // The schema changed from outside (a resync, a restored draft): show it, not the rows.
  const [seen, setSeen] = React.useState(value);
  if (seen !== value) {
    setSeen(value);
    if (value !== emitted) {
      setRows(fieldsFromSchema(value));
      setJsonText(null);
      setJsonError(null);
    }
  }

  const errors = React.useMemo(() => validateFields(rows), [rows]);
  const showJson = json || !visual;
  const invalid = showJson ? jsonError !== null : Object.keys(errors).length > 0;
  React.useEffect(() => {
    onInvalid?.(invalid);
  }, [invalid, onInvalid]);
  const tid = label.toLowerCase();

  function setFields(next: SchemaField[]) {
    setRows(next);
    if (Object.keys(validateFields(next)).length === 0) {
      const schema = schemaFromFields(next);
      setEmitted(schema);
      onChange(schema);
    }
  }

  return (
    <section className="space-y-2" data-testid={`schema-${tid}`}>
      <div className="flex items-center justify-between">
        <h3 className={sectionTitleClass}>{label}</h3>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={showJson} disabled={!visual} onChange={(e) => setJson(e.target.checked)} />
          Edit as JSON
        </label>
      </div>
      {!visual && <p className="text-xs text-muted-foreground">This schema uses parts the field list can&apos;t show, so it is edited as JSON.</p>}
      {showJson ? (
        <>
          <Textarea
            aria-label={`${label} schema JSON`}
            className="h-56 font-mono text-xs"
            value={jsonText ?? JSON.stringify(value, null, 2)}
            readOnly={!editable}
            onChange={(e) => {
              setJsonText(e.target.value);
              try {
                const parsed = TypeSchemaSchema.safeParse(JSON.parse(e.target.value));
                if (!parsed.success) return setJsonError("That is not a valid schema");
                setJsonError(null);
                setEmitted(parsed.data);
                setRows(fieldsFromSchema(parsed.data));
                onChange(parsed.data);
              } catch {
                setJsonError("The schema is not valid JSON");
              }
            }}
          />
          {jsonError && <p className="text-xs text-destructive" role="alert">{jsonError}</p>}
        </>
      ) : (
        <FieldList fields={rows} prefix="" errors={errors} disabled={!editable} onChange={setFields} />
      )}
    </section>
  );
}
