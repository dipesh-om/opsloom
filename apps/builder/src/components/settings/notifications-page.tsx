"use client";

// Settings > Notifications (SP1-06): the CE-I1 notification centre. Templates (versions, editor with token picker and
// preview, publish), the delivery log, and per-role defaults. Needs `manage_integrations`, as the server does. Message
// text and recipients come over the wire and are rendered as React text; the delivery log carries only masked recipients.
import * as React from "react";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { useWorkspace } from "@/lib/workspace";
import { NotificationChannels } from "./notification-channels";
import { NotificationDefaults } from "./notification-defaults";
import { NotificationDeliveries } from "./notification-deliveries";
import { NotificationTemplates } from "./notification-templates";
import { NoAccess, SettingsTabs } from "./shared";

export function NotificationsPage() {
  const { base, can } = useWorkspace();
  const crumbs = [{ label: "Settings", href: `${base}/settings/notifications` }, { label: "Notifications" }];
  if (!can("manage_integrations")) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="Notifications" needs="manage_integrations" />
      </>
    );
  }
  return (
    <>
      <PageHeader crumbs={crumbs} />
      <SettingsTabs />
      <Tabs defaultValue="templates" className="gap-0">
        <TabsList variant="line" className="px-4">
          <TabsTrigger value="templates">Templates</TabsTrigger>
          <TabsTrigger value="channels">Channels</TabsTrigger>
          <TabsTrigger value="deliveries">Delivery log</TabsTrigger>
          <TabsTrigger value="defaults">Role defaults</TabsTrigger>
        </TabsList>
        <TabsContent value="templates">
          <NotificationTemplates />
        </TabsContent>
        <TabsContent value="channels">
          <NotificationChannels />
        </TabsContent>
        <TabsContent value="deliveries">
          <NotificationDeliveries />
        </TabsContent>
        <TabsContent value="defaults">
          <NotificationDefaults />
        </TabsContent>
      </Tabs>
    </>
  );
}
