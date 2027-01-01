import type { Metadata } from "next";
import localFont from "next/font/local";
import { InitScripts } from "@wb/ui/blocks/init-scripts";
import { ThemeProvider } from "@wb/ui/blocks/theme-provider";
import { Toaster } from "@wb/ui/components/sonner";
import { TooltipProvider } from "@wb/ui/components/tooltip";
import { ConfirmProvider } from "@wb/ui/blocks/confirm";
import { QueryProvider } from "@wb/core/query/provider";
import { BuilderPlatformProvider } from "@/components/platform-provider";
import "./globals.css";

const appSans = localFont({ src: "../../../../packages/ui/fonts/plus-jakarta-sans-latin.woff2", variable: "--font-app-sans", weight: "400 600" });
// only the branding preview of a workspace that chose Geist reads this; not preloaded
const geistMono = localFont({ src: "../../../../packages/ui/fonts/geist-mono-latin.woff2", variable: "--font-geist-mono", weight: "100 900" });

export const metadata: Metadata = {
  title: { default: "Opsloom", template: "%s · Opsloom" },
  description: "Design workflows, forms and modules",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" suppressHydrationWarning className={`${appSans.variable} ${geistMono.variable}`}>
      <body>
        <InitScripts />
        <ThemeProvider>
          <QueryProvider>
            <BuilderPlatformProvider>
              <TooltipProvider delayDuration={300}>
                <ConfirmProvider>{children}</ConfirmProvider>
                <Toaster position="bottom-right" richColors closeButton />
              </TooltipProvider>
            </BuilderPlatformProvider>
          </QueryProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
