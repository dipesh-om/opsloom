import type { PlanCheck } from '../plan/checks';
import { functionsRerunCheck } from './functions-rerun.check';
import { replayCheck } from './replay.check';
import { rulesImpactCheck } from './rules-impact.check';
import { liveStateCheck } from './live-state.check';

/** The checks that judge a plan against what ran before (task 23), in the order they report. Registered in `BUILT_IN_CHECKS`. */
export const SHADOW_CHECKS: readonly PlanCheck[] = [liveStateCheck, replayCheck, rulesImpactCheck, functionsRerunCheck];
