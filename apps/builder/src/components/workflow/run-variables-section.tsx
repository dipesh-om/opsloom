"use client";

import * as React from "react";
import type { TypeSchema } from "@wb/types";
import { SchemaEditor } from "../functions/schema-editor";
import { schemaFromFields } from "../functions/schema-fields";
import { useBuilder } from "./context";
import { RenameRunVariable } from "./rename-run-variable";
import { runVariablesBody } from "./run-variables";
import { SaveHint, useGraphWrite } from "./transition-inspector/shared";
import { useSaveChannel, useUnsavedFlag } from "./transition-inspector/use-serial-save";

const EMPTY: TypeSchema = schemaFromFields([]);

/**
 * The run variables this version declares (`PATCH /v1/workflow-versions/:id {runVariablesSchema}`): values a run carries
 * between steps. Mappings and checks offer the declared fields; an input mapping or write-back into a run path that
 * is declared is checked against it. A row that is not valid yet is held back and flagged, like the input schema.
 */
export function RunVariablesSection() {
  const b = useBuilder();
  const w = useGraphWrite();
  const v = b.graph.version;
  const { channel, snapshot } = useSaveChannel<TypeSchema>(`runvars:${v.id}`, {
    save: async (schema) => {
      await w.platform.patch(`/v1/workflow-versions/${v.id}`, { runVariablesSchema: runVariablesBody(schema) });
      await w.saved();
    },
    onError: w.onFailure,
  });
  const [invalid, setInvalid] = React.useState(false);
  useUnsavedFlag(`runvars:${v.id}`, invalid);
  return (
    <section className="space-y-1" data-testid="run-variables">
      <p className="text-xs text-muted-foreground">Values a run carries between steps. Declare one here to pick it from a list in mappings and checks.</p>
      <SchemaEditor label="Run variables" value={channel.pendingValue() ?? v.runVariablesSchema ?? EMPTY} editable={b.editable} onChange={(schema) => channel.push(schema)} onInvalid={setInvalid} />
      {invalid && <p className="text-xs text-warning-foreground">Fix the highlighted fields to save these run variables.</p>}
      {snapshot.status !== "idle" && (
        <div data-testid="run-variables-status">
          <SaveHint snapshot={snapshot} />
        </div>
      )}
      <RenameRunVariable versionId={v.id} names={Object.keys(v.runVariablesSchema?.properties ?? {})} held={invalid || channel.pendingValue() !== undefined || snapshot.status === "saving"} />
    </section>
  );
}
