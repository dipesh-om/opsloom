import { SettingsMenu } from "@/components/settings/settings-menu";

// The grouped side menu beside every settings page (from 1024px; below it each page shows its own row of tabs). The pages and their addresses are unchanged.
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1">
      <SettingsMenu />
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
