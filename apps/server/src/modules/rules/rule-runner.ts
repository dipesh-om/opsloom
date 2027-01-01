import { Injectable } from '@nestjs/common';
import { runRule, type RuleSource, type RuleVersionLike } from '@wb/logic';
import type { RuleTrace } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { FunctionPool } from '../functions/pool';
import { calleesOf, RuleResolver } from './rule-resolver';

/**
 * Runs a rule version on the server (Track R Task 24): the callees of its body are preloaded through `RuleResolver`
 * (so the evaluation itself is synchronous and stays inside the caller's transaction), code rules go to the
 * `FunctionPool`. A draft is run the same way as a published version: `version` is any `RuleVersionLike`.
 */
@Injectable()
export class RuleRunner {
  constructor(
    private readonly resolver: RuleResolver,
    private readonly pool: FunctionPool,
  ) {}

  /** The source for `version`'s own callees as of `asOf`. */
  source(tx: Transaction<DB>, workspaceId: string, version: RuleVersionLike, asOf: string): Promise<RuleSource> {
    const roots = calleesOf(version.definition.body).map((c) => ({ ref: c.version === undefined ? { key: c.key } : { key: c.key, version: c.version }, asOf }));
    return this.resolver.sourceFor(tx, workspaceId, roots);
  }

  async run(
    tx: Transaction<DB>,
    workspaceId: string,
    version: RuleVersionLike,
    input: Record<string, unknown>,
    asOf: string,
    opts: { trace: boolean; abortOnInfrastructure?: boolean },
  ): Promise<RuleTrace> {
    // A code rule runs in the pool without touching the database; a statement first keeps the transaction from going
    // idle past `idle_in_transaction_session_timeout` (10 s) across a long run of tests (200 at up to 1 s each).
    if (version.definition.kind === 'code') await sql`select 1`.execute(tx);
    const rules = version.definition.kind === 'code' ? undefined : await this.source(tx, workspaceId, version, asOf);
    // `runRule` turns anything the code runner throws into the rule's own `code_error`. With `abortOnInfrastructure` a failure
    // of the runner itself (it threw, or the pool says a worker could not start or the host is closed; a timeout or a crash while running the rule is the rule's own `code_timeout` or `code_error`)
    // is not the rule's fault: the call throws a retryable `not_ready` instead of returning a trace.
    let infrastructure = false;
    const trace = await runRule(version, input, {
      asOf,
      trace: opts.trace,
      ...(rules ? { rules } : {}),
      runner: async (req) => {
        let res;
        try {
          res = await this.pool.run(req);
        } catch (e) {
          infrastructure = true;
          throw e;
        }
        if (!res.ok && res.error.infra) infrastructure = true;
        return res;
      },
    });
    if (infrastructure && opts.abortOnInfrastructure) throw new PlatformError('not_ready', 'The code runner is not available right now; try again shortly');
    return trace;
  }
}
