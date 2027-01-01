"use client";

// The table's row checks: each one a rule or formula over the row that must hold. A failing `block` check refuses the
// save; a `warn` check saves and marks the row (the data grid shows it on the check's columns). All checks are saved
// together with `PATCH /v1/tables/:id {checks}`; the server checks keys, rules and the input mapping again.
import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ColumnDTO, RowCheck, TableDTO } from "@wb/types";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { checkDraftOf, checkIndexOf, emptyCheck, rowChecksFrom, type CheckDraft } from "@/components/rules/input-mapping.ts";
import { BindingFields, usePickedRule } from "@/components/rules/rule-picker";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { sectionTitleClass } from "@wb/ui/lib/typography";

type Card = CheckDraft & { uid: number };
let nextUid = 0;
/** Messages keyed by card index (as checked or refused) re-keyed by the uid of the card at that index. */
const byUid = (byIndex: Record<number, Record<string, string>>, uids: readonly number[]) =>
  Object.fromEntries(Object.entries(byIndex).flatMap(([i, e]) => (uids[Number(i)] === undefined ? [] : [[uids[Number(i)], e]])));
const cardsOf = (table: TableDTO): Card[] => (table.checks ?? []).map((c) => ({ ...checkDraftOf(c), uid: nextUid++ }));

export function ChecksTab({ table, canEdit }: { table: TableDTO; canEdit: boolean }) {
  // a saved change (here or elsewhere) reseeds the editor
  const stored = JSON.stringify(table.checks ?? []);
  return <ChecksEditor key={`${table.id}:${stored}`} table={table} canEdit={canEdit && table.archivedAt === null} />;
}

function ChecksEditor({ table, canEdit }: { table: TableDTO; canEdit: boolean }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [cards, setCards] = React.useState<Card[]>(() => cardsOf(table));
  // messages per card by its uid (the server and `rowChecksFrom` key them by index at submit), so removing a card drops its
  // messages instead of shifting them onto the next one
  const [errors, setErrors] = React.useState<Record<number, Record<string, string>>>({});
  const [formError, setFormError] = React.useState<string | null>(null);
  // the columns the editor is shown (the server leaves out the ones they can't see): a check's other keys are kept as they are
  const columns: ColumnDTO[] = table.columns.filter((c) => c.deletedAt === null);
  const plain = (cs: Card[]) => JSON.stringify(cs.map((c) => ({ ...c, uid: 0 })));
  const dirty = plain(cards) !== plain(cardsOf(table));

  const save = useMutation({
    mutationFn: (v: { checks: RowCheck[]; uids: number[] }) => platform.patch<TableDTO>(`/v1/tables/${table.id}`, { checks: v.checks }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
    },
    onError: (e, v) => {
      const d = describeError(e);
      // problems under `/checks/i` show on that check; the rest under the list
      const byCard: Record<number, Record<string, string>> = {};
      const rest: string[] = [];
      for (const p of d.problems ?? []) {
        const i = checkIndexOf(p.path);
        const uid = i === null ? undefined : v.uids[i];
        if (uid === undefined) rest.push(p.message);
        else byCard[uid] = { form: [byCard[uid]?.form, p.message].filter(Boolean).join(" ") };
      }
      setErrors(byCard);
      setFormError(rest.length ? rest.join(" ") : d.problems?.length ? null : d.title);
    },
  });

  function submit() {
    setFormError(null);
    const uids = cards.map((c) => c.uid);
    const r = rowChecksFrom(cards, columns);
    if (!r.ok) return setErrors(byUid(r.errors, uids));
    setErrors({});
    save.mutate({ checks: r.value, uids });
  }

  const update = (uid: number, c: Card) => setCards((cs) => cs.map((x) => (x.uid === uid ? c : x)));

  return (
    <div className="max-w-3xl space-y-4" data-testid="checks-tab">
      <p className="text-sm text-muted-foreground">
        Checks run on every save of a row. A blocking check refuses the save with its message; a warning saves the row and marks it on the columns you pick.
      </p>
      {cards.length === 0 ? <p className="text-sm text-muted-foreground" data-testid="checks-empty">This table has no checks.</p> : null}
      {cards.map((c) => (
        <CheckCard
          key={c.uid}
          card={c}
          columns={columns}
          errors={errors[c.uid] ?? {}}
          disabled={!canEdit || save.isPending}
          onChange={(n) => update(c.uid, n)}
          onRemove={() => {
            setCards((cs) => cs.filter((x) => x.uid !== c.uid));
            setErrors((es) => Object.fromEntries(Object.entries(es).filter(([uid]) => Number(uid) !== c.uid)));
          }}
        />
      ))}
      {formError ? <p role="alert" className="text-sm text-destructive" data-testid="checks-error">{formError}</p> : null}
      {canEdit ? (
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" data-testid="checks-add" onClick={() => setCards((cs) => [...cs, { ...emptyCheck(), uid: nextUid++ }])}>
            <PlusIcon aria-hidden /> Add a check
          </Button>
          <Button type="button" size="sm" data-testid="checks-save" disabled={!dirty || save.isPending} onClick={submit}>
            {save.isPending ? "Saving..." : "Save checks"}
          </Button>
          {dirty ? (
            <Button type="button" variant="ghost" size="sm" disabled={save.isPending} onClick={() => { setCards(cardsOf(table)); setErrors({}); setFormError(null); }}>
              Discard changes
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{table.archivedAt ? "This table is archived." : "Changing checks needs the Manage tables permission."}</p>
      )}
    </div>
  );
}

function CheckCard({
  card,
  columns,
  errors,
  disabled,
  onChange,
  onRemove,
}: {
  card: Card;
  columns: ColumnDTO[];
  errors: Record<string, string>;
  disabled: boolean;
  onChange: (c: Card) => void;
  onRemove: () => void;
}) {
  const b = card.binding;
  const picked = usePickedRule(b.mode === "rule" ? b.rule : "", b.pin);
  const id = `check-${card.uid}`;
  const patch = (p: Partial<CheckDraft>) => onChange({ ...card, ...p });
  return (
    <section className="space-y-3 rounded-md border p-3" data-testid="check-card" data-key={card.key}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Label" htmlFor={`${id}-label`} error={errors.label}>
          <Input id={`${id}-label`} data-testid="check-label" value={card.label} disabled={disabled} onChange={(e) => patch({ label: e.target.value })} />
        </Field>
        <Field label="Key" htmlFor={`${id}-key`} error={errors.key}>
          <Input id={`${id}-key`} data-testid="check-key" className="font-mono" value={card.key} disabled={disabled} spellCheck={false} onChange={(e) => patch({ key: e.target.value })} />
        </Field>
      </div>
      <div className="space-y-1">
        <h4 className={sectionTitleClass}>Must hold</h4>
        <BindingFields id={id} draft={b} onChange={(binding) => patch({ binding })} picked={picked} columns={columns} errors={errors} disabled={disabled} />
      </div>
      <div className="grid grid-cols-[10rem_minmax(0,1fr)] gap-3">
        <Field label="When it fails" htmlFor={`${id}-severity`}>
          <select
            id={`${id}-severity`}
            data-testid="check-severity"
            className={`${nativeSelectClass} w-full`}
            value={card.severity}
            disabled={disabled}
            onChange={(e) => patch({ severity: e.target.value === "warn" ? "warn" : "block" })}
          >
            <option value="block">Refuse the save</option>
            <option value="warn">Warn only</option>
          </select>
        </Field>
        <Field label="Message" htmlFor={`${id}-message`} error={errors.message}>
          <Input id={`${id}-message`} data-testid="check-message" value={card.message} disabled={disabled} onChange={(e) => patch({ message: e.target.value })} />
        </Field>
      </div>
      <fieldset className="space-y-1">
        <legend className="text-xs font-medium">Show it on</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {columns.map((col) => (
            <label key={col.key} className="flex items-center gap-1.5 text-sm">
              <Checkbox
                checked={card.columns.includes(col.key)}
                disabled={disabled}
                onCheckedChange={(v) => patch({ columns: v === true ? [...card.columns, col.key] : card.columns.filter((k) => k !== col.key) })}
              />
              {col.label}
            </label>
          ))}
        </div>
      </fieldset>
      {errors.form ? <p role="alert" className="text-xs text-destructive">{errors.form}</p> : null}
      {!disabled ? (
        <Button type="button" variant="ghost" size="sm" data-testid="check-remove" onClick={onRemove}>
          <Trash2Icon aria-hidden /> Remove
        </Button>
      ) : null}
    </section>
  );
}
