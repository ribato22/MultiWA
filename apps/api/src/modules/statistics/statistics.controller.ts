// MultiWA Gateway - Statistics Controller
// apps/api/src/modules/statistics/statistics.controller.ts

import { BadRequestException, Controller, Get, Query, Request, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiSecurity, ApiQuery } from '@nestjs/swagger';
import { StatisticsService } from './statistics.service';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { TenantGuard } from '../../common/tenant/tenant.guard';
import { RequireTenant } from '../../common/tenant/require-tenant.decorator';
import { ApiAuthErrors, ApiNotFound } from '../../common/decorators/api-responses';

const DAY_MS = 24 * 60 * 60 * 1000;
const GRANULARITIES = ['hour', 'day', 'week'] as const;

/** The dates a query asks for, or the last `days` days up to now. A date that is not one is a 400, not Prisma's 500. */
function rangeOf(startDate: string | undefined, endDate: string | undefined, days: number) {
  const date = (value: string | undefined, name: string, otherwise: Date) => {
    if (!value) return otherwise;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new BadRequestException(`${name} must be a date, such as 2026-12-01 or 2026-12-01T09:00:00Z`);
    return parsed;
  };
  return { startDate: date(startDate, 'startDate', new Date(Date.now() - days * DAY_MS)), endDate: date(endDate, 'endDate', new Date()) };
}

@ApiTags('Statistics')
@Controller('statistics')
@UseGuards(JwtOrApiKeyGuard, TenantGuard)
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class StatisticsController {
  constructor(private readonly service: StatisticsService) {}

  @Get('dashboard')
  @ApiOperation({
    summary: 'Get organization dashboard overview',
    description:
      'Aggregated, organization-scoped metrics for the dashboard. Always scoped to the caller’s own organization — no client-supplied id is trusted.',
  })
  async getDashboard(@Request() req: any) {
    // Always scope to the caller's own organization — never trust a client-supplied id.
    return this.service.getDashboard(req.user.organizationId);
  }

  @Get('messages')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Get message statistics',
    description:
      'Per-profile message counts and breakdowns. Defaults to the last 30 days when `startDate`/`endDate` are omitted.',
  })
  @ApiNotFound('Profile')
  @ApiQuery({ name: 'profileId', required: true })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  async getMessageStats(
    @Query('profileId') profileId: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const range = rangeOf(startDate, endDate, 30);
    return this.service.getMessageStats(profileId, range);
  }

  @Get('messages/trend')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Get message trend over time',
    description:
      'Time-bucketed message counts for a profile. Bucket size is controlled by `granularity` (defaults to `day`); range defaults to the last 30 days.',
  })
  @ApiNotFound('Profile')
  @ApiQuery({ name: 'profileId', required: true })
  @ApiQuery({ name: 'granularity', required: false, enum: [...GRANULARITIES] })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  async getMessageTrend(
    @Query('profileId') profileId: string,
    @Query('granularity') granularity?: 'hour' | 'day' | 'week',
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const range = rangeOf(startDate, endDate, 30);
    if (granularity && !GRANULARITIES.includes(granularity)) throw new BadRequestException('granularity must be hour, day or week');
    return this.service.getMessageTrend(profileId, range, granularity || 'day');
  }

  @Get('contacts')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Get contact statistics',
    description: 'Aggregate contact counts and segmentation for a single profile.',
  })
  @ApiNotFound('Profile')
  @ApiQuery({ name: 'profileId', required: true })
  async getContactStats(@Query('profileId') profileId: string) {
    return this.service.getContactStats(profileId);
  }

  @Get('broadcasts')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Get broadcast statistics',
    description: 'Delivery and engagement metrics for broadcast campaigns sent from a profile.',
  })
  @ApiNotFound('Profile')
  @ApiQuery({ name: 'profileId', required: true })
  async getBroadcastStats(@Query('profileId') profileId: string) {
    return this.service.getBroadcastStats(profileId);
  }

  @Get('automations')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Get automation statistics',
    description: 'Execution counts and outcomes for automation flows tied to a profile.',
  })
  @ApiNotFound('Profile')
  @ApiQuery({ name: 'profileId', required: true })
  async getAutomationStats(@Query('profileId') profileId: string) {
    return this.service.getAutomationStats(profileId);
  }

  @Get('response-time')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Get response time analytics',
    description:
      'Reply-latency analytics for a profile. Defaults to the last 7 days when `startDate`/`endDate` are omitted.',
  })
  @ApiNotFound('Profile')
  @ApiQuery({ name: 'profileId', required: true })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  async getResponseTimeStats(
    @Query('profileId') profileId: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const range = rangeOf(startDate, endDate, 7);
    return this.service.getResponseTimeStats(profileId, range);
  }
}
