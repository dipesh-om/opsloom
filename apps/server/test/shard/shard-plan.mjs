// Which of the N int shards runs a spec file. Pure and deterministic: the answer for a file depends only on
// (its path, the map, the shard count), never on the other files, so the shards cover every file exactly once by construction.
//
// A file listed in shard-map.json goes to the shard the map names (the map is built from recorded CI durations so the shards take
// about the same time). A file the map does not list, or lists for a shard number above the count, falls back to the sha1 of its path
// (the same hash jest's own sharding uses) modulo the count: it still runs, in some shard, just without the balancing.
import { createHash } from 'node:crypto';

/** The shard (1-based) of one spec path, relative to the server root with `/` separators. */
export function shardOf(file, map, shardCount) {
  const entry = map[file];
  const listed = Array.isArray(entry) ? entry[0] : undefined;
  if (Number.isInteger(listed) && listed >= 1 && listed <= shardCount) return listed;
  return (Number.parseInt(createHash('sha1').update(file).digest('hex').slice(0, 8), 16) % shardCount) + 1;
}

/** The files of shard `shardIndex` (1-based) out of `shardCount`, in a stable order. */
export function filesForShard(files, map, { shardIndex, shardCount }) {
  return files.filter((f) => shardOf(f, map, shardCount) === shardIndex).sort();
}
