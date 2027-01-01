"use client";

// Picks a rule by key and whether its consumer follows the version in force or pins one (a calculated column, a row
// check; Task 60 reuses it in syncs, the transition inspector and the form builder). `usePickedRule` gives the declared
// inputs of the version that would run today, for the input mapping. `BindingFields` is the whole "rule or formula"
// block: the picker or the formula text, then the input mapping.
import type { RuleDTO, RuleInputMapping, RuleVersionDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Label } from "@wb/ui/components/label";
import { Textarea } from "@wb/ui/components/textarea";
import { useRule, useRules } from "@/lib/rules-api";
import { InputMapping } from "./input-mapping.tsx";
import { bindingRows, formulaExpr, typeText, type BindingDraft, type MappingColumn } from "./input-mapping.ts";
import { choiceProblem, ruleChoices } from "./rule-call.ts";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const SELECT = "h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-60";

/** The rule named `ruleKey`, its published versions (newest first) and the one a consumer with `pin` runs today. */
export function usePickedRule(ruleKey: string, pin: number | null) {
  const rules = useRules();
  const list: RuleDTO[] = Array.isArray(rules.data) ? rules.data : [];
  const rule = ruleKey ? list.find((r) => r.key === ruleKey) : undefined;
  const detail = useRule(rule?.id);
  const versions: RuleVersionDTO[] = (Array.isArray(detail.data?.versions) ? detail.data.versions : []).filter((v) => v.status === "published" && v.versionNo !== null);
  const wanted = pin ?? rule?.inForce?.versionNo ?? rule?.latest?.versionNo ?? null;
  const version = versions.find((v) => v.versionNo === wanted) ?? null;
  return { rules, list, rule, detail, versions, version, inputs: version?.inputs ?? null };
}

export type PickedRule = ReturnType<typeof usePickedRule>;

export function RulePicker({
  id,
  picked,
  rule,
  pin,
  onChange,
  disabled,
  error,
  codeRules = true,
}: {
  id: string;
  picked: PickedRule;
  rule: string;
  pin: number | null;
  onChange: (v: { rule: string; pin: number | null }) => void;
  disabled?: boolean;
  error?: string;
  /** false where the consumer can't run a code rule (inside an expression, a sync or transition transform): they are not offered. */
  codeRules?: boolean;
}) {
  const { list, rule: current, versions, version, rules } = picked;
  // an archived rule (or a code rule where none can run) stays listed only while it is the one picked
  const choices = ruleChoices(list, rule, { codeRules });
  const refused = choiceProblem(current, { codeRules });
  return (
    <div className="grid grid-cols-2 gap-3" data-testid="rule-picker">
      <div className="space-y-1">
        <Label htmlFor={`${id}-rule`} className="text-xs">Rule</Label>
        <select id={`${id}-rule`} data-testid="rule-picker-rule" className={SELECT} value={rule} disabled={disabled} onChange={(e) => onChange({ rule: e.target.value, pin: null })}>
          <option value="">Choose...</option>
          {rule && !current && rules.isSuccess ? <option value={rule}>{rule} (not found)</option> : null}
          {choices.map((r) => (
            <option key={r.id} value={r.key}>
              {r.name} ({r.key}){r.archivedAt ? ", archived" : ""}
            </option>
          ))}
        </select>
        {rules.isError ? <p className="text-xs text-destructive">Rules could not be loaded.</p> : null}
        {error ?? refused ? <p role="alert" className="text-xs text-destructive">{error ?? refused}</p> : null}
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-pin`} className="text-xs">Version</Label>
        <select
          id={`${id}-pin`}
          data-testid="rule-picker-pin"
          className={SELECT}
          value={pin === null ? "" : String(pin)}
          disabled={disabled || !current}
          onChange={(e) => onChange({ rule, pin: e.target.value === "" ? null : Number(e.target.value) })}
        >
          <option value="">Follow the version in force{current?.inForce ? ` (now v${current.inForce.versionNo})` : ""}</option>
          {pin !== null && !versions.some((v) => v.versionNo === pin) ? <option value={String(pin)}>Pin v{pin}</option> : null}
          {versions.map((v) => (
            <option key={v.id} value={String(v.versionNo)}>
              Pin v{v.versionNo}{v.effectiveFrom ? `, from ${v.effectiveFrom}` : ""}
            </option>
          ))}
        </select>
        {current && !current.inForce && pin === null ? <p className="text-xs text-muted-foreground" data-testid="rule-picker-not-in-force">No version is in force today: following the rule needs one in force, so publish one that applies today or pin a version.</p> : null}
        {version ? <p className="text-xs text-muted-foreground" data-testid="rule-picker-output">Gives {typeText(version.output.type)}.</p> : null}
      </div>
    </div>
  );
}

function ruleEmptyText(rule: string, picked: PickedRule): string {
  if (!rule) return "Pick a rule first.";
  if (picked.version) return "This rule has no inputs.";
  if (picked.rules.isPending || (picked.rule && picked.detail.isPending)) return "Loading the rule's inputs...";
  return "The rule has no published version to map yet; the server checks the mapping on save.";
}

/** Rule or formula, then the input mapping. `picked` is `usePickedRule(draft.rule, draft.pin)` of the parent (which also needs the inputs to save). */
export function BindingFields<D extends BindingDraft>({
  id,
  draft,
  onChange,
  picked,
  columns,
  errors = {},
  disabled,
}: {
  id: string;
  draft: D;
  onChange: (d: D) => void;
  picked: PickedRule;
  columns: readonly MappingColumn[];
  /** Messages by field: `rule`, `formula`, `inputs`. */
  errors?: Record<string, string | undefined>;
  disabled?: boolean;
}) {
  const rows = bindingRows(draft, picked.inputs, columns);
  const parsed = draft.mode === "formula" ? formulaExpr(draft) : null;
  const setMapping = (mapping: RuleInputMapping) => onChange({ ...draft, mapping });
  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label="Calculated by" className="flex gap-1">
        {(["rule", "formula"] as const).map((m) => (
          <Button
            key={m}
            type="button"
            size="sm"
            role="radio"
            aria-checked={draft.mode === m}
            variant={draft.mode === m ? "secondary" : "ghost"}
            disabled={disabled}
            data-testid={`binding-mode-${m}`}
            onClick={() => draft.mode !== m && onChange({ ...draft, mode: m, mapping: {} })}
          >
            {m === "rule" ? "A rule" : "A formula"}
          </Button>
        ))}
      </div>
      {draft.mode === "rule" ? (
        <RulePicker id={id} picked={picked} rule={draft.rule} pin={draft.pin} disabled={disabled} error={errors.rule} onChange={(v) => onChange({ ...draft, ...v, mapping: v.rule === draft.rule ? draft.mapping : {} })} />
      ) : (
        <div className="space-y-1">
          <Label htmlFor={`${id}-formula`} className="text-xs">Formula</Label>
          <Textarea
            id={`${id}-formula`}
            data-testid="binding-formula"
            className="min-h-16 font-mono text-sm"
            value={draft.formula}
            disabled={disabled}
            spellCheck={false}
            placeholder="(km + 15) * 5"
            onChange={(e) => onChange({ ...draft, formula: e.target.value })}
          />
          {errors.formula || (parsed && !parsed.ok) ? (
            <p role="alert" className="text-xs text-destructive">{errors.formula ?? (parsed && !parsed.ok ? parsed.message : "")}</p>
          ) : (
            <p className="text-xs text-muted-foreground">Names are read from the columns of the row; map a name to another column or a value below.</p>
          )}
        </div>
      )}
      <div className="space-y-1">
        <h4 className={sectionTitleClass}>Inputs</h4>
        <InputMapping
          id={`${id}-in`}
          rows={rows}
          columns={columns}
          disabled={disabled}
          error={errors.inputs}
          emptyText={draft.mode === "formula" ? "The formula reads no columns." : ruleEmptyText(draft.rule, picked)}
          onChange={(input, source) => {
            const next = { ...draft.mapping };
            if (source) next[input] = source;
            else delete next[input];
            setMapping(next);
          }}
        />
      </div>
    </div>
  );
}
