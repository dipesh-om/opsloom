"use client";

import * as React from "react";
import { FileIcon } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { AttachmentDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { ImageLightbox, isPreviewableImage } from "@wb/core/table-grid";

/** An image's thumbnail (tap to view it full size; SVG and other types are a file icon) from a short-lived signed URL; any other file, or a photo that will not load, is a file icon. */
export function AttachmentThumb({ attachment }: { attachment: Pick<AttachmentDTO, "id" | "name" | "mime"> }) {
  const platform = usePlatform();
  const isImage = isPreviewableImage(attachment.mime);
  const q = useQuery({
    queryKey: ["attachment-url", attachment.id],
    queryFn: () => platform.get<{ url: string; expiresAt: string }>(`/v1/attachments/${attachment.id}/download-url`),
    enabled: isImage,
    staleTime: 60_000,
  });
  const [broken, setBroken] = React.useState(false);
  const icon = <FileIcon className="size-4 shrink-0 text-muted-foreground" />;
  if (!isImage || broken || !q.data) return <span className="grid size-10 shrink-0 place-items-center rounded-md bg-muted">{icon}</span>;
  return <ImageLightbox url={q.data.url} name={attachment.name} onBroken={() => setBroken(true)} className="size-10 shrink-0 overflow-hidden rounded-md bg-muted pointer-coarse:size-11" />;
}
