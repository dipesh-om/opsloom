"use client";

import * as React from "react";
import { FileIcon } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { FileRef } from "@wb/types";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@wb/ui/components/dialog";
import { isPreviewableImage } from "../image-preview";
import { usePlatform } from "../platform/react";

/**
 * A thumbnail button that opens the image full size (CE-O2). It is a Radix dialog: focus moves into it and stays there, Escape
 * closes it and focus returns to this trigger. The image is always an `<img>` of the signed URL (never inline markup or a frame),
 * its alt text is the file name, and the URL is only ever an attribute value (never logged or put in text).
 */
export function ImageLightbox({ url, name, className, onBroken }: { url: string; name: string; className?: string; onBroken?: () => void }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label={`View ${name}`}
          className={className}
          // inside a grid cell or a form field the click and keys belong to the preview, not to the cell
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- a short-lived signed storage URL, not an optimizable asset */}
          <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-full object-cover" onError={onBroken} />
        </button>
      </DialogTrigger>
      <DialogContent size="lg">
        <DialogHeader className="min-w-0">
          <DialogTitle className="truncate" title={name}>
            {name}
          </DialogTitle>
          <DialogDescription className="sr-only">Full-size view of {name}</DialogDescription>
        </DialogHeader>
        {/* eslint-disable-next-line @next/next/no-img-element -- a short-lived signed storage URL, not an optimizable asset */}
        <img src={url} alt={name} referrerPolicy="no-referrer" className="max-h-[70dvh] w-full object-contain" />
      </DialogContent>
    </Dialog>
  );
}

/** True once the element has been on screen (a grid with many rows asks for a signed URL only for the cells you see). */
function useSeen(ref: React.RefObject<Element | null>): boolean {
  const [seen, setSeen] = React.useState(typeof IntersectionObserver === "undefined");
  React.useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true));
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

/**
 * The preview of one file of a file column, via the row's download route (`GET /v1/tables/:id/rows/:rowId/files/download-url`,
 * which checks read access). `chip` is the compact cell form (a small thumbnail beside the name); `thumb` the larger record form.
 * Anything that is not an allowlisted raster image, or whose URL or image fails, is the plain file chip.
 */
export function FilePreview({ tableId, rowId, columnId, file, variant }: { tableId: string; rowId: string; columnId: string; file: FileRef; variant: "chip" | "thumb" }) {
  const platform = usePlatform();
  const ref = React.useRef<HTMLSpanElement>(null);
  const previewable = isPreviewableImage(file.mime);
  const seen = useSeen(ref) || variant === "thumb"; // the record form shows a handful of files: no need to wait for scrolling
  const q = useQuery({
    queryKey: ["row-file-url", tableId, rowId, columnId, file.path],
    queryFn: () => platform.get<{ url: string; expiresAt: string }>(`/v1/tables/${tableId}/rows/${rowId}/files/download-url`, { column: columnId, path: file.path }),
    enabled: previewable && seen,
    staleTime: 60_000,
  });
  const [broken, setBroken] = React.useState(false);
  const shown = previewable && !broken && q.data ? q.data.url : null;
  if (variant === "thumb") {
    return (
      <span ref={ref} className="flex max-w-full items-center gap-2 text-xs">
        {shown ? (
          <ImageLightbox url={shown} name={file.name} onBroken={() => setBroken(true)} className="size-12 shrink-0 overflow-hidden rounded-md border bg-muted pointer-coarse:size-14" />
        ) : (
          <span className="grid size-12 shrink-0 place-items-center rounded-md border bg-muted pointer-coarse:size-14">
            <FileIcon className="size-4 text-muted-foreground" />
          </span>
        )}
        <span className="min-w-0 truncate">{file.name}</span>
      </span>
    );
  }
  return (
    <span ref={ref} className="flex max-w-40 items-center gap-1 rounded-sm border bg-muted/50 px-1.5 text-xs leading-5" title={file.name}>
      {shown ? (
        <ImageLightbox url={shown} name={file.name} onBroken={() => setBroken(true)} className="size-4 shrink-0 overflow-hidden rounded-xs pointer-coarse:size-6" />
      ) : (
        <FileIcon className="size-3 shrink-0" />
      )}
      <span className="truncate">{file.name}</span>
    </span>
  );
}
