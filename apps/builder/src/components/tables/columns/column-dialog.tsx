"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { COLUMN_TYPES, type ColumnDTO, type SelectOption, type SetColumnOptionsRequest, type TableDTO, type UpdateColumnRequest } from "@wb/types";
import { TriangleAlertIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Field } from "@wb/ui/blocks/field";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { asOfColumns, bindingDraftOf, emptyBinding, type MappingColumn } from "@/components/rules/input-mapping.ts";
import { BindingFields, usePickedRule, type PickedRule } from "@/components/rules/rule-picker";
import {
  ADDABLE_TYPES,
  COLUMN_TYPE_SETTINGS,
  REQUIRED_VIOLATORS_MESSAGE,
  addColumnRequestFrom,
  calcRequests,
  calcUnavailableReason,
  canBeCalculated,
  canBeUnique,
  checkChoices,
  fieldForServerError,
  hasDefaultValue,
  overrideView,
  calcDecision,
  type CalcDraft,
  type CalcRequest,
  type ColumnDraft,
} from "./column-settings";
import { DefaultValue } from "./default-value";
import { refusalText } from "./type-change";
import { LinkSettings } from "./link-settings";
import { OptionsEditor } from "./options-editor";
import { RulesEditor } from "./rules-editor";
import { TypePicker } from "./type-picker";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

/** The `{value, count}[]` of an `options_in_use` refusal (details `{values}`), else empty. */
function optionsInUse(e: unknown): { value: string; count: number }[] {
  const err = asPlatformError(e);
  const values = err?.code === "options_in_use" && typeof err.details === "object" && err.details ? (err.details as { values?: unknown }).values : undefined;
  if (!Array.isArray(values)) return [];
  return values.filter((v): v is { value: string; count: number } => typeof v?.value === "string" && typeof v?.count === "number");
}

/** `current` plus the stored choices named in `values` that it lacks, each back at its stored position. */
function restoreChoices(current: SelectOption[], stored: SelectOption[], values: string[]): SelectOption[] {
  const out = [...current];
  stored.forEach((c, i) => {
    if (values.includes(c.value) && !out.some((o) => o.value === c.value)) out.splice(Math.min(i, out.length), 0, c);
  });
  return out;
}

const emptyDraft = (): ColumnDraft => ({
  key: "", label: "", type: "text", required: false, unique: false, defaultValue: undefined,
  options: {}, rules: {}, linkTableId: null, linkOnDelete: null, calc: null,
});

/** The server's `invalid_calc` problems as one message, path-less ones included (else the error's title). */
function calcErrorText(e: unknown): string {
  const d = describeError(e);
  return d.problems?.length ? d.problems.map((p) => p.message).join(" ") : d.title;
}

/**
 * The columns a calc may read: every live column of the table the editor is shown but the calculated one itself. The
 * server leaves out columns the editor can't see; a mapping or `asOf` naming one of those is kept as it is.
 */
const mappableColumns = (table: TableDTO, self: string): ColumnDTO[] => table.columns.filter((c) => c.deletedAt === null && c.key !== self);

/**
 * The "Calculated" section: off, or a rule (followed or pinned) or a formula with its input mapping and the `asOf` column.
 * On an existing column, a holder of `manage_access` also sees the hidden-override toggle.
 */
function CalcSection({
  value,
  onChange,
  picked,
  columns,
  errors,
  override,
  unavailable,
}: {
  value: CalcDraft | null;
  onChange: (v: CalcDraft | null) => void;
  picked: PickedRule;
  columns: MappingColumn[];
  errors: Record<string, string | undefined>;
  override?: { checked: boolean; locked: boolean; note: string; onChange: (v: boolean) => void };
  /** Why the column can't be calculated (required, unique, a default): the box is off and says so. */
  unavailable?: string | null;
}) {
  const dates = asOfColumns(columns);
  return (
    <section className="space-y-3 rounded-md border p-3" data-testid="column-calc">
      <div className="flex items-center gap-2">
        <Checkbox id="col-calc" checked={value !== null} disabled={!!unavailable && value === null} onCheckedChange={(c) => onChange(c === true ? { ...emptyBinding(), asOf: "" } : null)} />
        <Label htmlFor="col-calc" className="text-sm">
          Calculated
        </Label>
        <span className="text-xs text-muted-foreground">Nobody types into it; every save computes it.</span>
      </div>
      {unavailable && value === null ? <p className="text-xs text-muted-foreground" data-testid="column-calc-unavailable">{unavailable}</p> : null}
      {value && (
        <>
          <BindingFields
            id="col-calc"
            draft={value}
            onChange={onChange}
            picked={picked}
            columns={columns}
            errors={{ rule: errors.calcRule, formula: errors.calcFormula, inputs: errors.calcInputs }}
          />
          <Field label="Date the rule version by" htmlFor="col-calc-asof" error={errors.calcAsOf}>
            <select id="col-calc-asof" data-testid="column-calc-asof" className={`${nativeSelectClass} w-full`} value={value.asOf} onChange={(e) => onChange({ ...value, asOf: e.target.value })}>
              <option value="">The date the record was created</option>
              {value.asOf && !dates.some((c) => c.key === value.asOf) ? (
                <option value={value.asOf}>
                  {value.asOf} ({columns.some((c) => c.key === value.asOf) ? "not a date column" : "a column you can't see"})
                </option>
              ) : null}
              {dates.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label} ({c.key})
                </option>
              ))}
            </select>
          </Field>
        </>
      )}
      {override && (
        <div className="space-y-1 border-t pt-3">
          <div className="flex items-center gap-2">
            <Checkbox id="col-calc-override" data-testid="column-calc-override" checked={override.checked} disabled={override.locked} onCheckedChange={(c) => override.onChange(c === true)} />
            <Label htmlFor="col-calc-override" className="text-sm">
              Show to roles that can&apos;t see its inputs
            </Label>
          </div>
          <p className="flex gap-1.5 text-xs text-muted-foreground">
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
            {override.note}
          </p>
        </div>
      )}
      {errors.calc && <p role="alert" className="text-xs text-destructive">{errors.calc}</p>}
    </section>
  );
}

/** Adds a column to `table`, or (with `column`) edits its label and, on a select column, its options. */
export function ColumnDialog({ table, column, open, onOpenChange }: { table: TableDTO; column?: ColumnDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        {/* Mounted only while open, so every opening starts from a clean form. */}
        {column ? <EditForm table={table} column={column} onDone={() => onOpenChange(false)} /> : <AddForm table={table} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function AddForm({ table, onDone }: { table: TableDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [draft, setDraft] = React.useState<ColumnDraft>(emptyDraft);
  const [keyEdited, setKeyEdited] = React.useState(false);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const shownKey = keyEdited ? draft.key : draft.label.trim() ? suggestKey(draft.label) : "";
  const settings = COLUMN_TYPE_SETTINGS[draft.type];
  const patch = (p: Partial<ColumnDraft>) => setDraft((d) => ({ ...d, ...p }));
  const calc = draft.calc ?? null;
  const picked = usePickedRule(calc?.mode === "rule" ? calc.rule : "", calc?.pin ?? null);
  const columns = mappableColumns(table, shownKey);

  const add = useMutation({
    mutationFn: (body: NonNullable<ReturnType<typeof requestOf>>) => platform.post<ColumnDTO>(`/v1/tables/${table.id}/columns`, body),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
      onDone();
    },
    onError: (e) => {
      const d = describeError(e);
      const err = asPlatformError(e);
      // Server refusals that belong to a field show there; the rest show under the form.
      const field = fieldForServerError(err?.code, err?.details);
      const message =
        err?.code === "constraint_violators"
          ? REQUIRED_VIOLATORS_MESSAGE
          : err?.code === "invalid_calc"
            ? calcErrorText(e)
            : refusalText(err?.code, err?.details, d.fieldErrors ? Object.values(d.fieldErrors)[0] : d.title, "", "");
      setErrors(field ? { [field]: message } : { form: message });
    },
  });

  function requestOf(d: ColumnDraft) {
    const r = addColumnRequestFrom({ ...d, key: shownKey }, { ruleInputs: picked.inputs, columns });
    if (!r.ok) {
      setErrors(r.errors);
      return null;
    }
    return r.value;
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const body = requestOf(draft);
        if (body) {
          setErrors({});
          add.mutate(body);
        }
      }}
    >
      <DialogHeader>
        <DialogTitle>Add column</DialogTitle>
        <DialogDescription>New column in {table.name}. Its key can&apos;t be changed later.</DialogDescription>
      </DialogHeader>
      <Field label="Type" error={errors.type}>
        {/* Changing the type drops the settings of the old one. */}
        <TypePicker
          value={draft.type}
          onChange={(type) =>
            setDraft((d) => ({
              ...emptyDraft(), key: d.key, label: d.label, required: d.required, unique: d.unique && canBeUnique(type), type,
              options: type === "currency" ? { currency: "INR" } : {}, calc: canBeCalculated(type) ? d.calc : null,
            }))
          }
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Label" htmlFor="col-label" error={errors.label}>
          <Input id="col-label" autoFocus value={draft.label} onChange={(e) => patch({ label: e.target.value })} />
        </Field>
        <Field label="Key" htmlFor="col-key" error={errors.key}>
          <Input
            id="col-key"
            className="font-mono"
            value={shownKey}
            onChange={(e) => {
              setKeyEdited(true);
              patch({ key: e.target.value });
            }}
          />
        </Field>
      </div>
      {settings.includes("choices") && (
        <OptionsEditor choices={draft.options.choices ?? []} onChange={(choices) => patch({ options: { ...draft.options, choices } })} error={errors.choices} />
      )}
      {settings.includes("link") && (
        <LinkSettings
          tableId={table.id}
          linkTableId={draft.linkTableId}
          linkOnDelete={draft.linkOnDelete}
          onChange={(v) => patch(v)}
          errors={errors}
        />
      )}
      <RulesEditor settings={settings} rules={draft.rules} options={draft.options} onRules={(rules) => patch({ rules })} onOptions={(options) => patch({ options })} errors={errors} />
      {canBeCalculated(draft.type) && (
        <CalcSection
          value={calc}
          onChange={(c) => patch(c ? { calc: c, required: false, unique: false, defaultValue: undefined } : { calc: null })}
          picked={picked}
          columns={columns}
          errors={errors}
        />
      )}
      {/* A calculated column takes no required, unique or default value. */}
      {!calc && (
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <div className="flex items-center gap-2">
          <Checkbox id="col-required" checked={draft.required} onCheckedChange={(c) => patch({ required: c === true })} />
          <Label htmlFor="col-required" className="text-sm">
            Required
          </Label>
        </div>
        {canBeUnique(draft.type) && (
          <div className="flex items-center gap-2">
            <Checkbox id="col-unique" checked={draft.unique} onCheckedChange={(c) => patch({ unique: c === true })} />
            <Label htmlFor="col-unique" className="text-sm">
              Unique
            </Label>
          </div>
        )}
      </div>
      )}
      {(errors.required || errors.unique) && <p className="text-xs text-destructive">{errors.required ?? errors.unique}</p>}
      {!calc && hasDefaultValue(draft.type) && (
        <DefaultValue type={draft.type} options={draft.options} value={draft.defaultValue} onChange={(defaultValue) => patch({ defaultValue })} error={errors.defaultValue} />
      )}
      {errors.form && <p className="text-sm text-destructive">{errors.form}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={add.isPending}>
          Add column
        </Button>
      </DialogFooter>
    </form>
  );
}

function EditForm({ table, column, onDone }: { table: TableDTO; column: ColumnDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const isSelect = ADDABLE_TYPES.includes(column.type) && COLUMN_TYPE_SETTINGS[column.type].includes("choices");
  const stored = column.options.choices ?? [];
  const [label, setLabel] = React.useState(column.label);
  const [choices, setChoices] = React.useState<SelectOption[]>(stored);
  const [error, setError] = React.useState<{ title: string; field?: "choices" | "label" | "calc" } | null>(null);
  const { can } = useWorkspace();
  const calcable = canBeCalculated(column.type) && !column.isSystem;
  const [calc, setCalc] = React.useState<CalcDraft | null>(() => (column.calc ? { ...bindingDraftOf(column.calc), asOf: column.calc.asOf?.column ?? "" } : null));
  // false until the user edits the calc section: an untouched calc is the stored one, whatever the rule's inputs now are
  const [calcTouched, setCalcTouched] = React.useState(false);
  const [override, setOverride] = React.useState(column.calcHiddenOverride);
  const [calcErrors, setCalcErrors] = React.useState<Record<string, string>>({});
  const picked = usePickedRule(calc?.mode === "rule" ? calc.rule : "", calc?.pin ?? null);
  const columns = mappableColumns(table, column.key);
  // The override lifts the access cap of the column: it takes manage_access (and manage on the table, checked by the server).
  // While a stored calc is being removed it stays offered: granting it first is what lets a removal that would expose a hidden input through.
  const canOverride = calcable && can("manage_access") && (calc !== null || column.calc !== null || column.calcHiddenOverride);
  // whether the save changes or removes the calc (which ends an override); a draft that does not build counts as a change
  const decision = calcDecision({ calc, touched: calcTouched, stored: column.calc, failed: column.calcStatus === "failed", ctx: { ruleInputs: picked.inputs, columns } });
  const calcChanges = decision.changes;
  const overrideShown = overrideView(column.calcHiddenOverride, override, calcChanges, column.calc !== null);
  const unavailable = calcUnavailableReason(column);

  /** The calc part of the edit (empty when nothing changed), or null after showing the section's messages. */
  function calcPatch(): CalcRequest | null {
    const out: CalcRequest = {};
    if (!decision.ok) {
      setCalcErrors(decision.errors);
      return null;
    }
    // an unchanged spec on a failed column is sent again: the server re-runs the fill
    if (decision.send !== undefined) out.calc = decision.send;
    setCalcErrors({});
    if (canOverride && overrideShown.send !== undefined) out.calcHiddenOverride = overrideShown.send;
    return out;
  }

  const save = useMutation({
    mutationFn: async (calcBody: CalcRequest) => {
      if (label.trim() !== column.label) {
        try {
          await platform.patch<ColumnDTO>(`/v1/columns/${column.id}`, { label: label.trim() } satisfies UpdateColumnRequest);
        } catch (e) {
          throw Object.assign(e as object, { field: "label" });
        }
      }
      if (isSelect && JSON.stringify(choices) !== JSON.stringify(stored)) {
        try {
          await platform.put<ColumnDTO>(`/v1/columns/${column.id}/options`, { choices } satisfies SetColumnOptionsRequest);
        } catch (e) {
          throw Object.assign(e as object, { field: "choices" });
        }
      }
      // the override first, in its own PATCH (the server saves a calc before an override of the same request); a refusal stops the rest
      let applied = false;
      for (const body of calcRequests(calcBody, column.calc !== null)) {
        try {
          await platform.patch<ColumnDTO>(`/v1/columns/${column.id}`, body satisfies UpdateColumnRequest);
          if (body.calcHiddenOverride !== undefined) applied = true;
        } catch (e) {
          throw Object.assign(e as object, { field: "calc", overrideApplied: applied });
        }
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
      onDone();
    },
    onError: async (e) => {
      const inUse = optionsInUse(e);
      // Options that rows still hold come back into the list; the refusal changed nothing on the server.
      if (inUse.length > 0) setChoices((cur) => restoreChoices(cur, stored, inUse.map((v) => v.value)));
      const detail = inUse.map((v) => `${v.value} (${v.count})`).join(", ");
      const field = (e as { field?: "choices" | "label" | "calc" }).field;
      const overrideApplied = (e as { overrideApplied?: boolean }).overrideApplied === true;
      setError({ title: field === "calc" ? calcErrorText(e) + (overrideApplied ? " The override was already applied; the calculation was not changed." : "") : describeError(e).title + (detail ? `: ${detail}` : ""), field });
      // A label change may already have been saved before the options were refused.
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
    },
  });

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (label.trim() === "") return setError({ title: "Enter a label", field: "label" });
        if (isSelect) {
          const c = checkChoices(choices);
          if (!c.ok) return setError({ title: c.message, field: "choices" });
        }
        const calcBody = calcPatch();
        if (!calcBody) return setError(null);
        setError(null);
        save.mutate(calcBody);
      }}
    >
      <DialogHeader>
        <DialogTitle>Edit column</DialogTitle>
        <DialogDescription>
          {COLUMN_TYPES.get(column.type).label} column in {table.name}.
        </DialogDescription>
      </DialogHeader>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Label" htmlFor="col-label" error={error?.field === "label" ? error.title : undefined}>
          <Input id="col-label" autoFocus value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Field label="Key" htmlFor="col-key">
          <Input id="col-key" className="font-mono" value={column.key} disabled />
        </Field>
      </div>
      {isSelect && (
        <OptionsEditor choices={choices} onChange={setChoices} lockedValues={stored.map((c) => c.value)} error={error?.field === "choices" ? error.title : undefined} />
      )}
      {calcable && (
        <CalcSection
          value={calc}
          onChange={(c) => {
            setCalcTouched(true);
            setCalc(c);
          }}
          picked={picked}
          columns={columns}
          errors={{ ...calcErrors, calc: error?.field === "calc" ? error.title : undefined }}
          override={canOverride ? { ...overrideShown, onChange: setOverride } : undefined}
          unavailable={unavailable}
        />
      )}
      {column.calcStatus === "computing" && <p className="text-xs text-muted-foreground">Existing records are being filled in.</p>}
      {column.calcStatus === "failed" && <p className="text-xs text-destructive">Filling in existing records failed. Save again to retry.</p>}
      {error && !error.field && <p className="text-sm text-destructive">{error.title}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={save.isPending}>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
