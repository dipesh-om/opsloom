import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from './auth.guard.ts';
import { RoleGuard } from './role.guard.ts';
import { OrdersService } from './orders.service.ts';

@Controller('v1/orders')
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get(':id')
  get(@Param('id') id: string) {
    return this.orders.findOne(id);
  }

  @Post()
  @UseGuards(RoleGuard)
  create(@Body() body: unknown) {
    return this.orders.place(body);
  }
}
