"use client";

import * as React from "react";
import Link from "next/link";
import type { EmitOn, NamedCheck } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { describeError } from "@/lib/errors";
import { StartChecksPanel } from "../tables/start-checks-panel";
import { useBuilder, type WorkflowTab } from "./context";
import { EmitterList } from "./emitter-list";
import { InvokersPanel } from "./invokers-panel";
import { failText, isRefusal } from "./fail-text";
import { SaveHint, useGraphWrite } from "./transition-inspector/shared";
import { useSaveChannel } from "./transition-inspector/use-serial-save";
import { RunVariablesSection } from "./run-variables-section";
import { WorkflowAccessPanel } from "./workflow-access";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/**
 * The workflow inspector (nothing selected on the canvas): what the workflow is, its start checks when it is
 * standalone and its run-end emitters (Workflow tab), its initiators (Initiators tab) and its Access panel. The tab is
 * kept in the builder context so a link elsewhere (the state inspector's signal prompt) can open Initiators.
 */
const RUN_HOOKS: EmitOn[] = ["run_completed", "run_failed"];

export function WorkflowInspector() {
  const b = useBuilder();
  const wf = b.graph.workflow;
  const tab = b.workflowTab;
  const setTab = (t: string) => b.setWorkflowTab(t as WorkflowTab);
  return (
    <div className="space-y-3" data-testid="workflow-inspector">
      <div>
        <h2 className="font-medium">{wf.name}</h2>
        <p className="text-xs text-muted-foreground">
          <code className="font-mono">{wf.key}</code> · {wf.tableId ? "Bound to a table" : "Standalone workflow"} · v{b.graph.version.version} {b.graph.version.status}
        </p>
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="w-full justify-start">
          <TabsTrigger value="Workflow" className="text-xs">
            Workflow
          </TabsTrigger>
          <TabsTrigger value="Initiators" className="text-xs">
            Initiators
          </TabsTrigger>
          <TabsTrigger value="Access" className="text-xs">
            Access
          </TabsTrigger>
        </TabsList>
        {/* Both stay mounted: an unsaved start-check draft lives in its panel. */}
        <TabsContent value="Workflow" forceMount className="space-y-4 pt-3 data-[state=inactive]:hidden">
          {wf.description && <p className="text-xs text-muted-foreground">{wf.description}</p>}
          {wf.tableId ? (
            <p className="text-xs text-muted-foreground" data-testid="bound-note">
              Start rules and start checks of a workflow bound to a table are set on the table&apos;s{" "}
              <Link className="text-primary underline underline-offset-2" href={`${b.base}/tables/${wf.tableId}?tab=workflows`}>
                Workflows tab
              </Link>
              .
            </p>
          ) : (
            <StandaloneStartChecks />
          )}
          <RunVariablesSection />
          <section className="space-y-2" data-testid="workflow-emitters">
            <h3 className={sectionTitleClass}>When the run ends</h3>
            <EmitterList scope={`workflow:${b.graph.version.id}:run`} on={RUN_HOOKS} intro="Emitters run in the same transaction as the run's last move: publish an event, call another workflow's initiator, POST a webhook, notify people, create or update rows or call a connector." />
          </section>
        </TabsContent>
        <TabsContent value="Initiators" forceMount className="pt-3 data-[state=inactive]:hidden">
          <InvokersPanel active={tab === "Initiators"} />
        </TabsContent>
        <TabsContent value="Access" forceMount className="pt-3 data-[state=inactive]:hidden">
          <WorkflowAccessPanel />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/**
 * Start checks of a standalone workflow (Task 9b's `StartChecksPanel` with no table): checked before every start
 * (manual, invoker), saved on the draft version with `PATCH /v1/workflow-versions/:id {startChecks}`. A published
 * version shows them read-only. Saving goes through one channel per version (last edit wins). This inspector stays
 * mounted while a state or transition is selected (see builder.tsx), so a draft the panel holds back (an invalid row,
 * a failed save) is never lost to a selection change. The panel is reseeded from the server only when a different
 * server value arrives while nothing is being edited, saved or held back.
 */
function StandaloneStartChecks() {
  const b = useBuilder();
  const w = useGraphWrite();
  const v = b.graph.version;
  const [problems, setProblems] = React.useState<{ path: string; message: string }[]>([]);
  const [valid, setValid] = React.useState(true);
  const { channel, snapshot } = useSaveChannel<NamedCheck[]>(`startchecks:${v.id}`, {
    save: async (startChecks) => {
      await w.platform.patch(`/v1/workflow-versions/${v.id}`, { startChecks });
      await w.saved();
      setProblems([]);
    },
    onError: (e) => {
      w.onFailure(e);
      const d = describeError(e);
      setProblems((d.problems ?? []).map((p) => ({ path: p.path, message: p.message })));
    },
    delayMs: 600,
  });
  const server = JSON.stringify(v.startChecks ?? []);
  const [seed, setSeed] = React.useState<{ n: number; checks: NamedCheck[] }>(() => ({ n: 0, checks: channel.pendingValue() ?? v.startChecks ?? [] }));
  // What the panel holds now (the last valid list it reported), to tell a newer server value from our own save.
  const held = React.useRef(JSON.stringify(seed.checks));
  const busy = snapshot.status === "saving" || snapshot.status === "error" || !valid;
  React.useEffect(() => {
    if (busy || server === held.current) return;
    held.current = server;
    setSeed((s) => ({ n: s.n + 1, checks: JSON.parse(server) as NamedCheck[] }));
  }, [busy, server]);
  // Unsaved work (an invalid row, a refused or failed save, a save still waiting): the browser asks before leaving.
  React.useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
  return (
    <div className="space-y-2" data-testid="standalone-start-checks">
      <StartChecksPanel
        key={`${v.id}:${seed.n}`}
        value={seed.checks}
        onChange={(c) => {
          held.current = JSON.stringify(c);
          channel.push(c);
        }}
        onValidity={setValid}
        table={null}
        inputSchema={v.inputSchema}
        disabled={!b.editable}
        problems={problems}
      />
      {!valid ? (
        <p role="alert" data-testid="start-checks-not-saved" className="text-xs text-destructive">
          Not saved: fix the highlighted checks. Leaving loses this edit.
        </p>
      ) : snapshot.status === "error" ? (
        <p role="alert" data-testid="start-checks-not-saved" className="text-xs text-destructive">
          Not saved: {failText(snapshot.error)}. Fix it or leaving loses this edit.
          {!isRefusal(snapshot.error) && (
            <Button size="xs" variant="outline" className="ml-2" onClick={() => channel.push(JSON.parse(held.current) as NamedCheck[])}>
              Retry
            </Button>
          )}
        </p>
      ) : (
        <SaveHint snapshot={snapshot} />
      )}
      {!b.editable && <p className="text-xs text-muted-foreground">Read-only. Create a new draft to edit.</p>}
    </div>
  );
}
