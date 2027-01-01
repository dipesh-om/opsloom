import { Controller, Get, Res } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TenantGuard } from '../tenant/tenant.guard';
import { assertBreakGlassMethodCheck, usesRawResponse } from './break-glass';

@Controller()
class Probe {
  @Get('a') plain(): string {
    return 'x';
  }
  @Get('b') raw(@Res() _res: unknown): void {}
  @Get('c') pass(@Res({ passthrough: true }) _res: unknown): string {
    return 'x';
  }
}

describe('[security] break-glass boot and streaming guards', () => {
  test('usesRawResponse: @Res() yes; passthrough and plain handlers no', () => {
    const p = Probe.prototype;
    expect([usesRawResponse(p, 'plain'), usesRawResponse(p, 'raw'), usesRawResponse(p, 'pass')]).toEqual([false, true, false]);
  });

  test('the real export route (@Res()) is detected', async () => {
    const { QueryController } = await import('../rows/query/query.controller');
    expect(usesRawResponse(QueryController.prototype, 'exportCsv')).toBe(true);
  });

  test('assertBreakGlassMethodCheck throws in production unless true', () => {
    expect(() => assertBreakGlassMethodCheck(false, 'production')).toThrow(/BREAK_GLASS_METHOD_CHECK/);
    expect(() => assertBreakGlassMethodCheck(undefined, 'production')).toThrow();
    expect(() => assertBreakGlassMethodCheck(true, 'production')).not.toThrow();
    expect(() => assertBreakGlassMethodCheck(false, 'test')).not.toThrow();
  });

  test('TenantGuard refuses to boot with the method check off in production', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => new TenantGuard(new Reflector(), {} as never, undefined, false)).toThrow(/BREAK_GLASS_METHOD_CHECK/);
      expect(() => new TenantGuard(new Reflector(), {} as never, undefined, true)).not.toThrow();
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
