import { Injectable } from '@nestjs/common';

@Injectable()
export class RoleGuard {
  canActivate(): boolean {
    return true;
  }
}
