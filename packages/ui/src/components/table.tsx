"use client"

import * as React from "react"
import { cn } from "@wb/ui/lib/utils"
import { TruncatedText } from "@wb/ui/blocks/truncated-text"

/**
 * The simple table, on the shared table contract (DESIGN.md §4.5-4.6; see also lib/table-contract.ts).
 * `containerProps` goes on the scrolling wrapper: give it `{ role: "region", tabIndex: 0, "aria-label": … }` so a table that scrolls sideways can be scrolled by keyboard.
 * Opt-ins (so existing tables render as before): `fixed` (table-fixed: give each column a width on its `TableHead`, or a `<colgroup>`;
 * needed for `truncate` cells to cut), `scrollShadow` (edge shadows while there is more to scroll; set `--scroll-cover` on the container when it sits on a card),
 * `stickyFirstColumn` (the first column stays while scrolling sideways), `stickyHeader` (needs a container that scrolls vertically, e.g. `containerProps.className="max-h-96 overflow-y-auto"`).
 */
function Table({
  className,
  containerProps,
  fixed,
  scrollShadow,
  stickyFirstColumn,
  stickyHeader,
  ...props
}: React.ComponentProps<"table"> & {
  containerProps?: React.ComponentProps<"div">
  fixed?: boolean
  scrollShadow?: boolean
  stickyFirstColumn?: boolean
  stickyHeader?: boolean
}) {
  return (
    <div
      data-slot="table-container"
      {...containerProps}
      className={cn("relative w-full overflow-x-auto", scrollShadow && "scroll-shadow-x", containerProps?.className)}
    >
      <table
        data-slot="table"
        className={cn(
          "w-full caption-bottom text-sm",
          fixed && "table-fixed",
          stickyHeader && "[&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-20",
          stickyFirstColumn &&
            "[&>thead>tr>:first-child]:sticky [&>tbody>tr>:first-child]:sticky [&>tfoot>tr>:first-child]:sticky [&>thead>tr>:first-child]:left-0 [&>tbody>tr>:first-child]:left-0 [&>tfoot>tr>:first-child]:left-0 [&>thead>tr>:first-child]:z-30 [&>tbody>tr>:first-child]:z-10 [&>tfoot>tr>:first-child]:z-10 [&>tbody>tr>:first-child]:bg-background [&>tfoot>tr>:first-child]:bg-background [&>tbody>tr:hover>:first-child]:bg-muted [&>tbody>tr[data-state=selected]>:first-child]:bg-muted [&>tbody>tr:has([aria-expanded=true])>:first-child]:bg-muted",
          className
        )}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
        className
      )}
      {...props}
    />
  )
}

/**
 * One line, never wraps. A string label truncates with a tooltip when cut. `sortable` reserves space for the sort icon and `resizable`
 * for a resize handle, so the label can never run under them; `align="right"` for numbers. Set the column width with `style={{ width }}` / `className="w-40"`.
 */
function TableHead({
  className,
  children,
  align,
  sortable,
  resizable,
  ...props
}: React.ComponentProps<"th"> & { align?: "left" | "right"; sortable?: boolean; resizable?: boolean }) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-9 bg-surface-inset px-2 text-left align-middle text-xs font-medium whitespace-nowrap text-muted-foreground [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        align === "right" && "text-right",
        (sortable || resizable) && "pr-6",
        className
      )}
      {...props}
    >
      {typeof children === "string" ? <TruncatedText>{children}</TruncatedText> : children}
    </th>
  )
}

/** `truncate` cuts a text value to one line with a tooltip (needs a `fixed` table or a width on the column); `align="right"` for numbers. Wrapping is the exception: opt in with `className="whitespace-normal"`. */
function TableCell({
  className,
  children,
  align,
  truncate,
  ...props
}: React.ComponentProps<"td"> & { align?: "left" | "right"; truncate?: boolean }) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        align === "right" && "text-right tabular-nums",
        truncate && "max-w-0 overflow-hidden",
        className
      )}
      {...props}
    >
      {truncate && typeof children === "string" ? <TruncatedText>{children}</TruncatedText> : children}
    </td>
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-4 text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
}
