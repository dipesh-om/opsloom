#!/usr/bin/env node
import { runBin } from '../src/bin.ts';

await runBin(process.argv.slice(2));
