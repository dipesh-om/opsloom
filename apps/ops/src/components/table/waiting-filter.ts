/** The ops table's "Waiting on me" filter lives in the URL (`?waiting=me`), so the link can be shared and Back works. It is not part of a saved view. */
export const WAITING_PARAM = "waiting";
export const WAITING_VALUE = "me";

/** The table's own link with the filter on: the sidebar badge, Home and the module overview link here. */
export const waitingHref = (tableHref: string): string => `${tableHref}?${WAITING_PARAM}=${WAITING_VALUE}`;

export const isWaitingOnMe = (sp: URLSearchParams): boolean => sp.get(WAITING_PARAM) === WAITING_VALUE;

export function withoutWaiting(search: string): URLSearchParams {
  const sp = new URLSearchParams(search);
  sp.delete(WAITING_PARAM);
  return sp;
}

export function withWaiting(search: string): URLSearchParams {
  const sp = new URLSearchParams(search);
  sp.set(WAITING_PARAM, WAITING_VALUE);
  return sp;
}
