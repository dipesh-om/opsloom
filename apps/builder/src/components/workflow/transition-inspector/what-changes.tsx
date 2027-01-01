"use client";

import * as React from "react";
import { PlusIcon } from "lucide-react";
import type { TransitionDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { EffectsTab, type EffectsHandle } from "./effects-tab";
import { useInspector } from "./shared";
import { TransformsTab, type TransformsHandle } from "./transforms-tab";

/**
 * "What changes": every transform and in-commit effect of the transition in one list with one Add menu. The two kinds
 * are still stored apart (`transforms` and `commitEffects`): transforms are listed first, then effects, which run in
 * the same transaction. That order across the kinds is only how the list is laid out; within a kind, the order is the
 * order they run in.
 */
export function WhatChangesStep({ transition, systemOnly }: { transition: TransitionDTO; systemOnly: boolean }) {
  const i = useInspector(transition);
  const transforms = React.useRef<TransformsHandle>(null);
  const effects = React.useRef<EffectsHandle>(null);
  // How many cards each list holds right now, saved or not: the empty text shows when both are empty.
  const [count, setCount] = React.useState({ transforms: transition.transforms.length, effects: transition.commitEffects.length });
  const onTransforms = React.useCallback((n: number) => setCount((c) => (c.transforms === n ? c : { ...c, transforms: n })), []);
  const onEffects = React.useCallback((n: number) => setCount((c) => (c.effects === n ? c : { ...c, effects: n })), []);
  const empty = count.transforms === 0 && count.effects === 0;
  return (
    <div className="space-y-3" data-testid="what-changes">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={sectionTitleClass}>Changes</h3>
        {i.editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="outline" aria-label="Add a change">
                <PlusIcon />
                Add a change
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={systemOnly} onSelect={() => transforms.current?.add("function")}>
                Transform (a function)
              </DropdownMenuItem>
              <DropdownMenuItem disabled={systemOnly} onSelect={() => transforms.current?.add("rule")}>
                Transform (a rule)
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => effects.current?.add()}>In-commit effect (rows, same transaction)</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <p className="text-xs text-muted-foreground" data-testid="what-changes-note">
        Transforms are listed first, then in-commit effects, which run in the same transaction; any failure cancels the whole transition. That order across the kinds is only how the list is laid out; within a kind, entries run top to bottom. Use After for external calls.
      </p>
      {empty && (
        <p data-testid="what-changes-empty" className="text-xs text-muted-foreground">
          Nothing changes yet. Add a transform to compute values, or an in-commit effect to create or update rows when this transition commits.
        </p>
      )}
      <section className="space-y-3" data-testid="panel-Transforms" hidden={systemOnly}>
        <TransformsTab transition={transition} embedded onCount={onTransforms} handle={transforms} />
      </section>
      <section className="space-y-3" data-testid="panel-In-commit effects">
        <EffectsTab transition={transition} embedded onCount={onEffects} handle={effects} />
      </section>
    </div>
  );
}
