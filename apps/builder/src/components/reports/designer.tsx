"use client";

import * as React from "react";
import { Loader2Icon, SaveIcon } from "lucide-react";
import { toast } from "sonner";
import { FilterBuilder } from "@wb/core/table-grid";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { asPlatformError, describeError } from "@/lib/errors";
import { useReport, useSaveDefinition } from "@/lib/reports-api";
import type { ReportDefinition, ReportProblem } from "@/lib/reports-dto";
import { AccessPanel } from "./access-panel";
import { BuildPanel } from "./build-panel";
import { BuiltPanel } from "./built-panel";
import { PreviewPanel } from "./preview-panel";
import { SchedulePanel } from "./schedule-panel";
import { DimensionsPanel } from "./dimensions-panel";
import { filterColumns } from "./filter-columns";
import { JoinsPanel } from "./joins-panel";
import { MeasuresPanel } from "./measures-panel";
import { Panel, Problems } from "./panel";
import { definitionProblems, problemsAt } from "./definition-model";
import { SourcePanel } from "./source-panel";
import { heldReports, holdReport, openingDefinition, saveKind, saveStateText } from "./held";
import { SaveStatus } from "../shell/save-status";
import { statusLabel } from "./reports-list-model";
import { useTableMetas } from "./use-table-metas";
import { useWorkspace } from "@/lib/workspace";

/** The report designer (spec §10.1): source, linked tables, filters, dimensions and measures, saved with `PUT …/definition`. */
export function ReportDesigner({ reportId }: { reportId: string }) {
  const report = useReport(reportId);
  if (report.isPending)
    return (
      <div className="space-y-3 p-4">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-24 w-full" />
        ))}
      </div>
    );
  if (report.isError) return <p className="p-4 text-sm text-destructive">{describeError(report.error).title}</p>;
  return <DesignerBody key={report.data.id} report={report.data} />;
}

function DesignerBody({ report }: { report: NonNullable<ReturnType<typeof useReport>["data"]> }) {
  const { base } = useWorkspace();
  const save = useSaveDefinition(report.id);
  const [def, setDef] = React.useState<ReportDefinition>(() => openingDefinition(heldReports.get(report.id), report.definition));
  const [problems, setProblems] = React.useState<ReportProblem[]>([]);
  // the lock our saved definition was loaded or saved at
  const [heldLock, setHeldLock] = React.useState(report.lockVersion);
  const [saved, setSaved] = React.useState(report.definition);
  const dirty = def !== saved;
  // An unsaved edit survives leaving and coming back, and the browser asks before closing the tab on it.
  holdReport(report.id, saved, def);
  React.useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  // Follow the server's lock only while the server's definition is the one we hold (a schedule save moves the lock,
  // another session's save changes the definition): never a new lock with an old definition.
  const lockVersion = JSON.stringify(report.definition) === JSON.stringify(saved) ? report.lockVersion : heldLock;
  const { metas, loading } = useTableMetas(def);
  // what the published schema refuses, shown inline before the server has to say it
  const clientProblems = React.useMemo(() => definitionProblems(def), [def]);
  const allProblems = [...problems, ...clientProblems];
  const change = (next: ReportDefinition) => {
    setDef(next);
  };
  const doSave = () => {
    const sent = def;
    save.mutate(
      { definition: sent, lockVersion },
      {
        onSuccess: (res) => {
          setProblems(res.problems);
          setHeldLock(res.report.lockVersion);
          setSaved(sent);
          toast.success(res.problems.length ? "Saved with problems" : "Saved");
        },
        onError: (err) => {
          if (asPlatformError(err)?.code === "conflict") return void toast.error("Someone else changed this report. Reload to see their version.");
          const { title, problems: refused = [] } = describeError(err);
          setProblems(refused.map((p) => ({ ...p, code: p.code ?? "" })));
          toast.error(refused[0] ? `Not saved: ${refused[0].message}` : title);
        },
      },
    );
  };
  const sourceTable = metas.find((t) => t.key === def.source.table);

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Reports", href: `${base}/reports` }, { label: report.name }]}
        actions={
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="rounded-sm px-1.5 font-normal max-sm:sr-only" data-testid="report-status">{statusLabel(report.status)}</Badge>
            <SaveStatus id="report-save-state" data-testid="report-save-state" kind={saveKind({ saving: save.isPending, dirty, problems: clientProblems })}>
              {saveStateText({ saving: save.isPending, dirty, problems: clientProblems })}
            </SaveStatus>
            <Button size="sm" onClick={doSave} disabled={save.isPending || !dirty || clientProblems.length > 0} aria-label="Save" aria-describedby="report-save-state report-first-problem" data-testid="report-save">
              {save.isPending ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
              <span className="hidden sm:inline">Save</span>
            </Button>
          </div>
        }
      />
      <div className="mx-auto max-w-4xl space-y-4 p-4" data-testid="report-designer">
        {clientProblems.length > 0 && (
          <p id="report-first-problem" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="report-first-problem">
            Can&apos;t save yet: {clientProblems[0]!.message}
            {clientProblems[0]!.path ? ` (${clientProblems[0]!.path})` : ""}
          </p>
        )}
        <SourcePanel def={def} metas={metas} problems={problemsAt(allProblems, "source")} onChange={change} />
        <JoinsPanel def={def} metas={metas} problems={problemsAt(allProblems, "joins")} onChange={change} />
        <Panel title="3. Filters" hint="Only rows that match all of these are counted." testId="report-filters">
          {loading ? <p className="text-sm text-muted-foreground">Loading columns…</p> : <FilterBuilder tableId={sourceTable?.id ?? ""} columns={filterColumns(def, metas)} filters={def.filters} onChange={(filters) => change({ ...def, filters })} />}
          <Problems messages={problemsAt(allProblems, "filters")} />
        </Panel>
        <DimensionsPanel def={def} metas={metas} problems={allProblems} onChange={change} />
        <MeasuresPanel def={def} metas={metas} problems={allProblems} onChange={change} />
        <PreviewPanel reportId={report.id} def={def} disabled={def.measures.length === 0} />
        <SchedulePanel key={`${report.schedule}|${report.refreshOnChange}|${report.debounceSeconds}`} report={report} stateTime={def.source.kind === "state_time"} />
        <AccessPanel reportId={report.id} def={def} metas={metas} dirty={dirty} onDefinition={change} />
        <BuildPanel report={report} dirty={dirty} />
        <BuiltPanel reportId={report.id} def={report.definition} built={report.status === "ready"} />
      </div>
    </>
  );
}
