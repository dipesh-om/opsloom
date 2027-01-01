// Tiny static server for storybook-static (no deps). Usage: node visual/serve.mjs <port>
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../storybook-static", import.meta.url)));
const port = Number(process.argv[2] ?? 57410);
if (!existsSync(join(root, "index.json"))) {
  console.error(`storybook-static/index.json missing: run "npm run build-storybook -w @wb/ui" first`);
  process.exit(1);
}
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".woff": "font/woff", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".map": "application/json" };
createServer((req, res) => {
  let path;
  try {
    path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  } catch {
    res.writeHead(400).end("bad request");
    return;
  }
  let file = join(root, path);
  if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403).end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) { res.writeHead(404).end("not found"); return; }
  const stream = createReadStream(file);
  stream.on("error", (err) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(err.code === "ENOENT" ? 404 : 500).end(err.code === "ENOENT" ? "not found" : "read error");
  });
  stream.on("open", () => res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }));
  stream.pipe(res);
}).listen(port, "127.0.0.1");
