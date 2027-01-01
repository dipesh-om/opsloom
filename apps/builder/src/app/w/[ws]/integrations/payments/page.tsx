import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { PaymentsPage } from "@/components/integrations/payments-page";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Payments" };

export default async function PaymentsRoute({ params }: PageProps<"/w/[ws]/integrations/payments">) {
  const { ws } = await params;
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "integrations")) {
    return <NoAccess ws={ws} section="integrations" />;
  }
  return <PaymentsPage />;
}
