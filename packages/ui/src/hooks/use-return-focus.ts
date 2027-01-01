"use client"

import * as React from "react"

const OpenerContext = React.createContext<HTMLElement | null>(null)

/** What has focus now. A menu item stands for the button of its menu: the item is gone by the time the dialog closes. */
function focusedOpener(): HTMLElement | null {
  if (typeof document === "undefined") return null
  let el = document.activeElement as HTMLElement | null
  for (let menu = el?.closest('[role="menu"]'); menu; menu = el?.closest('[role="menu"]')) {
    el = document.getElementById(menu.getAttribute("aria-labelledby") ?? "")
  }
  return el === document.body ? null : el
}

/**
 * Radix gives focus back only to a dialog's own trigger, and drops it on the page body when there is none. Most dialogs here are opened by
 * state (a button, a menu item, `useConfirm`), so this remembers what had focus when `open` turned true. Used by Dialog, AlertDialog and Sheet.
 */
export function ReturnFocus({ open = false, children }: { open?: boolean; children: React.ReactNode }) {
  const [seen, setSeen] = React.useState<{ open: boolean; opener: HTMLElement | null }>({ open: false, opener: null })
  if (seen.open !== open) setSeen({ open, opener: open ? focusedOpener() : seen.opener })
  return React.createElement(OpenerContext.Provider, { value: seen.opener }, children)
}

/** The content's `onCloseAutoFocus`: the caller's own handler first, then the opener, unless something else already took focus. */
export function useReturnFocus(own?: (e: Event) => void) {
  const opener = React.useContext(OpenerContext)
  return (e: Event) => {
    own?.(e)
    if (e.defaultPrevented || !opener?.isConnected || document.activeElement !== document.body) return
    e.preventDefault()
    opener.focus({ preventScroll: true })
  }
}
