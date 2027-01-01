"use client";

import * as React from "react";
import { PlusIcon } from "lucide-react";
import type { TransitionDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { ApiChecksTab, type ApiChecksHandle } from "./api-checks-tab";
import { ChecksTab, type ChecksHandle } from "./checks-tab";
import { CheckPolicy } from "./check-policy";
import { useInspector } from "./shared";

/**
 * "What must be true": every check of the transition in one list with one Add menu. The two kinds are still stored
 * apart (`checks` and `preCalls`). The list shows rule and function checks first, then API checks, although the API
 * checks run first (the checks read their answers as `calls.*`). That order across the kinds is only how the list is
 * laid out; within a kind, the order is the order the checks run in.
 */
export function MustBeTrueStep({ transition, systemOnly }: { transition: TransitionDTO; systemOnly: boolean }) {
  const i = useInspector(transition);
  const checks = React.useRef<ChecksHandle>(null);
  const api = React.useRef<ApiChecksHandle>(null);
  // How many cards each list holds right now, saved or not: the empty text shows when both are empty.
  const [count, setCount] = React.useState({ checks: transition.checks.length, api: transition.preCalls.length });
  const onChecks = React.useCallback((n: number) => setCount((c) => (c.checks === n ? c : { ...c, checks: n })), []);
  const onApi = React.useCallback((n: number) => setCount((c) => (c.api === n ? c : { ...c, api: n })), []);
  const empty = count.checks === 0 && count.api === 0;
  return (
    <div className="space-y-3" data-testid="must-be-true">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={sectionTitleClass}>Checks</h3>
        {i.editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="outline" aria-label="Add a check">
                <PlusIcon />
                Add a check
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => checks.current?.add("rule")}>Rule check (a condition)</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => checks.current?.add("function")}>Function check</DropdownMenuItem>
              <DropdownMenuItem disabled={systemOnly} onSelect={() => api.current?.add()}>
                API check (calls a connector)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <p className="text-xs text-muted-foreground" data-testid="must-be-true-note">
        Rule and function checks are listed first, then API checks, although API checks run first (rule checks can read their answers). That order across the kinds is only how the list is laid out; within a kind, checks run top to bottom.
      </p>
      {empty && (
        <p data-testid="must-be-true-empty" className="text-xs text-muted-foreground">
          Nothing has to be true yet. Add a check to refuse or warn before the transition commits.
        </p>
      )}
      <section className="space-y-3" data-testid="panel-Checks">
        <ChecksTab transition={transition} embedded onCount={onChecks} handle={checks} />
      </section>
      <section className="space-y-3" data-testid="panel-API checks" hidden={systemOnly}>
        <ApiChecksTab transition={transition} embedded onCount={onApi} handle={api} />
      </section>
      <CheckPolicy transition={transition} />
    </div>
  );
}
