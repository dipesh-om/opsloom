import type { Metadata } from "next";
import { ModuleOverview } from "@/components/module/module-overview";

export const metadata: Metadata = { title: "Module" };

export default async function ModulePage({ params }: PageProps<"/[ws]/m/[module]">) {
  const { module } = await params;
  return <ModuleOverview moduleId={module} />;
}
