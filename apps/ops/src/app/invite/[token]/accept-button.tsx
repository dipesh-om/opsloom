"use client";

import { useActionState } from "react";
import { Button } from "@wb/ui/components/button";
import { acceptInvitation, type AcceptState } from "./actions";

export function AcceptButton({ token }: { token: string }) {
  const [state, action, pending] = useActionState<AcceptState>(() => acceptInvitation(token), { error: null });
  return (
    <form action={action} className="space-y-2">
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "Joining…" : "Accept invitation"}
      </Button>
      {state.error && (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      )}
    </form>
  );
}
