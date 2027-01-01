import { Controller, Get } from '@nestjs/common';
import { type PlatformMetricsDTO, PlatformMetricsDTOSchema, type SystemHealthDTO, SystemHealthDTOSchema } from '@wb/types';
import { Contract } from '../../common/contract';
import { platformContext } from './platform-context';
import { PlatformRoute } from './platform-route.decorator';
import { PlatformSystemService } from './system.service';

/** System health and the metrics snapshot (D6): aggregate, no workspace-private data; every platform role may read them. */
@Controller('v1/platform/system')
export class PlatformSystemController {
  constructor(private readonly system: PlatformSystemService) {}

  /** GET /v1/platform/system/health: `view_platform` → SystemHealthDTO (a failed part is reported inside it, never a 5xx). */
  @Get('health')
  @Contract({ response: SystemHealthDTOSchema })
  @PlatformRoute('view_platform', { action: 'system.health' })
  health(): Promise<SystemHealthDTO> {
    return this.system.health(platformContext());
  }

  /** GET /v1/platform/system/metrics: `view_platform` → PlatformMetricsDTO (rates over the last minute, from the app's own counters). */
  @Get('metrics')
  @Contract({ response: PlatformMetricsDTOSchema })
  @PlatformRoute('view_platform', { action: 'system.metrics' })
  metrics(): Promise<PlatformMetricsDTO> {
    return this.system.metricsSnapshot(platformContext());
  }
}
