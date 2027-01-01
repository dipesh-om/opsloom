import { Body, Controller, Get, Patch } from '@nestjs/common';
import {
  type ProfileDTO,
  ProfileDTOSchema,
  type UpdateProfileRequest,
  UpdateProfileRequestSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { requireUserActor } from '../tenant/tenant.service';
import { PickKeysPipe } from './member-pipes';
import { ProfileService } from './profile.service';

/** `GET/PATCH /v1/profile` (C12): the caller's own profile; signed in, no TenantGuard. */
@Controller('v1/profile')
export class ProfileController {
  constructor(private readonly profiles: ProfileService) {}

  @Get()
  @Contract({ response: ProfileDTOSchema })
  get(): Promise<ProfileDTO> {
    return this.profiles.get(requireUserActor());
  }

  /** Fields other than `fullName`, `email`, `avatarUrl` are ignored (plan Task 5), then the strict schema parses the rest. */
  @Patch()
  @Contract({ body: UpdateProfileRequestSchema, response: ProfileDTOSchema })
  update(
    @Body(new PickKeysPipe(Object.keys(UpdateProfileRequestSchema.shape)), new ZodValidationPipe(UpdateProfileRequestSchema)) body: UpdateProfileRequest,
  ): Promise<ProfileDTO> {
    return this.profiles.update(requireUserActor(), body);
  }
}
