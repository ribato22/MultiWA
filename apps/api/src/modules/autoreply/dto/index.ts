// MultiWA Gateway - Autoreply DTOs
// apps/api/src/modules/autoreply/dto/index.ts

import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { ArrayNotEmpty, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUrl, Matches, MaxLength, Min } from 'class-validator';

// A blank keyword would match every message.
const KEYWORD = /\S/;
const KEYWORD_MESSAGE = 'each keyword needs a character other than a space';

// Quick Reply (preset response)
export class QuickReplyDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  profileId: string;

  // One word: the dashboard's composer looks a shortcut up as the agent types it after a `/`, and a space ends that.
  @ApiProperty({ example: '/greeting', description: 'Shortcut command, one per profile, without spaces' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  @Matches(/^\S+$/, { message: 'shortcut cannot contain spaces' })
  shortcut: string;

  @ApiProperty({ example: 'Greeting Message' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  title: string;

  @ApiProperty({ example: 'Hello! How can I help you today?' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  message: string;
}

/** A quick reply's change: any of its fields, with the same rules. It stays with its profile. */
export class UpdateQuickReplyDto extends PartialType(OmitType(QuickReplyDto, ['profileId'] as const)) {}

// Simple Keyword Autoreply
export class CreateAutoreplyDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  profileId: string;

  @ApiProperty({
    example: ['halo', 'hello', 'hi'],
    description: 'Keywords that trigger this reply',
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @Matches(KEYWORD, { each: true, message: KEYWORD_MESSAGE })
  keywords: string[];

  @ApiPropertyOptional({
    example: 'contains',
    enum: ['exact', 'contains', 'startsWith'],
  })
  @IsOptional()
  @IsIn(['exact', 'contains', 'startsWith'])
  matchMode?: string;

  @ApiProperty({
    example: 'Hello {{name}}! Welcome to our store. How can I help you?',
    description: 'Response message (supports {{name}}, {{phone}}, {{time}} variables)',
  })
  @IsString()
  @IsNotEmpty()
  response: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    example: true,
    description: 'Taken for older clients, and changes nothing: no rule runs in a group',
  })
  @IsOptional()
  @IsBoolean()
  privateOnly?: boolean;

  @ApiPropertyOptional({
    example: 60,
    description: 'Cooldown in seconds per contact; 0 for none',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  cooldownSecs?: number;
}

export class UpdateAutoreplyDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @Matches(KEYWORD, { each: true, message: KEYWORD_MESSAGE })
  keywords?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(['exact', 'contains', 'startsWith'])
  matchMode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  response?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  privateOnly?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  cooldownSecs?: number;
}

/** The profile's reply webhook. The URL is checked against the SSRF guard each time it is called. */
export class WebhookReplyConfigDto {
  @ApiProperty() @IsString() @IsNotEmpty() profileId: string;
  @ApiProperty({ example: 'https://example.com/reply' })
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })
  @MaxLength(2048)
  webhookUrl: string;
  @ApiProperty() @IsBoolean() enabled: boolean;
}

/** The profile's AI hook. It answers with the server's OpenAI key (OPENAI_API_KEY); a profile sets prompt and model. */
export class AiHookConfigDto {
  @ApiProperty() @IsString() @IsNotEmpty() profileId: string;
  @ApiProperty() @IsBoolean() enabled: boolean;
  @ApiPropertyOptional({ example: 'You answer for Example Store. Keep it short.', description: "The bot's instructions; the default when left out" })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  prompt?: string;
  @ApiPropertyOptional({ example: 'gpt-4o-mini', description: "The model; the server's default when left out" })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(/^[\w.:/-]+$/, { message: 'model is a model name, such as gpt-4o-mini' })
  model?: string;
  @ApiPropertyOptional({ example: 'openai', enum: ['openai'] })
  @IsOptional()
  @IsIn(['openai'], { message: "provider can only be openai: the AI hook uses the server's OpenAI key" })
  provider?: string;
}
