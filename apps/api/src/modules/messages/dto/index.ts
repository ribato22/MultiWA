// MultiWA Gateway - Enhanced Messages DTOs
// apps/api/src/modules/messages/dto/index.ts

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsNumber, IsBoolean, ValidateNested, IsArray, IsUrl, IsIn, ArrayMinSize } from 'class-validator';
import { Type } from 'class-transformer';
import { IsWhatsAppRecipient } from '../../../common/validators/is-whatsapp-recipient.validator';

// A media URL must be http(s); MultiWA downloads it itself (engine-runtime outbound-media.ts). Hosts without a dot
// (minio, localhost) are this server's own uploads; long signed URLs are fine.
const MEDIA_URL = { protocols: ['http', 'https'], require_protocol: true, require_tld: false, allow_underscores: true, validate_length: false };
const MEDIA_URL_DOC = 'An http(s) URL. MultiWA downloads it, up to 64 MB. A private address needs WEBHOOK_ALLOW_PRIVATE_TARGETS=true, except this server\'s own uploads.';

// Base DTO
class BaseMessageDto {
  @ApiProperty({
    example: 'cb8da054-7fd7-4e4d-a6a4-1e6f8ac44894',
    description: 'ID of the connected WhatsApp profile to send from',
  })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  // Accepts a phone number (separators/whitespace tolerated, 7-15 digits) or a
  // WhatsApp JID (@s.whatsapp.net / @c.us / @g.us group / @lid / @broadcast /
  // @newsletter). Rejects raw names + garbage that would collapse to a junk JID.
  // Logic is shared with normalizeJid via @multiwa/core isWhatsAppRecipient.
  @ApiProperty({
    example: '6281234567890',
    description:
      'Recipient: a phone number (7-15 digits; +, spaces, dashes allowed; local 0-prefix is ' +
      'normalised to the country code) or a WhatsApp JID ending in @s.whatsapp.net, @c.us, ' +
      '@g.us (group), @lid, @broadcast, or @newsletter. Names are not accepted.',
  })
  @IsString()
  @IsNotEmpty()
  @IsWhatsAppRecipient()
  to: string;
}

// Standard response for accepted send operations.
export class SendMessageResponse {
  @ApiProperty({ example: true })
  success: boolean;

  @ApiProperty({
    example: '835a821a-2ab1-4308-abf7-271a849e63b0',
    description: 'Internal message record ID (use it to correlate webhook delivery events)',
  })
  messageId: string;

  @ApiProperty({
    example: 'ada497e7-1bdf-47f7-9e10-f4d276e86f04',
    description: 'Conversation the message belongs to',
  })
  conversationId: string;

  @ApiProperty({
    example: 'queued',
    enum: ['queued', 'sent', 'failed'],
    description: 'Initial status; the final delivery status arrives via webhook/realtime',
  })
  status: string;
}

// OTP with delivery-confirmed failover to a secondary channel (Send Policy Phase 3).
export class SendOtpDto extends BaseMessageDto {
  @ApiProperty({
    example: 'Kode OTP Anda: 563842. Jangan bagikan kode ini kepada siapa pun.',
    description: 'The OTP message text sent over the primary (unofficial) WhatsApp number.',
  })
  @IsString()
  @IsNotEmpty()
  text: string;

  @ApiProperty({
    example: '563842',
    description: 'The OTP code substituted into the fallback template variable when failing over.',
  })
  @IsString()
  @IsNotEmpty()
  code: string;
}

// Text message
export class SendTextDto extends BaseMessageDto {
  @ApiProperty({ example: 'Hello, World!' })
  @IsString()
  @IsNotEmpty()
  text: string;

  @ApiPropertyOptional({
    example: '',
    description:
      'Optional WhatsApp message ID to quote/reply to (e.g. an id from a received-message webhook). ' +
      'Leave empty to send without a quote. An unresolvable id is ignored — the message is still sent.',
  })
  @IsString()
  @IsOptional()
  quotedMessageId?: string;
}

// Image message
export class SendImageDto extends BaseMessageDto {
  @ApiPropertyOptional({ example: 'https://example.com/image.jpg', description: MEDIA_URL_DOC })
  @IsUrl(MEDIA_URL, { message: 'url must be an http or https URL' })
  @IsOptional()
  url?: string;

  @ApiPropertyOptional({ description: 'Base64 encoded image' })
  @IsString()
  @IsOptional()
  base64?: string;

  @ApiPropertyOptional({ example: 'Check this out!' })
  @IsString()
  @IsOptional()
  caption?: string;

  @ApiPropertyOptional({ example: 'image/jpeg' })
  @IsString()
  @IsOptional()
  mimetype?: string;
}

// Video message
export class SendVideoDto extends BaseMessageDto {
  @ApiPropertyOptional({ example: 'https://example.com/video.mp4', description: MEDIA_URL_DOC })
  @IsUrl(MEDIA_URL, { message: 'url must be an http or https URL' })
  @IsOptional()
  url?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  base64?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  caption?: string;

  @ApiPropertyOptional({ example: 'video/mp4' })
  @IsString()
  @IsOptional()
  mimetype?: string;
}

// Audio message
export class SendAudioDto extends BaseMessageDto {
  @ApiPropertyOptional({ example: 'https://example.com/audio.mp3', description: MEDIA_URL_DOC })
  @IsUrl(MEDIA_URL, { message: 'url must be an http or https URL' })
  @IsOptional()
  url?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  base64?: string;

  @ApiPropertyOptional({ example: 'audio/mpeg' })
  @IsString()
  @IsOptional()
  mimetype?: string;

  @ApiPropertyOptional({ example: true, description: 'Send as voice note (PTT)' })
  @IsBoolean()
  @IsOptional()
  ptt?: boolean;
}

// Document message
export class SendDocumentDto extends BaseMessageDto {
  @ApiPropertyOptional({ example: 'https://example.com/doc.pdf', description: MEDIA_URL_DOC })
  @IsUrl(MEDIA_URL, { message: 'url must be an http or https URL' })
  @IsOptional()
  url?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  base64?: string;

  @ApiProperty({ example: 'report.pdf' })
  @IsString()
  @IsNotEmpty()
  filename: string;

  @ApiPropertyOptional({ example: 'Here is the document' })
  @IsString()
  @IsOptional()
  caption?: string;

  @ApiPropertyOptional({ example: 'application/pdf' })
  @IsString()
  @IsOptional()
  mimetype?: string;
}

// Location message
export class SendLocationDto extends BaseMessageDto {
  @ApiProperty({ example: -6.2088 })
  @IsNumber()
  latitude: number;

  @ApiProperty({ example: 106.8456 })
  @IsNumber()
  longitude: number;

  @ApiPropertyOptional({ example: 'My Location' })
  @IsString()
  @IsOptional()
  name?: string;

  @ApiPropertyOptional({ example: 'Jl. Example No. 123' })
  @IsString()
  @IsOptional()
  address?: string;
}

// Contact card
export class ContactInfo {
  @ApiProperty({ example: 'John Doe' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: '+6281234567890' })
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiPropertyOptional({ example: 'john@example.com' })
  @IsString()
  @IsOptional()
  email?: string;
}

export class SendContactDto extends BaseMessageDto {
  @ApiProperty({ type: [ContactInfo], description: 'The contact to send. Only the first one is sent.' })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ContactInfo)
  contacts: ContactInfo[];
}

// Reaction
export class SendReactionDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ description: "MultiWA's id of the message to react to (a message's `id` in the message lists), in one of this profile's chats." })
  @IsString()
  @IsNotEmpty()
  messageId: string;

  @ApiProperty({ example: '👍', description: 'Emoji reaction (empty to remove)' })
  @IsString()
  emoji: string;
}

// Reply
export class SendReplyDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ description: "MultiWA's id of the message to quote (a message's `id` in the message lists), in one of this profile's chats. The reply goes to that chat." })
  @IsString()
  @IsNotEmpty()
  quotedMessageId: string;

  @ApiProperty({ example: 'This is my reply' })
  @IsString()
  @IsNotEmpty()
  text: string;
}

// Poll message
export class SendPollDto extends BaseMessageDto {
  @ApiProperty({ example: 'What is your favorite color?' })
  @IsString()
  @IsNotEmpty()
  question: string;

  @ApiProperty({ example: ['Red', 'Green', 'Blue', 'Yellow'], type: [String] })
  @IsArray()
  @IsString({ each: true })
  options: string[];

  @ApiPropertyOptional({ example: false, description: 'Allow multiple answer selections' })
  @IsBoolean()
  @IsOptional()
  allowMultipleAnswers?: boolean;
}

// Typing indicator
const TYPING_STATES = ['composing', 'recording', 'available'];

export class SendTypingDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ example: '6281234567890', description: 'Phone number or JID' })
  @IsString()
  @IsNotEmpty()
  to: string;

  @ApiProperty({ enum: TYPING_STATES, default: 'composing', description: '`available` clears the indicator' })
  @IsIn(TYPING_STATES)
  @IsOptional()
  state?: 'composing' | 'recording' | 'available';

  @ApiPropertyOptional({
    example: 5000,
    description: 'Not used. The indicator stays until a request sets `state` to `available`, or this number sends the chat a message.',
  })
  @IsNumber()
  @IsOptional()
  duration?: number;
}

// Mark as read
export class MarkAsReadDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ example: '6281234567890', description: 'Chat JID or phone number' })
  @IsString()
  @IsNotEmpty()
  chatId: string;

  @ApiPropertyOptional({ description: 'Specific message IDs to mark as read (omit for entire chat)', type: [String] })
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  messageIds?: string[];
}

// Delete message from WhatsApp
export class DeleteForEveryoneDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ example: '6281234567890', description: 'Chat JID or phone number' })
  @IsString()
  @IsNotEmpty()
  chatId: string;

  @ApiProperty({ description: 'WhatsApp message ID to delete' })
  @IsString()
  @IsNotEmpty()
  messageId: string;
}

// Schedule message
// The types the scheduled-message cron sends.
const SCHEDULED_TYPES = ['text', 'image', 'video', 'audio', 'document'];

export class ScheduleMessageDto extends BaseMessageDto {
  @ApiProperty({ example: 'text', enum: SCHEDULED_TYPES })
  @IsIn(SCHEDULED_TYPES)
  type: string;

  @ApiProperty({
    description:
      'What to send: for `text`, the text or `{ "text": "..." }`; for media, `{ "url" or "base64", "caption", "mimetype" }`, and a document\'s `filename`.',
  })
  @IsNotEmpty() // a free-form JSON payload, kept as it is
  content: any;

  @ApiProperty({ example: '2026-03-01T10:00:00Z', description: 'ISO 8601 datetime to send' })
  @IsString()
  @IsNotEmpty()
  scheduledAt: string;
}

