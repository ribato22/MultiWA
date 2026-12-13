// MultiWA Gateway - Organizations DTOs
// apps/api/src/modules/organizations/dto/index.ts
//
// Replaces `@Body() dto: any` / inline body types. The org id is taken from the
// authenticated principal in the controller, never from the body.

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsObject, IsOptional, IsString } from 'class-validator';
import { ASSIGNABLE_ROLES } from '../../auth/roles';

export class UpdateOrganizationDto {
  @ApiPropertyOptional({ example: 'Acme Corp' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  settings?: Record<string, any>;
}

export class AddMemberDto {
  @ApiProperty({ example: 'agent@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'Budi Santoso' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiPropertyOptional({ enum: [...ASSIGNABLE_ROLES], default: 'member' })
  @IsOptional()
  @IsString()
  role?: string;
}

export class UpdateMemberRoleDto {
  @ApiProperty({ enum: [...ASSIGNABLE_ROLES], example: 'admin' })
  @IsString()
  role: string;
}
