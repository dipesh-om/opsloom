import * as React from "react";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { sectionTitleClass } from "@wb/ui/lib/typography";

export const selectClass = nativeSelectClass;

/** One numbered section of the designer. */
export function Panel({ title, hint, testId, children }: { title: string; hint?: string; testId: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 rounded-md border p-4" data-testid={testId}>
      <div>
        <h2 className={sectionTitleClass}>{title}</h2>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

/** The server's messages for a spot in the definition, shown right under it. */
export function Problems({ messages }: { messages: string[] }) {
  if (messages.length === 0) return null;
  return (
    <ul className="space-y-0.5" role="alert" data-testid="report-problems">
      {messages.map((m, i) => (
        <li key={i} className="text-xs text-destructive">{m}</li>
      ))}
    </ul>
  );
}
