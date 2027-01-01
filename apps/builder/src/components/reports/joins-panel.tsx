"use client";

import { PlusIcon, XIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import type { ReportDefinition } from "@/lib/reports-dto";
import { addJoin, joinPath, linkOptions, MAX_HOPS, MAX_JOINS, removeJoin, type TableMeta } from "./definition-model";
import { Panel, Problems, selectClass } from "./panel";

/** 2. Joins: "Add linked table" picks a link column of the source or of an earlier join (3 hops, 5 joins); the path reads `Vehicles → Hub → City`. */
export function JoinsPanel({ def, metas, problems, onChange }: { def: ReportDefinition; metas: TableMeta[]; problems: string[]; onChange: (d: ReportDefinition) => void }) {
  const options = linkOptions(def, metas);
  return (
    <Panel title="2. Linked tables" hint={`Read columns of the tables a link points to: up to ${MAX_HOPS} hops and ${MAX_JOINS} tables.`} testId="report-joins">
      <ul className="space-y-1">
        {def.joins.map((j) => (
          <li key={j.as} className="flex items-center gap-2 text-sm" data-testid="join-row">
            <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs">{j.as}</code>
            <span data-testid="join-path">{joinPath(def, metas, j.as)}</span>
            <Button type="button" variant="ghost" size="icon" className="size-6" aria-label={`Remove ${j.as}`} onClick={() => onChange(removeJoin(def, j.as))}>
              <XIcon className="size-3.5" />
            </Button>
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <PlusIcon className="size-4 text-muted-foreground" />
        <select
          aria-label="Add linked table"
          className={selectClass}
          data-testid="join-add"
          value=""
          disabled={options.length === 0}
          onChange={(e) => {
            const o = options[Number(e.target.value)];
            if (o) onChange(addJoin(def, metas, o.from, o.link));
          }}
        >
          <option value="">{options.length === 0 ? (def.joins.length >= MAX_JOINS ? `At most ${MAX_JOINS} tables` : "No linked tables to add") : "Add linked table…"}</option>
          {options.map((o, i) => (
            <option key={`${o.from}.${o.link}`} value={i}>{o.path}</option>
          ))}
        </select>
      </div>
      <Problems messages={problems} />
    </Panel>
  );
}
