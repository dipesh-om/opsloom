// Jest test sequencer for the int config: `--shard=N/M` picks the files from shard-map.json (see shard-plan.mjs) instead of
// jest's equal-count sha1 slices. Everything but `shard` is jest's default sequencer.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import Sequencer from '@jest/test-sequencer';
import { shardOf } from './shard-plan.mjs';

const map = JSON.parse(readFileSync(path.join(import.meta.dirname, 'shard-map.json'), 'utf8')).files;

// @jest/test-sequencer is CommonJS: the class is `default` under native ESM interop and the module itself otherwise
const Base = Sequencer.default ?? Sequencer;

export default class MapSequencer extends Base {
  shard(tests, { shardIndex, shardCount }) {
    return tests.filter((t) => {
      const rel = path.posix.relative(t.context.config.rootDir.split(path.sep).join('/'), t.path.split(path.sep).join('/'));
      return shardOf(rel, map, shardCount) === shardIndex;
    });
  }
}
