import { Controller, Get, Query } from '@nestjs/common';
import {
  type MyTasksQuery,
  MyTasksQuerySchema,
  type Page,
  PageSchema,
  type RecentRunsQuery,
  RecentRunsQuerySchema,
  type RecentRunDTO,
  RecentRunDTOSchema,
  type TaskCountDTO,
  TaskCountDTOSchema,
  type TaskDTO,
  TaskDTOSchema,
} from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { TasksService } from './tasks.service';

/** My tasks and Recent runs (02 §3, Track D Task 18). Rights are the services': run readability and stage 1 of each transition. */
@Controller('v1')
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  /** GET /v1/workspaces/:ws/my-tasks: member → Page<TaskDTO>, runs the caller can act on, newest activity first */
  @Contract({ query: MyTasksQuerySchema, response: PageSchema(TaskDTOSchema) })
  @Get('workspaces/:ws/my-tasks')
  @TenantWorkspace()
  myTasks(@Query(new ZodValidationPipe(MyTasksQuerySchema)) q: MyTasksQuery): Promise<Page<TaskDTO>> {
    return this.tasks.myTasks(tenantContext(), q);
  }

  /** GET /v1/workspaces/:ws/my-tasks/count: member → TaskCountDTO, how many tasks the caller has (in total and per table), by the list's own scan, capped */
  @Contract({ response: TaskCountDTOSchema })
  @Get('workspaces/:ws/my-tasks/count')
  @TenantWorkspace()
  myTasksCount(): Promise<TaskCountDTO> {
    return this.tasks.countTasks(tenantContext());
  }

  /** GET /v1/workspaces/:ws/recent-runs: member → Page<RecentRunDTO>, runs the caller started, acted on or can act on (readable only) */
  @Contract({ query: RecentRunsQuerySchema, response: PageSchema(RecentRunDTOSchema) })
  @Get('workspaces/:ws/recent-runs')
  @TenantWorkspace()
  recentRuns(@Query(new ZodValidationPipe(RecentRunsQuerySchema)) q: RecentRunsQuery): Promise<Page<RecentRunDTO>> {
    return this.tasks.recentRuns(tenantContext(), q);
  }
}
