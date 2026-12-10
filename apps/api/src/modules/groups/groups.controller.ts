// MultiWA Gateway - Groups Controller
// apps/api/src/modules/groups/groups.controller.ts

import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiSecurity, ApiParam, ApiQuery } from '@nestjs/swagger';
import { ApiAuthErrors, ApiValidationError, ApiNotFound } from '../../common/decorators/api-responses';
import { GroupsService } from './groups.service';
import {
  CreateGroupDto,
  UpdateGroupDto,
  AddParticipantsDto,
  RemoveParticipantsDto,
  PromoteParticipantsDto,
  DemoteParticipantsDto,
} from './dto';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequireScope } from '../auth/decorators/require-scope.decorator';
import { ADMIN_ROLES } from '../auth/roles';
import { TenantGuard } from '../../common/tenant/tenant.guard';
import { RequireTenant } from '../../common/tenant/require-tenant.decorator';

@ApiTags('Groups')
@Controller('groups')
@UseGuards(JwtOrApiKeyGuard, TenantGuard)
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class GroupsController {
  constructor(private readonly groupsService: GroupsService) {}

  @Get('profile/:profileId')
  @RequireScope('contacts:read')
  @RequireTenant({ from: 'param', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Get all groups for a profile' })
  @ApiParam({ name: 'profileId', description: 'Profile ID' })
  async getAll(@Param('profileId') profileId: string) {
    return this.groupsService.getAll(profileId);
  }

  @Get(':groupId')
  @RequireScope('contacts:read')
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Get detailed group info including participants' })
  @ApiParam({ name: 'groupId', description: 'Group ID (e.g., 628xxx-xxx@g.us)' })
  @ApiQuery({ name: 'profileId', required: true })
  @ApiNotFound('Group')
  async getById(
    @Param('groupId') groupId: string,
    @Query('profileId') profileId: string,
  ) {
    return this.groupsService.getById(profileId, groupId);
  }

  @Post()
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Create a new WhatsApp group' })
  @ApiValidationError()
  async create(@Body() dto: CreateGroupDto) {
    return this.groupsService.create(dto);
  }

  @Patch(':groupId')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Update group info (name, description)' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiValidationError()
  @ApiNotFound('Group')
  async update(
    @Param('groupId') groupId: string,
    @Body() dto: UpdateGroupDto,
  ) {
    return this.groupsService.update(groupId, dto);
  }

  @Post(':groupId/participants/add')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Add participants to a group' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiValidationError()
  @ApiNotFound('Group')
  async addParticipants(
    @Param('groupId') groupId: string,
    @Body() dto: AddParticipantsDto,
  ) {
    return this.groupsService.addParticipants(groupId, dto);
  }

  @Post(':groupId/participants/remove')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Remove participants from a group' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiValidationError()
  @ApiNotFound('Group')
  async removeParticipants(
    @Param('groupId') groupId: string,
    @Body() dto: RemoveParticipantsDto,
  ) {
    return this.groupsService.removeParticipants(groupId, dto);
  }

  @Post(':groupId/participants/promote')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Promote participants to group admin' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiValidationError()
  @ApiNotFound('Group')
  async promoteParticipants(
    @Param('groupId') groupId: string,
    @Body() dto: PromoteParticipantsDto,
  ) {
    return this.groupsService.promoteParticipants(groupId, dto);
  }

  @Post(':groupId/participants/demote')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'body', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Demote participants from group admin' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiValidationError()
  @ApiNotFound('Group')
  async demoteParticipants(
    @Param('groupId') groupId: string,
    @Body() dto: DemoteParticipantsDto,
  ) {
    return this.groupsService.demoteParticipants(groupId, dto);
  }

  @Post(':groupId/leave')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Leave a group' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiQuery({ name: 'profileId', required: true })
  @ApiNotFound('Group')
  async leave(
    @Param('groupId') groupId: string,
    @Query('profileId') profileId: string,
  ) {
    return this.groupsService.leave(profileId, groupId);
  }

  @Get(':groupId/invite-link')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Get group invite link' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiQuery({ name: 'profileId', required: true })
  @ApiNotFound('Group')
  async getInviteLink(
    @Param('groupId') groupId: string,
    @Query('profileId') profileId: string,
  ) {
    return this.groupsService.getInviteLink(profileId, groupId);
  }

  @Post(':groupId/invite-link/revoke')
  @RequireScope('contacts:write')
  @Roles(...ADMIN_ROLES)
  @RequireTenant({ from: 'query', key: 'profileId', resource: 'profile' })
  @ApiOperation({ summary: 'Revoke and regenerate group invite link' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiQuery({ name: 'profileId', required: true })
  @ApiNotFound('Group')
  async revokeInviteLink(
    @Param('groupId') groupId: string,
    @Query('profileId') profileId: string,
  ) {
    return this.groupsService.revokeInviteLink(profileId, groupId);
  }
}
