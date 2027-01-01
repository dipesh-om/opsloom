import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { InitScripts } from "@wb/ui/blocks/init-scripts";
import { ThemeProvider } from "@wb/ui/blocks/theme-provider";
import { Toaster } from "@wb/ui/components/sonner";
import { TooltipProvider } from "@wb/ui/components/tooltip";
import { QueryProvider } from "@wb/core/query/provider";
import { OpsPlatformProvider } from "@/components/platform-provider";
import "./globals.css";

const appSans = localFont({ src: "../../../../packages/ui/fonts/plus-jakarta-sans-latin.woff2", variable: "--font-app-sans", weight: "400 600" });
// A theme option only (a workspace that chose Geist): loaded when used, not preloaded.
const geistMono = localFont({ src: "../../../../packages/ui/fonts/geist-mono-latin.woff2", variable: "--font-geist-mono", weight: "100 900" });

export const metadata: Metadata = {
  title: { default: "Opsloom", template: "%s · Opsloom" },
  description: "Work your records and tasks",
};

// `cover` lets the page reach the screen edges so `env(safe-area-inset-*)` is real (home indicator, notch) when installed or in a webview.
export const viewport: Viewport = { viewportFit: "cover" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" suppressHydrationWarning className={`${appSans.variable} ${geistMono.variable}`}>
      <body>
        <InitScripts />
        <ThemeProvider>
          <QueryProvider>
            <OpsPlatformProvider>
              <TooltipProvider delayDuration={300}>
                {children}
                <Toaster position="bottom-right" richColors closeButton />
              </TooltipProvider>
            </OpsPlatformProvider>
          </QueryProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
