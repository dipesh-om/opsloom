"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import { RULE_KEY_RE, type RuleKind } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { asPlatformError, describeError } from "@/lib/errors";
import { useCreateRule } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { kindLabel, RULE_KINDS, suggestRuleKey } from "./rules-list-model";

/** New rule: name, key and kind (the kind is fixed after create). Opens the rule on success. Needs `manage_rules`. */
export function CreateRuleDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { base } = useWorkspace();
  const router = useRouter();
  const create = useCreateRule();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyTouched, setKeyTouched] = React.useState(false);
  const [kind, setKind] = React.useState<RuleKind>("expression");
  const [error, setError] = React.useState<string | null>(null);
  const shownKey = keyTouched ? key : name.trim() ? suggestRuleKey(name) : "";
  const keyOk = RULE_KEY_RE.test(shownKey);
  const keyErr = shownKey && !keyOk ? "Lowercase letters, digits and _ (2 to 41 characters, start with a letter)" : error;

  const reset = () => {
    setName("");
    setKey("");
    setKeyTouched(false);
    setKind("expression");
    setError(null);
  };
  const changeOpen = (o: boolean) => {
    if (!o) reset();
    onOpenChange(o);
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-sm" data-testid="rule-create-dialog">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || !keyOk) return;
            setError(null);
            create.mutate(
              { key: shownKey, name: name.trim(), kind },
              {
                onSuccess: (detail) => {
                  toast.success("Rule created");
                  changeOpen(false);
                  router.push(`${base}/rules/${detail.rule.id}`);
                },
                onError: (err) => {
                  const code = asPlatformError(err)?.code;
                  setError(code === "duplicate_key" ? "A rule with this key already exists" : code === "invalid_key" ? "Lowercase letters, digits and _ (2 to 41 characters, start with a letter)" : describeError(err).title);
                },
              },
            );
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>New rule</DialogTitle>
            <DialogDescription>A rule turns inputs into a value. Columns, checks, syncs and workflows can call it once published.</DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor="rule-name">
            <Input id="rule-name" autoFocus placeholder="Late fee" value={name} onChange={(e) => setName(e.target.value)} data-testid="rule-create-name" />
          </Field>
          <Field label="Key" htmlFor="rule-key" error={keyErr}>
            <Input id="rule-key" value={shownKey} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} data-testid="rule-create-key" />
          </Field>
          <Field label="Kind" htmlFor="rule-kind">
            <Select value={kind} onValueChange={(v) => setKind(v as RuleKind)}>
              <SelectTrigger id="rule-kind" className="w-full" data-testid="rule-create-kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RULE_KINDS.map((k) => (
                  <SelectItem key={k} value={k}>{kindLabel(k)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={create.isPending || !name.trim() || !keyOk} data-testid="rule-create-submit">
              {create.isPending && <Loader2Icon className="animate-spin" />}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
