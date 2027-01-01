"use client"

import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { useTheme } from "@wb/ui/blocks/theme-provider"
import { toast, Toaster as Sonner, type ToasterProps } from "sonner"

/** An app with a fixed bar along the bottom edge sets `--toast-bottom-inset` (bar height + safe area) while that bar is on screen; unset = 0, so apps without one are unchanged. */
const BOTTOM_INSET = "var(--toast-bottom-inset, 0px)"

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      offset={{ right: 24, bottom: `calc(24px + ${BOTTOM_INSET})`, left: 24, top: 24 }}
      mobileOffset={{ right: 16, bottom: `calc(16px + ${BOTTOM_INSET})`, left: 16, top: 16 }}
      // sonner's close button is 20 px; a pointer target is at least 24 px (WCAG 2.5.8)
      toastOptions={{ classNames: { closeButton: "!size-6" } }}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

/** Errors stay 10 s (successes keep the 4 s default) so a failed save is not gone before it is read; `retry` adds a Retry action. */
function toastError(message: React.ReactNode, opts?: { description?: React.ReactNode; retry?: () => void }) {
  return toast.error(message, {
    duration: 10000,
    description: opts?.description,
    action: opts?.retry ? { label: "Retry", onClick: opts.retry } : undefined,
  })
}

export { Toaster, toastError }
