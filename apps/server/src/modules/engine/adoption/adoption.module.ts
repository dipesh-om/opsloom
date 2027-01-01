import { Module } from '@nestjs/common';
import { TablesModule } from '../../tables/tables.module';
import { PipelineModule } from '../pipeline/pipeline.module';
import { TimersModule } from '../timers/timers.module';
import { AdoptRunService } from './adopt-run.service';
import { ImportHistoryService } from './import-history.service';

/** CE-M2: adopting a run at a state for an imported row. Reached only through `EngineService.adoptRuns`. */
@Module({ imports: [PipelineModule, TimersModule, TablesModule], providers: [AdoptRunService, ImportHistoryService], exports: [AdoptRunService, ImportHistoryService] })
export class AdoptionModule {}
