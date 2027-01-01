"use client";

import * as React from "react";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";

type CommitProps = {
  /** The saved value. The local text resets whenever this changes underneath. */
  value: string | null | undefined;
  /** Called on blur / Enter when the text differs from `value`. */
  onCommit: (value: string) => void;
};

/**
 * A text input that saves on blur or Enter instead of on every keystroke (inspector fields that write to
 * the database). Esc reverts to the saved value.
 */
export function CommitInput({
  value,
  onCommit,
  onBlur,
  onKeyDown,
  ...props
}: CommitProps & Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "defaultValue">) {
  const saved = value ?? "";
  const [text, setText] = React.useState(saved);
  const [seen, setSeen] = React.useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setText(saved);
  }
  return (
    <Input
      {...props}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={(e) => {
        if (text !== saved) onCommit(text);
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setText(saved);
        onKeyDown?.(e);
      }}
    />
  );
}

/** Multi-line variant of CommitInput (commits on blur; Cmd/Ctrl+Enter also commits). */
export function CommitTextarea({
  value,
  onCommit,
  onBlur,
  onKeyDown,
  ...props
}: CommitProps & Omit<React.ComponentProps<typeof Textarea>, "value" | "onChange" | "defaultValue">) {
  const saved = value ?? "";
  const [text, setText] = React.useState(saved);
  const [seen, setSeen] = React.useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setText(saved);
  }
  return (
    <Textarea
      {...props}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={(e) => {
        if (text !== saved) onCommit(text);
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.target as HTMLTextAreaElement).blur();
        if (e.key === "Escape") setText(saved);
        onKeyDown?.(e);
      }}
    />
  );
}
