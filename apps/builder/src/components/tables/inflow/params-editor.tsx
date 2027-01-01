"use client";

import * as React from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { PaginationKind } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Textarea } from "@wb/ui/components/textarea";
import { newRowUid, PAGINATION_KINDS, restFormFrom, restParamsFrom, type RestForm, type SyncDraft } from "@/components/inflow/sync-form";

const DEFAULT = "__default__";
const KIND_LABEL: Record<PaginationKind, string> = { page: "Page number", offset: "Offset", cursor: "Cursor", link_header: "Link header", none: "None (one request)" };

/**
 * The sync's request parameters. A `rest` connection has a form (path, method, records path, page size, pagination, query
 * templates: track E's `RestSyncParams`); every other connector, and REST params the form cannot show as they are, use a
 * JSON editor. The manifest's `configSchema` describes the connection (edited on the Connections page), not these.
 * Keys the form does not edit (a request `body`) are kept exactly as they were.
 */
export function ParamsEditor({ draft, setDraft, connectorKey, disabled, attempted, error }: { draft: SyncDraft; setDraft: (fn: (d: SyncDraft) => SyncDraft) => void; connectorKey: string | undefined; disabled: boolean; attempted: boolean; error?: string }) {
  // Memoised so the query rows keep their uids until the first edit stores the form in the draft.
  const fallback = React.useMemo(() => restFormFrom(draft.params), [draft.params]);
  const form = connectorKey === "rest" && draft.paramsText === null ? (draft.restForm ?? fallback) : null;
  if (!form) {
    const text = draft.paramsText ?? JSON.stringify(draft.params, null, 2);
    return (
      <Field label="Params (JSON)" htmlFor="sync-params-json" error={error} help={connectorKey === "rest" ? "These params use options the form does not cover, so they are edited as JSON." : "Parameters for the chosen stream, as a JSON object."}>
        <Textarea id="sync-params-json" className="font-mono" rows={5} value={text} disabled={disabled} onChange={(e) => setDraft((d) => ({ ...d, paramsText: e.target.value }))} />
      </Field>
    );
  }
  const built = restParamsFrom(form, draft.params);
  const errs = built.ok ? {} : built.errors;
  const show = (k: string, value: string) => (attempted || value.trim() !== "" ? errs[k] : undefined);
  const set = (p: Partial<RestForm>) => setDraft((d) => ({ ...d, restForm: { ...(d.restForm ?? fallback ?? form), ...p } }));
  const setQuery = (fn: (rows: RestForm["query"]) => RestForm["query"]) => setDraft((d) => {
    const cur = d.restForm ?? fallback ?? form;
    return { ...d, restForm: { ...cur, query: fn(cur.query) } };
  });
  const kind = form.paginationKind;
  return (
    <div className="space-y-3" data-testid="rest-params">
      <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
        <Field label="Request path" htmlFor="rest-path" required error={show("path", form.path) ?? (attempted ? error : undefined)} help="Appended to the connection's base URL, e.g. /v1/vendors">
          <Input id="rest-path" aria-label="Request path" className="font-mono" placeholder="/items" value={form.path} disabled={disabled} onChange={(e) => set({ path: e.target.value })} />
        </Field>
        <Field label="Method">
          <Select value={form.method === "" ? DEFAULT : form.method} disabled={disabled} onValueChange={(v) => set({ method: v === DEFAULT ? "" : (v as "GET" | "POST") })}>
            <SelectTrigger className="w-full" aria-label="Method">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>Default (GET)</SelectItem>
              <SelectItem value="GET">GET</SelectItem>
              <SelectItem value="POST">POST</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Records path" htmlFor="rest-record-path" error={show("recordPath", form.recordPath)} help='Where the record list sits in the response, e.g. $.data. Empty: the response itself.'>
          <Input id="rest-record-path" aria-label="Records path" className="font-mono" placeholder="$.data" value={form.recordPath} disabled={disabled} onChange={(e) => set({ recordPath: e.target.value })} />
        </Field>
        <Field label="Page size" htmlFor="rest-page-size" error={show("pageSize", form.pageSize)} help="1 to 1000. Empty: 100.">
          <Input id="rest-page-size" inputMode="numeric" value={form.pageSize} disabled={disabled} onChange={(e) => set({ pageSize: e.target.value })} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Pagination">
          <Select value={kind === "" ? DEFAULT : kind} disabled={disabled} onValueChange={(v) => set({ paginationKind: v === DEFAULT ? "" : (v as PaginationKind) })}>
            <SelectTrigger className="w-full" aria-label="Pagination">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>Connector default</SelectItem>
              {PAGINATION_KINDS.map((k) => (
                <SelectItem key={k} value={k}>
                  {KIND_LABEL[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {(kind === "page" || kind === "offset" || kind === "cursor") && (
          <>
            <Field label={kind === "cursor" ? "Cursor parameter" : kind === "offset" ? "Offset parameter" : "Page parameter"} htmlFor="rest-page-param">
              <Input id="rest-page-param" className="font-mono" value={form.paginationParam} disabled={disabled} onChange={(e) => set({ paginationParam: e.target.value })} />
            </Field>
            <Field label="Page size parameter" htmlFor="rest-size-param">
              <Input id="rest-size-param" className="font-mono" value={form.sizeParam} disabled={disabled} onChange={(e) => set({ sizeParam: e.target.value })} />
            </Field>
          </>
        )}
        {kind === "cursor" && (
          <Field label="Next cursor path" htmlFor="rest-cursor-path">
            <Input id="rest-cursor-path" className="font-mono" placeholder="$.next" value={form.cursorPath} disabled={disabled} onChange={(e) => set({ cursorPath: e.target.value })} />
          </Field>
        )}
      </div>
      {(form.method === "POST" || form.body.trim() !== "") && (
        <Field label="Request body (JSON)" htmlFor="rest-body" error={errs.body} help="Sent with a POST. String values may use {{cursor}} and {{config.<key>}}. Never put an API key here: it is stored as plain text and anyone who can see this sync can read it; keep it in the connection's secret.">
          <Textarea id="rest-body" aria-label="Request body (JSON)" className="font-mono" rows={4} value={form.body} disabled={disabled} onChange={(e) => set({ body: e.target.value })} />
        </Field>
      )}
      <Field label="Query parameters" error={errs.query} help={"Values may use {{cursor}} (the incremental cursor) and {{config.<key>}}. Never put an API key in a value: it is stored as plain text and anyone who can see this sync can read it; keep it in the connection's secret."}>
        <div className="space-y-1.5">
          {form.query.map((q, n) => (
            <div key={q.uid} className="flex items-center gap-2">
              <Input aria-label={`Query parameter name, row ${n + 1}`} className="font-mono" placeholder="name" value={q.key} disabled={disabled} onChange={(e) => setQuery((rows) => rows.map((x) => (x.uid === q.uid ? { ...x, key: e.target.value } : x)))} />
              <Input aria-label={`Query parameter value, row ${n + 1}`} className="font-mono" placeholder="value" value={q.value} disabled={disabled} onChange={(e) => setQuery((rows) => rows.map((x) => (x.uid === q.uid ? { ...x, value: e.target.value } : x)))} />
              {!disabled && (
                <Button type="button" size="icon" variant="ghost" aria-label={`Remove query parameter ${n + 1}`} onClick={() => setQuery((rows) => rows.filter((x) => x.uid !== q.uid))}>
                  <Trash2Icon />
                </Button>
              )}
            </div>
          ))}
          {!disabled && (
            <Button type="button" size="sm" variant="outline" onClick={() => setQuery((rows) => [...rows, { uid: newRowUid(), key: "", value: "" }])}>
              <PlusIcon /> Add query parameter
            </Button>
          )}
        </div>
      </Field>
    </div>
  );
}
