// `modules/access/scope` as named in 02-interfaces §3 (03 "Track K notes": the plan's scope/ directory re-exports).
export { evalHubScope, hubScopeBadOps, hubScopeVarPaths, HUB_SCOPE_MESSAGE, HUB_SCOPE_OPS } from './hub-scope';
export { evalScope, scopeActor, type ScopeRoot } from './evaluate';
export { ActorParam, ACTOR_PARAM_BRAND, bindActor, compileScope, validateScope } from './compile';
export { assertDerivedPlacement, assertNoRuleCalls, findRuleCall, scopeRefs, type ScopeRefs } from './refs';
export { actorWithDerivedLists, resolveDerivedLists } from './derived';
