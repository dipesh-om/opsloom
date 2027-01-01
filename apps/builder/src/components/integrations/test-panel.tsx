"use client";

// Test console for one saved operation: an inputs form generated from the declared inputs, then
// `POST /v1/integrations/execute` with `test: true`. The answer shows status, duration, the (server-masked) URL, the
// mapped output and the raw response. The server scrubs credentials from everything it returns; this panel never
// holds or echoes the connector secret, and shows every value as text.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon, FlaskConicalIcon, Loader2Icon, PlayIcon } from "lucide-react";
import type { ConnectorDTO, ExecuteRequest, ExecuteResult, IntegrationOperation } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Switch } from "@wb/ui/components/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { Textarea } from "@wb/ui/components/textarea";
import { cleanText } from "@/components/connections/config-form";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import type { RunBusy } from "./busy";
import { durationText, parseTestInput } from "./model";
import { refusalLines } from "./refusal";
import { JsonBlock, OkBadge } from "./shared";

type Answer = { kind: "result"; result: ExecuteResult } | { kind: "refused"; text: string; lines: string[] };

/**
 * `settingsDirty`: the connector settings have unsaved edits (a test uses the saved connector). `dirty`: the operation
 * has unsaved or invalid edits, so a test would run something else than what is on screen; the button is blocked until
 * it is saved. `rev` identifies what was tested (the saved operation and connector): an answer
 * for another one is dropped.
 */
export function TestPanel({ connector, operation, dirty, settingsDirty, rev, busy, run, canTest }: {
  connector: ConnectorDTO;
  operation: IntegrationOperation;
  dirty: boolean;
  settingsDirty: boolean;
  rev: string;
  busy: string | null;
  run: RunBusy;
  canTest: boolean;
}) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const inputs = operation.inputs;
  const [texts, setTexts] = React.useState<Record<string, string | boolean>>({});
  const [answer, setAnswer] = React.useState<{ a: Answer; rev: string } | null>(null);
  const [tab, setTab] = React.useState("output");
  const shown = answer && answer.rev === rev ? answer.a : null;

  const parsed = inputs.map((i) => ({ input: i, ...parseTestInput(i, texts[i.key]) }));
  const missing = parsed.filter((p) => p.input.required && p.value === undefined && !p.error);
  const invalid = parsed.filter((p) => p.error);
  const blocked = !canTest || dirty || settingsDirty || busy !== null || missing.length > 0 || invalid.length > 0;

  async function runTest() {
    if (blocked) return;
    const body: Record<string, unknown> = {};
    for (const p of parsed) if (p.value !== undefined) body[p.input.key] = p.value;
    const request: ExecuteRequest = { workspace_id: wsId, operation: `${connector.key}.${operation.key}`, inputs: body, test: true };
    const ticket = rev;
    await run("test", async () => {
      try {
        const result = await platform.post<ExecuteResult>("/v1/integrations/execute", request);
        setAnswer({ a: { kind: "result", result }, rev: ticket });
        setTab(result.ok ? "output" : "raw");
      } catch (e) {
        setAnswer({ a: { kind: "refused", text: describeError(e).title, lines: refusalLines(e) }, rev: ticket });
      } finally {
        void queryClient.invalidateQueries({ queryKey: qk.connectorCalls(connector.id) });
      }
    });
  }

  const result = shown?.kind === "result" ? shown.result : null;
  const raw = result?.raw;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="test-panel">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
        <FlaskConicalIcon className="size-4 text-muted-foreground" />
        <span className="text-sm font-semibold">Test</span>
        <code className="truncate text-xs text-muted-foreground">{connector.key}.{operation.key}</code>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {(dirty || settingsDirty) && (
          <p data-testid="test-save-first" className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
            {dirty ? "Save first: tests run the saved operation." : "Save first: the connector settings have unsaved changes."}
          </p>
        )}
        {!canTest && <p className="text-xs text-muted-foreground">Testing needs the Manage integrations permission.</p>}
        {inputs.length === 0 ? (
          <p className="text-xs text-muted-foreground">This operation declares no inputs.</p>
        ) : (
          <div className="space-y-2">
            {parsed.map(({ input, error }) => {
              const id = `test-${input.key}`;
              const text = typeof texts[input.key] === "string" ? (texts[input.key] as string) : "";
              const set = (v: string | boolean) => setTexts((t) => ({ ...t, [input.key]: v }));
              const label = (
                <>
                  {input.label || input.key}
                  <span className="ml-1 font-mono text-[10px] font-normal text-muted-foreground/70">{input.type}</span>
                </>
              );
              return (
                <Field key={input.key} label={label} htmlFor={id} required={input.required} error={error}>
                  {input.type === "boolean" ? (
                    <Switch id={id} checked={texts[input.key] === true} onCheckedChange={set} />
                  ) : input.type === "object" || input.type === "array" || input.type === "any" ? (
                    <Textarea id={id} rows={2} spellCheck={false} className="min-h-0 font-mono text-xs md:text-xs" placeholder={input.type === "array" ? "[]" : input.type === "object" ? "{}" : "JSON or text"} value={text} onChange={(e) => set(e.target.value)} />
                  ) : (
                    <Input
                      id={id}
                      autoComplete="off"
                      inputMode={input.type === "number" ? "decimal" : undefined}
                      value={text}
                      onChange={(e) => set(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void runTest();
                      }}
                    />
                  )}
                </Field>
              );
            })}
          </div>
        )}
        <Button size="sm" className="w-full" disabled={blocked} onClick={() => void runTest()} data-testid="run-test">
          {busy === "test" ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
          Run test
        </Button>
        {missing.length > 0 && <p className="-mt-1 text-center text-[11px] text-muted-foreground">Fill the required inputs.</p>}

        {shown?.kind === "refused" && (
          <p role="alert" data-testid="test-refused" className="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
            {shown.text}
            {shown.lines.map((l, n) => (
              <span key={n} className="mt-0.5 block font-mono text-[11px]">{l}</span>
            ))}
          </p>
        )}
        {result && (
          <div className="space-y-2 border-t pt-3" data-testid="test-result">
            <div className="flex flex-wrap items-center gap-2">
              <OkBadge ok={result.ok} />
              {result.status !== null && (
                <span data-testid="test-status" className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs tabular-nums" title="Upstream HTTP status">
                  {result.status}
                </span>
              )}
              <span className="text-xs text-muted-foreground tabular-nums">{durationText(raw?.duration_ms)}</span>
            </div>
            {raw && (
              <code className="block truncate font-mono text-[11px] text-muted-foreground" title={cleanText(raw.url, 500)} data-testid="test-url">
                {cleanText(raw.url, 500)}
              </code>
            )}
            {result.error && (
              <p className="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-xs text-destructive" data-testid="test-error">
                {cleanText(result.error, 500)}
              </p>
            )}
            <Tabs value={tab} onValueChange={setTab} className="gap-1.5">
              <TabsList className="h-7">
                <TabsTrigger value="output" className="px-2 text-xs">Mapped output</TabsTrigger>
                <TabsTrigger value="raw" className="px-2 text-xs" disabled={!raw}>Raw body</TabsTrigger>
                <TabsTrigger value="headers" className="px-2 text-xs" disabled={!raw}>Headers</TabsTrigger>
              </TabsList>
              <TabsContent value="output">
                <JsonBlock value={result.output ?? undefined} empty="No output" testId="test-output" />
              </TabsContent>
              <TabsContent value="raw">
                <JsonBlock value={raw?.body} empty="Empty body" testId="test-raw" />
              </TabsContent>
              <TabsContent value="headers">
                <JsonBlock value={raw?.headers} testId="test-headers" />
              </TabsContent>
            </Tabs>
            <p className="font-mono text-[10px] text-muted-foreground">call {result.call_id}</p>
          </div>
        )}
      </div>
    </div>
  );
}
