"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { asPlatformError, describeError } from "@/lib/errors";
import { useCreateReport } from "@/lib/reports-api";
import { useWorkspace } from "@/lib/workspace";
import { useWorkspaceTables } from "@/components/rules/table-pick";
import { emptyDefinition } from "./definition-model";
import { REPORT_KEY_RE } from "./definition-model";
import { suggestReportKey } from "./reports-list-model";

const KEY_HINT = "Lowercase letters, digits and _ (2 to 40 characters, start with a letter)";

/** New report: name, key and source table; the source kind and the rest are set in the designer. Opens the designer. */
export function CreateReportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { base } = useWorkspace();
  const router = useRouter();
  const create = useCreateReport();
  const { tables } = useWorkspaceTables(open);
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyTouched, setKeyTouched] = React.useState(false);
  const [table, setTable] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const shownKey = keyTouched ? key : name.trim() ? suggestReportKey(name) : "";
  const keyOk = REPORT_KEY_RE.test(shownKey);

  const reset = () => {
    setName("");
    setKey("");
    setKeyTouched(false);
    setTable("");
    setError(null);
  };
  const changeOpen = (o: boolean) => {
    if (!o) reset();
    onOpenChange(o);
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-sm" data-testid="report-create-dialog">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || !keyOk || !table) return;
            setError(null);
            create.mutate(
              { key: shownKey, name: name.trim(), definition: emptyDefinition(table) },
              {
                onSuccess: (report) => {
                  toast.success("Report created");
                  changeOpen(false);
                  router.push(`${base}/reports/${report.id}`);
                },
                onError: (err) => {
                  const code = asPlatformError(err)?.code;
                  setError(code === "duplicate_key" ? "A report with this key already exists" : code === "invalid_key" ? KEY_HINT : describeError(err).title);
                },
              },
            );
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>New report</DialogTitle>
            <DialogDescription>A report is a stored summary of a table: group it, measure it, then build it to read it fast.</DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor="report-name">
            <Input id="report-name" autoFocus placeholder="Vehicle utilisation" value={name} onChange={(e) => setName(e.target.value)} data-testid="report-create-name" />
          </Field>
          <Field label="Key" htmlFor="report-key" error={shownKey && !keyOk ? KEY_HINT : error}>
            <Input id="report-key" value={shownKey} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} data-testid="report-create-key" />
          </Field>
          <Field label="Source table" htmlFor="report-table">
            <Select value={table} onValueChange={setTable}>
              <SelectTrigger id="report-table" className="w-full" data-testid="report-create-table">
                <SelectValue placeholder="Choose a table" />
              </SelectTrigger>
              <SelectContent>
                {tables.map((t) => (
                  <SelectItem key={t.id} value={t.key}>{t.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={create.isPending || !name.trim() || !keyOk || !table} data-testid="report-create-submit">
              {create.isPending && <Loader2Icon className="animate-spin" />}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
