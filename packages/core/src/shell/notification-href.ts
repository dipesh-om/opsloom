// Maps a stored notification link to a URL in the current app (pure; used by nav-notifications.tsx).
import { builderUrl } from "../urls.ts";

/**
 * Maps a stored notification link to a URL in the current app. Engine notifications link to builder run pages
 * (`/w/<ws>/runs/<run>`); in the ops app those open the record via `/<ws>/r/<run>`.
 */
export function notificationHref(link: string | null, app: "builder" | "ops"): string | null {
  if (!link) return null;
  if (/^https?:\/\//.test(link)) return link;
  // the server links platform-access notices as /workspaces/<id>/settings/platform-access; the page lives in the builder
  const access = /^\/workspaces\/([^/?#]+)\/settings\/platform-access(?=[/?#]|$)/.exec(link);
  if (access) {
    const path = `/w/${access[1]}/settings/platform-access`;
    return app === "ops" ? builderUrl(path) : path;
  }
  const run = /^\/w\/([^/]+)\/runs\/([^/?#]+)/.exec(link);
  if (app === "ops") {
    if (run) return `/${run[1]}/r/${run[2]}`;
    if (link.startsWith("/ops/")) return link.slice(4);
    if (link.startsWith("/w/")) return builderUrl(link);
    return link;
  }
  if (link.startsWith("/ops/")) return null;
  return link;
}
