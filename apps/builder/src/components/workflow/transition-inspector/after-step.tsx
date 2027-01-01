"use client";

import * as React from "react";
import { PlusIcon } from "lucide-react";
import type { EmitterTarget, TransitionDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { EmitterList, type EmitterListHandle } from "../emitter-list";
import { TARGET_LABEL, TARGETS } from "../emitter-form";
import { AfterTab, type AfterHandle } from "./after-tab";
import { useInspector } from "./shared";

/**
 * "After": every post-action of the transition in one list with one Add menu. They are stored as emitters; the
 * connector calls come first and the other post-actions follow, and that is the order they run in after the commit.
 */
export function AfterStep({ transition }: { transition: TransitionDTO }) {
  const i = useInspector(transition);
  const calls = React.useRef<AfterHandle>(null);
  const others = React.useRef<EmitterListHandle>(null);
  // How many cards each list holds right now, saved or not: the empty text shows when both are empty.
  const [count, setCount] = React.useState({ calls: 0, others: 0 });
  const onCalls = React.useCallback((n: number) => setCount((c) => (c.calls === n ? c : { ...c, calls: n })), []);
  const onOthers = React.useCallback((n: number) => setCount((c) => (c.others === n ? c : { ...c, others: n })), []);
  const empty = count.calls === 0 && count.others === 0;
  const add = (t: EmitterTarget) => (t === "connector" ? calls.current?.add() : others.current?.add(t));
  return (
    <div className="space-y-3" data-testid="after-step">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={sectionTitleClass}>Post-actions</h3>
        {i.editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="outline" aria-label="Add a post-action">
                <PlusIcon />
                Add a post-action
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {[...TARGETS].sort((a, b) => Number(b === "connector") - Number(a === "connector")).map((t) => (
                <DropdownMenuItem key={t} onSelect={() => add(t)}>
                  {TARGET_LABEL[t]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <p className="text-xs text-muted-foreground" data-testid="after-step-note">
        These run after the transition commits and are retried if they fail; nothing here delays the transition. Connector calls are listed first, then the other post-actions, and they run in that order (within each group, top to bottom).
      </p>
      {empty && (
        <p data-testid="after-step-empty" className="text-xs text-muted-foreground">
          Nothing happens after the commit yet. Add a post-action to call a connector, publish an event, notify people or write a row once the transition has committed.
        </p>
      )}
      <section className="space-y-3" data-testid="panel-After">
        <AfterTab transition={transition} embedded onCount={onCalls} handle={calls} />
      </section>
      <section className="space-y-3" data-testid="after-other-emitters">
        <EmitterList role="other-list" scope={`transition:${transition.id}`} on={["transition"]} transitionKey={transition.key} exclude={["connector"]} embedded onCount={onOthers} handle={others} />
      </section>
    </div>
  );
}
