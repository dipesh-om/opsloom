import type { Metadata } from "next";
import { cookies } from "next/headers";
import { HomePage } from "@/components/home/home-page";
import { parseShape, shapeCookieName } from "@/components/home/home-shape";

export const metadata: Metadata = { title: "Home" };

/** The workspace root is Home (the layout has already refused a person who may not build here). The shape of the last load (cookie) lets the first paint reserve what the data will fill. */
export default async function WorkspaceHome({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const shape = parseShape((await cookies()).get(shapeCookieName(ws))?.value);
  return <HomePage shape={shape} />;
}
