// MultiWA Gateway - the team inbox's fields of a conversation
// apps/api/src/modules/conversations/dto.ts
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsOptional, IsString } from 'class-validator';

/**
 * open: it needs an answer. pending: it waits for the customer. snoozed: it is open again at snoozedUntil. resolved:
 * done. A message from the customer opens it again, whatever its status.
 */
export const CONVERSATION_STATUSES = ['open', 'pending', 'snoozed', 'resolved'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export class UpdateConversationDto {
  @ApiPropertyOptional({ enum: [...CONVERSATION_STATUSES], description: 'snoozed needs snoozedUntil.' })
  @IsOptional()
  @IsIn([...CONVERSATION_STATUSES])
  status?: ConversationStatus;

  @ApiPropertyOptional({ type: String, format: 'date-time', description: 'With status snoozed: when it opens again. In the future.' })
  @IsOptional()
  @IsISO8601()
  snoozedUntil?: string;

  // An explicit type: `string | null` is reflected as Object.
  @ApiPropertyOptional({ type: String, nullable: true, description: 'User id of an owner, admin or member of the organization; null to unassign.' })
  @IsOptional()
  @IsString()
  assignedUserId?: string | null;
}
