// MultiWA Gateway - Webhooks Controller
// apps/api/src/modules/webhooks/webhooks.controller.ts

import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiSecurity, ApiQuery, ApiConflictResponse } from '@nestjs/swagger';
import { WebhooksService } from './webhooks.service';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequireScope } from '../auth/decorators/require-scope.decorator';
import { ADMIN_ROLES } from '../auth/roles';
import { TenantGuard } from '../../common/tenant/tenant.guard';
import { RequireTenant } from '../../common/tenant/require-tenant.decorator';
import { CreateWebhookDto, ListWebhookDeliveriesQueryDto, UpdateWebhookDto } from './dto';
import { ApiAuthErrors, ApiValidationError, ApiNotFound } from '../../common/decorators/api-responses';

// Owners and admins only, reads included: a webhook carries its signing secret and custom headers.
@ApiTags('Webhooks')
@Controller('webhooks')
@UseGuards(JwtOrApiKeyGuard, TenantGuard)
@Roles(...ADMIN_ROLES)
@RequireScope('webhooks:write')
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class WebhooksController {
  constructor(private readonly service: WebhooksService) {}

  @Post()
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({
    summary: 'Create a webhook endpoint',
    description:
      'Registers a webhook subscription for the given profile so that selected events are delivered to the target URL.',
  })
  @ApiValidationError()
  @ApiNotFound('Profile')
  async create(@Body() dto: CreateWebhookDto) {
    return this.service.create(dto);
  }

  @Get()
  @RequireScope('webhooks:read')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'List webhooks for a profile' })
  @ApiQuery({ name: 'profileId', required: true })
  async findAll(@Query('profileId') profileId: string) {
    return this.service.findAll(profileId);
  }

  @Get(':id')
  @RequireScope('webhooks:read')
  @RequireTenant({ from: 'param', key: 'id', resource: 'webhook' })
  @ApiOperation({ summary: 'Get webhook by ID' })
  @ApiNotFound('Webhook')
  async findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Put(':id')
  @RequireTenant({ from: 'param', key: 'id', resource: 'webhook' })
  @ApiOperation({ summary: 'Update webhook' })
  @ApiValidationError()
  @ApiNotFound('Webhook')
  async update(@Param('id') id: string, @Body() dto: UpdateWebhookDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  @RequireTenant({ from: 'param', key: 'id', resource: 'webhook' })
  @ApiOperation({ summary: 'Delete webhook' })
  @ApiNotFound('Webhook')
  async delete(@Param('id') id: string) {
    return this.service.delete(id);
  }

  @Post(':id/test')
  @RequireTenant({ from: 'param', key: 'id', resource: 'webhook' })
  @ApiOperation({
    summary: 'Test webhook delivery',
    description: 'Sends a sample event to the webhook target URL to verify connectivity and signature handling.',
  })
  @ApiNotFound('Webhook')
  async test(@Param('id') id: string) {
    return this.service.testDelivery(id);
  }

  @Get(':id/deliveries')
  @RequireScope('webhooks:read')
  @RequireTenant({ from: 'param', key: 'id', resource: 'webhook' })
  @ApiOperation({
    summary: "List the webhook's delivery attempts",
    description:
      'Every attempt the log keeps (WEBHOOK_LOG_RETENTION_DAYS), the latest first: the event, the HTTP status (null when no ' +
      "answer came), the first 1,000 characters of the answer or of the error, the payload as logged, and whether it can be " +
      'sent again. Pass `nextCursor` as `cursor` for the next page.',
  })
  @ApiValidationError()
  @ApiNotFound('Webhook')
  async deliveries(@Param('id') id: string, @Query() query: ListWebhookDeliveriesQueryDto) {
    return this.service.listDeliveries(id, query);
  }

  @Post(':id/deliveries/:deliveryId/redeliver')
  @HttpCode(200)
  @RequireTenant({ from: 'param', key: 'id', resource: 'webhook' })
  @ApiOperation({
    summary: 'Send a delivery again',
    description:
      "Sends the logged delivery's event and payload to the webhook's URL again, once, signed and logged as a new attempt, " +
      'and answers `success`, `statusCode` and the start of the answer. A delivery whose payload the log did not keep in ' +
      'full (WEBHOOK_LOG_PAYLOAD_MAX_BYTES) is a 409.',
  })
  @ApiNotFound('Webhook or delivery')
  @ApiConflictResponse({ description: 'The log did not keep the payload in full, so it cannot be sent again.' })
  async redeliver(@Param('id') id: string, @Param('deliveryId') deliveryId: string) {
    return this.service.redeliver(id, deliveryId);
  }
}
