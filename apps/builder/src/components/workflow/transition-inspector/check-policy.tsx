"use client";

import * as React from "react";
import type { TransitionDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { fireChoices, precheckFailureOf, precheckParts, type PrecheckFailure } from "./precheck";
import { SaveHint, useInspector } from "./shared";
import { useSaveChannel } from "./use-serial-save";

const NONE = "__none";

/**
 * How the checks run and what happens when one cannot be evaluated: "Read data as" (the person acting, or the workflow
 * itself) and "When a check can't run" (tell some roles, fire another transition). Each saves on its own, with only its
 * own field in the PATCH; a refusal puts the field back to the last saved value.
 */
export function CheckPolicy({ transition }: { transition: TransitionDTO }) {
  const i = useInspector(transition);
  const d = !i.editable;

  const readAsChannel = useSaveChannel<{ readAs: TransitionDTO["readAs"] }>(`read-as:${transition.id}`, {
    save: async (body) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, body);
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      readAsChannel.channel.discard();
      setReadAs(readAsChannel.channel.lastSaved()?.readAs ?? transition.readAs);
    },
    delayMs: 0,
  });
  const [readAs, setReadAs] = React.useState<TransitionDTO["readAs"]>(() => readAsChannel.channel.pendingValue()?.readAs ?? transition.readAs);

  const failChannel = useSaveChannel<{ onPrecheckFailure: PrecheckFailure | null }>(`precheck:${transition.id}`, {
    save: async (body) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, body);
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      failChannel.channel.discard();
      setFail(precheckParts(failChannel.channel.lastSaved()?.onPrecheckFailure ?? transition.onPrecheckFailure));
    },
    delayMs: 0,
  });
  const [fail, setFail] = React.useState(() => precheckParts(failChannel.channel.pendingValue()?.onPrecheckFailure ?? transition.onPrecheckFailure));
  const pushFail = (next: { notify: string[]; fireTransition: string | null }) => {
    setFail(next);
    failChannel.channel.push({ onPrecheckFailure: precheckFailureOf(next.notify, next.fireTransition) });
  };
  const others = fireChoices(transition, i.b.graph.transitions);

  return (
    <section className="space-y-3" data-testid="check-policy">
      <h3 className={sectionTitleClass}>How the checks run</h3>
      <fieldset disabled={d} className="space-y-3">
        <Field label="Read data as" help="Which data function checks read. As the workflow they read tables the person acting could not open, so use it only when a function needs that; publishing needs manage access on those tables. Rule checks and conditions always see the row.">
          <Select
            value={readAs}
            onValueChange={(v) => {
              const next = v as TransitionDTO["readAs"];
              setReadAs(next);
              readAsChannel.channel.push({ readAs: next });
            }}
          >
            <SelectTrigger className="w-full" aria-label="Read data as">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="actor">The person acting (what they can open)</SelectItem>
              <SelectItem value="workflow">The workflow (every row it needs)</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {readAsChannel.snapshot.status !== "idle" && (
          <div data-testid="read-as-status">
            <SaveHint snapshot={readAsChannel.snapshot} />
          </div>
        )}
        <Field label="When a check fails or can't run" help="Applies when an automatic, timer or effect fire is stopped by a blocking check, or a check can't be evaluated. It never applies to a person's own fire. Optionally tell some roles and fire another transition that starts from the same state (for example a retry); it runs as the system, so it skips that transition's allowed roles and its system-only setting.">
          <div className="space-y-2">
            <div data-testid="precheck-notify">
              <RolePicker roles={i.roleOptions} value={fail.notify} onChange={(v) => pushFail({ ...fail, notify: v ?? [] })} aria-label="Tell these roles" placeholder="Tell no one" disabled={d} />
            </div>
            <Select value={fail.fireTransition ?? NONE} onValueChange={(v) => pushFail({ ...fail, fireTransition: v === NONE ? null : v })}>
              <SelectTrigger className="w-full" aria-label="Then fire">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>Fire nothing</SelectItem>
                {others.map((t) => (
                  <SelectItem key={t.key} value={t.key}>
                    {t.name}
                  </SelectItem>
                ))}
                {fail.fireTransition && !others.some((t) => t.key === fail.fireTransition) && <SelectItem value={fail.fireTransition}>{fail.fireTransition}</SelectItem>}
              </SelectContent>
            </Select>
          </div>
        </Field>
        {failChannel.snapshot.status !== "idle" && (
          <div data-testid="precheck-status">
            <SaveHint snapshot={failChannel.snapshot} />
          </div>
        )}
      </fieldset>
    </section>
  );
}
