"use client";

import { Input } from "@wb/ui/components/input";
import { useOperationInfo } from "./operation-picker";
import { TokenPicker } from "./token-picker";

/**
 * One template input per operation input (plus any other input already set), each with a token picker.
 * Templates are `{{row.x}}`-style text; the server renders them, nothing here evaluates them.
 */
export function InputsEditor({ operation, inputs, tokens, disabled, onChange, title = "Inputs" }: { operation: string; inputs: Record<string, string>; tokens: string[]; disabled: boolean; onChange: (inputs: Record<string, string>) => void; title?: string }) {
  const info = useOperationInfo(operation);
  const defs = info.current?.inputs ?? [];
  const keys = [...defs.map((x) => x.key), ...Object.keys(inputs).filter((k) => !defs.some((x) => x.key === k))];
  if (keys.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid="operation-inputs">
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      {keys.map((k) => {
        const def = defs.find((x) => x.key === k);
        return (
          <div key={k} className="flex items-center gap-1.5">
            <span className="w-24 shrink-0 truncate font-mono text-xs" title={def?.label ?? k}>
              {k}
              {def?.required && <span className="text-destructive">*</span>}
            </span>
            <Input aria-label={`Input ${k}`} className="h-8 flex-1 font-mono text-xs" placeholder="value or {{row.field}}" disabled={disabled} value={inputs[k] ?? ""} onChange={(ev) => onChange({ ...inputs, [k]: ev.target.value })} />
            <TokenPicker label={`Insert token into ${k}`} tokens={tokens} disabled={disabled} onPick={(t) => onChange({ ...inputs, [k]: `${inputs[k] ?? ""}${t}` })} />
          </div>
        );
      })}
    </div>
  );
}
