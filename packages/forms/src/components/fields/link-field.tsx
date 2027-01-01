"use client";

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { LinkRef } from "@wb/types";
import { linkFilterKey, resolveLinkFilter } from "../../logic/link-filter";
import { fieldRules } from "../../logic/types";
import { useFormRuntime } from "../form-runtime";
import { dash, readCls } from "./shared";
import { Combobox } from "@wb/ui/blocks/combobox";
import { useDebounced } from "@wb/ui/hooks/use-debounced";
import { SEARCH_DEBOUNCE_MS } from "../runtime";
import type { FieldWidgetProps } from "../types";

/** Labels of rows seen in values and search results, so a picked row keeps its title. */
const titles = new Map<string, string>();

function isLinkRef(v: unknown): v is LinkRef {
  return !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as LinkRef).id === "string";
}

/** The row ids of a link value: an id, a LinkRef (the row read shape) or an array of either. */
export function linkValueIds(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === null || value === undefined || value === "" ? [] : [value];
  const out: string[] = [];
  for (const v of list) {
    if (typeof v === "string" && v) out.push(v);
    else if (isLinkRef(v)) {
      if (v.title) titles.set(v.id, v.title);
      out.push(v.id);
    }
  }
  return out;
}

/**
 * link: a typeahead over rows of `rules.table`, searched through the renderer's `linkOptions(tableId, q)`. The value
 * is a row id (or ids when `rules.multiple`, run-local only).
 */
export function LinkField({ field, value, onChange, error, mode, workspaceId, required, describedBy, id, scope, path }: FieldWidgetProps) {
  const rt = useFormRuntime();
  const rules = fieldRules(field);
  const tableId = rules.table;
  const multiple = rules.multiple === true;
  const ids = linkValueIds(value);
  const search = rt?.linkOptions;
  // link_filter with the other fields' values filled in; the host applies it to the search (and the server again on submit).
  const filter = rules.link_filter === undefined ? undefined : resolveLinkFilter(rules.link_filter, (scope as { form?: Record<string, unknown> } | undefined)?.form);
  const filterKey = linkFilterKey(filter);
  const note = rt?.verifyNotes[path];

  const [query, setQuery] = React.useState("");
  const debounced = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const hitsQuery = useQuery({
    queryKey: ["links", workspaceId, tableId ?? "", debounced, filterKey],
    enabled: mode === "edit" && !!tableId && !!search,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    queryFn: () => (filter === undefined ? search!(tableId!, debounced) : search!(tableId!, debounced, filter)),
  });
  const hits = hitsQuery.data ?? [];
  for (const h of hits) if (h.title) titles.set(h.id, h.title);
  const label = (rid: string) => titles.get(rid) ?? rid;

  if (mode === "read") {
    if (ids.length === 0) return <p className={readCls}>{dash(null)}</p>;
    return (
      <div className="flex min-h-8 flex-col justify-center gap-0.5 py-1 text-sm">
        {ids.map((rid) => (
          <span key={rid} className="truncate">
            {label(rid)}
          </span>
        ))}
      </div>
    );
  }

  // Keep the selected rows in the list so they can be un-ticked.
  const options = [
    ...ids.filter((rid) => !hits.some((h) => h.id === rid)).map((rid) => ({ key: rid, label: label(rid) })),
    ...hits.map((h) => ({ key: h.id, label: h.title ?? h.id })),
  ];

  return (
    <>
    <Combobox
      id={id}
      multiple={multiple}
      invalid={!!error}
      aria-describedby={describedBy}
      aria-required={required || undefined}
      disabled={field.read_only || !search}
      placeholder={field.placeholder ?? "Search rows…"}
      searchPlaceholder="Type to search…"
      emptyText={!search ? "Search isn't available here" : hitsQuery.isError ? "Couldn't search" : "No rows found"}
      options={options}
      selected={ids}
      onSearch={setQuery}
      loading={hitsQuery.isFetching && hits.length === 0}
      onClear={() => onChange(multiple ? [] : null)}
      onToggle={(rid) => {
        rt?.setVerifyNote(path, null);
        if (!multiple) return onChange(ids[0] === rid ? null : rid);
        onChange(ids.includes(rid) ? ids.filter((x) => x !== rid) : [...ids, rid]);
      }}
    />
    {note && ids.length === 0 ? (
      <p role="status" className="mt-1 text-xs text-muted-foreground">
        {note}
      </p>
    ) : null}
    </>
  );
}
