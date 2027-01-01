import type { Metadata } from "next";
import { notFound } from "next/navigation";

// The tab title is set HERE, on the matched page: inside a workspace the `metadata` of ../not-found.tsx is not applied (measured: the tab stayed "Opsloom").
export const metadata: Metadata = { title: "Page not found" };

// Any URL under a workspace that matches no page: a real 404 inside the shell (see ../not-found.tsx).
export default function UnknownPath() {
  notFound();
}
