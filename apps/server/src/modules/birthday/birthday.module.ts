import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { LedgerModule } from '../ledger/ledger.module';
import { TablesModule } from '../tables/tables.module';
import { BirthdayRuleService } from './birthday-rule.service';

/** Q19: the birthday rule's daily tick (see BirthdayRuleService). */
@Module({ imports: [LedgerModule, IntegrationsModule, TablesModule], providers: [BirthdayRuleService], exports: [BirthdayRuleService] })
export class BirthdayModule {}
