// MultiWA Gateway - Autoreply Controller
// apps/api/src/modules/autoreply/autoreply.controller.ts

import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiSecurity, ApiQuery } from '@nestjs/swagger';
import { AutoreplyService } from './autoreply.service';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ADMIN_ROLES } from '../auth/roles';
import { TenantGuard } from '../../common/tenant/tenant.guard';
import { RequireTenant } from '../../common/tenant/require-tenant.decorator';
import { CreateAutoreplyDto, UpdateAutoreplyDto, QuickReplyDto, UpdateQuickReplyDto, WebhookReplyConfigDto, AiHookConfigDto } from './dto';
import { ApiAuthErrors, ApiValidationError, ApiNotFound } from '../../common/decorators/api-responses';

// Keyword autoreplies are Automation rows, so their :id routes are tenant-checked against the 'automation' resource;
// quick replies are rows of their own ('quickReply').
@ApiTags('Autoreply')
@Controller('autoreply')
@UseGuards(JwtOrApiKeyGuard, TenantGuard)
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class AutoreplyController {
  constructor(private readonly service: AutoreplyService) {}

  // Quick Replies (preset responses)
  @Post('quick-replies')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Create quick reply preset' })
  @ApiValidationError()
  async createQuickReply(@Body() dto: QuickReplyDto) {
    return this.service.createQuickReply(dto);
  }

  @Get('quick-replies')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'List quick replies' })
  @ApiQuery({ name: 'profileId', required: true })
  async listQuickReplies(@Query('profileId') profileId: string) {
    return this.service.listQuickReplies(profileId);
  }

  @Put('quick-replies/:id')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'quickReply' })
  @ApiOperation({ summary: 'Update quick reply' })
  @ApiNotFound('Quick reply')
  @ApiValidationError()
  async updateQuickReply(@Param('id') id: string, @Body() dto: UpdateQuickReplyDto) {
    return this.service.updateQuickReply(id, dto);
  }

  @Delete('quick-replies/:id')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'quickReply' })
  @ApiOperation({ summary: 'Delete quick reply' })
  @ApiNotFound('Quick reply')
  async deleteQuickReply(@Param('id') id: string) {
    return this.service.deleteQuickReply(id);
  }

  // Keyword Autoreplies (simple version of automation)
  @Post()
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Create keyword autoreply' })
  @ApiValidationError()
  async create(@Body() dto: CreateAutoreplyDto) {
    return this.service.create(dto);
  }

  @Get()
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'List keyword autoreplies' })
  @ApiQuery({ name: 'profileId', required: true })
  async findAll(@Query('profileId') profileId: string) {
    return this.service.findAll(profileId);
  }

  @Get(':id')
  @RequireTenant({ from: 'param', key: 'id', resource: 'automation' })
  @ApiOperation({ summary: 'Get autoreply by ID' })
  @ApiNotFound('Autoreply')
  async findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Put(':id')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'automation' })
  @ApiOperation({ summary: 'Update autoreply' })
  @ApiNotFound('Autoreply')
  @ApiValidationError()
  async update(@Param('id') id: string, @Body() dto: UpdateAutoreplyDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'automation' })
  @ApiOperation({ summary: 'Delete autoreply' })
  @ApiNotFound('Autoreply')
  async delete(@Param('id') id: string) {
    return this.service.delete(id);
  }

  @Put(':id/toggle')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'automation' })
  @ApiOperation({ summary: 'Toggle autoreply on/off' })
  @ApiNotFound('Autoreply')
  async toggle(@Param('id') id: string) {
    return this.service.toggle(id);
  }

  // Webhook Dynamic Reply
  @Post('webhook-reply')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Configure webhook for dynamic replies' })
  @ApiValidationError()
  async configureWebhookReply(@Body() body: WebhookReplyConfigDto) {
    return this.service.configureWebhookReply(body.profileId, body.webhookUrl, body.enabled);
  }

  @Get('webhook-reply/:profileId')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Get webhook reply configuration' })
  @ApiNotFound('Profile')
  async getWebhookReply(@Param('profileId') profileId: string) {
    return this.service.getWebhookReply(profileId);
  }

  // AI Bot Hook
  @Post('ai-hook')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: "Configure the profile's AI hook (the server's OpenAI key; prompt and model per profile)" })
  @ApiValidationError()
  async configureAiHook(@Body() body: AiHookConfigDto) {
    return this.service.configureAiHook(body);
  }

  @Get('ai-hook/:profileId')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Get AI hook configuration' })
  @ApiNotFound('Profile')
  async getAiHook(@Param('profileId') profileId: string) {
    return this.service.getAiHook(profileId);
  }
}
