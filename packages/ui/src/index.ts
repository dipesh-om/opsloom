// @wb/ui — shadcn/ui components (owned source) + app building blocks.
// Components are imported by deep path: `@wb/ui/components/button`, `@wb/ui/components/sidebar`, …
// This barrel exports `cn` and the app-level blocks.
export { cn } from "./lib/utils";
export { PageHeader, type PageHeaderProps, type Crumb } from "./blocks/page-header";
export { EmptyState, type EmptyStateProps } from "./blocks/empty-state";
export { KeyValue, type KeyValueItem } from "./blocks/key-value";
export { UserAvatar, initials, type AvatarUser } from "./blocks/user-avatar";
export { ThemeToggle, useThemeToggle } from "./blocks/theme-toggle";
export { ThemeProvider } from "./blocks/theme-provider";
