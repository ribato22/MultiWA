// MultiWA Gateway - Webhooks DTOs
// apps/api/src/modules/webhooks/dto/index.ts

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsString, IsArray, IsOptional, IsNotEmpty, IsUrl, IsBoolean, ArrayNotEmpty, IsIn, ValidateBy, IsInt, Min, Max } from 'class-validator';
import { AppEvents, ALL_APP_EVENTS, type AppEventName } from '@multiwa/core';
import { HasValue } from '../../../common/validators/has-value';

// The names a webhook can subscribe to. Any other name would be stored and never arrive, a typo included.
const EVENT_NAMES = [...ALL_APP_EVENTS, 'test'];

/** An HTTP header name (a token), as a request can carry it. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** A header value a request can carry: text on one line, as Node's http module checks it. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/** Headers a delivery can send: any other name or value fails every delivery of the webhook, not its creation. */
export function isHeaderMap(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(([name, text]) => HEADER_NAME.test(name) && typeof text === 'string' && HEADER_VALUE.test(text))
  );
}

const IsHeaderMap = () =>
  ValidateBy({
    name: 'isHeaderMap',
    validator: { validate: isHeaderMap, defaultMessage: () => 'headers must map header names to text values on one line' },
  });

export class CreateWebhookDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ example: 'https://example.com/webhook' })
  @IsUrl({ require_tld: false })
  @IsNotEmpty()
  url: string;

  @ApiProperty({
    example: ['message.received', 'message.sent', 'connection.disconnected'],
    description: 'Events to subscribe to',
    enum: EVENT_NAMES,
    isArray: true,
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(EVENT_NAMES, { each: true })
  events: string[];

  @ApiPropertyOptional({ 
    example: { 'Authorization': 'Bearer token' },
    description: 'Custom headers to send'
  })
  @IsOptional()
  @IsHeaderMap()
  headers?: Record<string, string>;
}

/** Each field a webhook always has: a key left out keeps its value, and a null is refused (Prisma's 500). */
export class UpdateWebhookDto {
  @ApiPropertyOptional({ example: 'https://example.com/webhook' })
  @HasValue()
  @IsUrl({ require_tld: false })
  url?: string;

  @ApiPropertyOptional({ enum: EVENT_NAMES, isArray: true })
  @HasValue()
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(EVENT_NAMES, { each: true })
  events?: string[];

  @ApiPropertyOptional()
  @HasValue()
  @IsHeaderMap()
  headers?: Record<string, string>;

  @ApiPropertyOptional()
  @HasValue()
  @IsBoolean()
  enabled?: boolean;
}

// Event types for documentation. Keys are bound to the canonical AppEvents
// constants, and `satisfies` makes the type check fail for an event that has no
// entry here (or an entry that is no event), so this map and the event bus
// cannot drift apart. `test` is the one name that is not an AppEvent.
/** Largest page of GET /webhooks/:id/deliveries; WebhooksService clamps to the same. */
export const DELIVERIES_MAX_LIMIT = 100;

export class ListWebhookDeliveriesQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: DELIVERIES_MAX_LIMIT, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(DELIVERIES_MAX_LIMIT)
  limit?: number;

  @ApiPropertyOptional({ description: 'nextCursor of the previous page.' })
  @IsOptional()
  @IsString()
  cursor?: string;
}

export const WebhookEvents = {
  // Message events
  [AppEvents.MESSAGE.RECEIVED]: 'Incoming message received',
  [AppEvents.MESSAGE.SENT]: 'Outgoing message sent',
  [AppEvents.MESSAGE.DELIVERED]: 'Message delivered to recipient',
  [AppEvents.MESSAGE.READ]: 'Message read by recipient',
  [AppEvents.MESSAGE.FAILED]: 'Message delivery failed',

  // Connection events
  [AppEvents.CONNECTION.QR]: 'QR code generated',
  [AppEvents.CONNECTION.READY]: 'WhatsApp connected',
  [AppEvents.CONNECTION.DISCONNECTED]: 'WhatsApp disconnected',

  // Call events
  [AppEvents.CALL.RECEIVED]: 'Incoming call started ringing',
  [AppEvents.CALL.ANSWERED]: 'Incoming call answered by an agent in the dashboard',
  [AppEvents.CALL.REJECTED]: 'Incoming call rejected (automatically, by an agent, or on the phone)',
  [AppEvents.CALL.ENDED]: 'Incoming call stopped ringing without being rejected (missed, or answered on another device), or a call answered in the dashboard ended',
  [AppEvents.CALL.UPDATED]: 'Call changed after it stopped ringing (late outcome, follow-up or assignee)',
  [AppEvents.CALL.RECORDING_READY]: "A call's recording is stored: its ids, length and size, and whether it may end before its call did (never its audio or an address)",
  [AppEvents.CALL.RECORDING_DELETED]: "A call's recording was deleted: by an admin, or at the end of its profile's retention period",

  // Other
  test: 'Test webhook delivery',
} as const satisfies Record<AppEventName | 'test', string>;

