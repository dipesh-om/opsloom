// Writes visual/stories.manifest.json (sorted story ids from the built index.json). Run by `docker.sh update`.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { storyIdsFromIndex } from "./stories.ts";

const here = dirname(fileURLToPath(import.meta.url));
const index = JSON.parse(readFileSync(join(here, "..", "storybook-static", "index.json"), "utf8"));
const ids = storyIdsFromIndex(index);
writeFileSync(join(here, "stories.manifest.json"), `${JSON.stringify(ids, null, 2)}\n`);
console.log(`stories.manifest.json: ${ids.length} stories`);
