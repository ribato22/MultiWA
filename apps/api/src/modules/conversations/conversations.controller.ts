// MultiWA Gateway - Conversations Controller
// apps/api/src/modules/conversations/conversations.controller.ts

import { Body, Controller, ForbiddenException, Get, Put, Patch, Delete, Param, Query, UseGuards, Request } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiSecurity, ApiQuery } from '@nestjs/swagger';
import { ConversationsService } from './conversations.service';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { apiKeyLacksScope } from '../auth/guards/api-key-scope.guard';
import { RequireScope } from '../auth/decorators/require-scope.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ADMIN_ROLES, AGENT_ROLES } from '../auth/roles';
import { TenantGuard } from '../../common/tenant/tenant.guard';
import { RequireTenant } from '../../common/tenant/require-tenant.decorator';
import { ApiAuthErrors, ApiNotFound, ApiValidationError } from '../../common/decorators/api-responses';
import { CONVERSATION_STATUSES, UpdateConversationDto } from './dto';

@ApiTags('Conversations')
@Controller('conversations')
// A conversation's reads answer its messages, so an API key with a scope list needs the messages scopes here, as on
// /messages: messages:write by default, messages:read for the reads.
@UseGuards(JwtOrApiKeyGuard, TenantGuard)
@RequireScope('messages:write')
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class ConversationsController {
  constructor(private readonly service: ConversationsService) {}

  @Get()
  @RequireScope('messages:read')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile', optional: true })
  @ApiOperation({ summary: "List a profile's conversations, or those of every profile you can list" })
  @ApiQuery({
    name: 'profileId',
    required: false,
    description:
      'The profile whose chats to list. Without it, the chats of every profile GET /profiles lists for you, the latest first ' +
      'across them, each with its `profile` (`id`, `displayName`, `phoneNumber`); an API key with a scope list needs profiles:read too.',
  })
  @ApiQuery({ name: 'type', required: false, enum: ['user', 'group', 'broadcast'] })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  @ApiQuery({ name: 'search', required: false, description: "Only the chats whose name, contact's name or number holds this text (case-insensitive)." })
  @ApiQuery({ name: 'status', required: false, enum: [...CONVERSATION_STATUSES], description: 'Only the chats of this team-inbox status.' })
  @ApiQuery({ name: 'assignee', required: false, description: "Only the chats assigned to this user id, to the caller (`me`), or to nobody (`unassigned`)." })
  async findAll(
    @Request() req: any,
    @Query('profileId') profileId?: string,
    @Query('type') type?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('assignee') assignee?: string,
  ) {
    // Every profile's chats name the profiles, which an API key reads only with profiles:read (GET /profiles).
    if (!profileId && apiKeyLacksScope(req.user, 'profiles:read')) {
      throw new ForbiddenException('API key missing required scope(s): profiles:read');
    }
    return this.service.findAll(profileId || undefined, {
      type, limit, offset, search, status, assignee, userId: req.user?.id, organizationId: req.user?.organizationId,
    });
  }

  // NOTE: must be declared BEFORE @Get(':id') so the literal path isn't captured by :id.
  @Get('unread-count')
  @RequireScope('messages:read')
  @ApiOperation({ summary: 'Unread message count across the org, and per profile (`byProfile`) for a caller who can list the profiles' })
  async unreadCount(@Request() req: any) {
    const { count, byProfile } = await this.service.getOrgUnreadCount(req.user.organizationId);
    // The profiles' ids, which an API key reads only with profiles:read (GET /profiles).
    return apiKeyLacksScope(req.user, 'profiles:read') ? { count } : { count, byProfile };
  }

  @Get(':id')
  @RequireScope('messages:read')
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Get conversation with messages' })
  @ApiNotFound('Conversation')
  @ApiQuery({ name: 'messageLimit', required: false })
  async findOne(
    @Param('id') id: string,
    @Query('messageLimit') messageLimit?: number,
  ) {
    return this.service.findOne(id, messageLimit);
  }

  @Patch(':id')
  @Roles(...AGENT_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Set the team-inbox status (open, pending, snoozed, resolved) or the assignee' })
  @ApiNotFound('Conversation')
  @ApiValidationError()
  async update(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateConversationDto) {
    return this.service.update(id, dto, req.user?.id);
  }

  @Put(':id/read')
  @Roles(...AGENT_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Mark conversation as read' })
  @ApiNotFound('Conversation')
  async markAsRead(@Param('id') id: string) {
    return this.service.markAsRead(id);
  }

  @Put(':id/archive')
  @Roles(...AGENT_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Archive conversation' })
  @ApiNotFound('Conversation')
  async archive(@Param('id') id: string) {
    return this.service.archive(id);
  }

  @Put(':id/unarchive')
  @Roles(...AGENT_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Unarchive conversation' })
  @ApiNotFound('Conversation')
  async unarchive(@Param('id') id: string) {
    return this.service.unarchive(id);
  }

  @Put(':id/mute')
  @Roles(...AGENT_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Toggle mute conversation' })
  @ApiNotFound('Conversation')
  async toggleMute(@Param('id') id: string) {
    return this.service.toggleMute(id);
  }

  @Put(':id/pin')
  @Roles(...AGENT_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Toggle pin conversation' })
  @ApiNotFound('Conversation')
  async togglePin(@Param('id') id: string) {
    return this.service.togglePin(id);
  }

  @Delete(':id/messages')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Clear all messages in conversation' })
  @ApiNotFound('Conversation')
  async clearMessages(@Param('id') id: string) {
    return this.service.clearMessages(id);
  }

  @Delete(':id')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Delete conversation and messages' })
  @ApiNotFound('Conversation')
  async delete(@Param('id') id: string) {
    return this.service.delete(id);
  }

  @Get(':id/messages')
  @RequireScope('messages:read')
  @RequireTenant({ from: 'param', key: 'id', resource: 'conversation' })
  @ApiOperation({ summary: 'Get messages in conversation' })
  @ApiNotFound('Conversation')
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'before', required: false, description: 'Get messages before this ID' })
  async getMessages(
    @Param('id') id: string,
    @Query('limit') limit?: number,
    @Query('before') before?: string,
  ) {
    return this.service.getMessages(id, { limit, before });
  }
}
