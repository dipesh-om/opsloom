import type { Metadata } from "next";
import localFont from "next/font/local";
import { InitScripts } from "@wb/ui/blocks/init-scripts";
import { ThemeProvider } from "@wb/ui/blocks/theme-provider";
import { Toaster } from "@wb/ui/components/sonner";
import { TooltipProvider } from "@wb/ui/components/tooltip";
import { QueryProvider } from "@wb/core/query/provider";
import { AdminPlatformProvider } from "@/components/platform-provider";
import "./globals.css";

const appSans = localFont({ src: "../../../../packages/ui/fonts/plus-jakarta-sans-latin.woff2", variable: "--font-app-sans", weight: "400 600" });
const geistMono = localFont({ src: "../../../../packages/ui/fonts/geist-mono-latin.woff2", variable: "--font-geist-mono", weight: "100 900" });

export const metadata: Metadata = {
  title: { default: "Platform console", template: "%s · Platform console" },
  description: "Operate the platform: workspaces, jobs, access and audit",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" suppressHydrationWarning className={`${appSans.variable} ${geistMono.variable}`}>
      <body>
        <InitScripts />
        <ThemeProvider>
          <QueryProvider>
            <AdminPlatformProvider>
              <TooltipProvider delayDuration={300}>
                {children}
                <Toaster position="bottom-right" richColors closeButton />
              </TooltipProvider>
            </AdminPlatformProvider>
          </QueryProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
