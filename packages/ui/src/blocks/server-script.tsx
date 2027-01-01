/**
 * An inline script in the HTML the server sends, that React never creates as a `<script>` element in the browser.
 *
 * The script is the CONTENT of a hidden wrapper (`innerHTML`), not an element React builds. React logs "Encountered a script tag while
 * rendering React component" whenever it creates a `<script>` on the client, and on a not-found response in development Next renders the
 * root layout in the browser from the server's payload (a bare `<script>` there warns, server component or not). Setting `innerHTML` is not
 * that: the browser does not run scripts set that way, and none is needed there, because the server HTML already ran this one before first paint.
 *
 * Not Next's `<Script strategy="beforeInteractive">` (measured, Next 16.3, App Router): its inline form queues the code on
 * `self.__next_s`, which runs after Next's bootstrap, i.e. after first paint (a flash), and it still creates a `<script>` on the client.
 */
export function ServerScript({ code }: { code: string }) {
  // `</script` inside the code would end the element early; the init scripts are fixed strings without it, and this keeps it so.
  const html = `<script>${code.replaceAll("</script", "<\\/script")}</script>`;
  return <div hidden suppressHydrationWarning dangerouslySetInnerHTML={{ __html: html }} />;
}
