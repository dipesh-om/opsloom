"use client";

import { PanelLeftIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { useSidebarMaybe } from "@wb/ui/components/sidebar";

/** Opens the sidebar sheet on small screens; renders nothing on desktop or outside a SidebarProvider. */
export function MobileSidebarTrigger() {
  const sidebar = useSidebarMaybe();
  if (!sidebar) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-lg"
      className="-ml-1 md:hidden"
      aria-label="Open menu"
      onClick={() => sidebar.setOpenMobile(true)}
    >
      <PanelLeftIcon />
    </Button>
  );
}
