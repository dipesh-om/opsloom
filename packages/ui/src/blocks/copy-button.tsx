"use client";

import * as React from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";

/** Copies `text` (or the result of `text()`) to the clipboard; the icon turns into a check for 1.5 s. */
export function CopyButton({
  text,
  label,
  size = "sm",
  variant = "outline",
  className,
  onCopied,
  disabled,
  title,
}: {
  text: string | (() => string | Promise<string>);
  label?: React.ReactNode;
  size?: "xs" | "sm" | "default" | "icon-xs" | "icon-sm";
  variant?: "outline" | "ghost" | "secondary" | "default";
  className?: string;
  onCopied?: () => void;
  disabled?: boolean;
  title?: string;
}) {
  const [copied, setCopied] = React.useState(false);
  async function copy() {
    let value: string;
    try {
      value = typeof text === "function" ? await text() : text;
    } catch {
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Clipboard API unavailable (plain http, old browser): fall back to a hidden textarea.
      const el = document.createElement("textarea");
      el.value = value;
      document.body.appendChild(el);
      try {
        el.select();
        document.execCommand("copy");
      } finally {
        el.remove();
      }
    }
    setCopied(true);
    onCopied?.();
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <>
    <Button
      type="button"
      size={size}
      variant={variant}
      className={className}
      disabled={disabled}
      title={title}
      aria-label={label ? undefined : (title ?? "Copy")}
      onClick={() => void copy()}
    >
      {copied ? <CheckIcon className="text-success-foreground" /> : <CopyIcon />}
      {label && <span>{copied ? "Copied" : label}</span>}
    </Button>
    <span role="status" className="sr-only">
      {copied ? "Copied" : ""}
    </span>
    </>
  );
}
