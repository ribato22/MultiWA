// MultiWA Gateway - Automation DTOs
// apps/api/src/modules/automation/dto/index.ts

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsNotEmpty, IsBoolean, IsArray, IsObject, IsNumber, ValidateNested, ArrayMaxSize, IsIn, IsInt, Min, Max } from 'class-validator';
import { ACTION_TYPES, CONDITION_TYPES, TRIGGER_TYPES } from '@multiwa/engine-runtime';
import { Type } from 'class-transformer';

/** The triggers the rule engine runs, and two older names of all. A rule with any other would never run. */
const TRIGGERS = [...TRIGGER_TYPES, 'all_messages', 'message.received'];

/** The columns are 32-bit integers: a larger number was a 500, and a fraction was cut to the whole number below. */
const INT_MAX = 2_147_483_647;

// Trigger configuration types
export class KeywordTriggerConfig {
  @ApiProperty({ example: ['halo', 'hello', 'hi'] })
  @IsArray()
  @IsString({ each: true })
  keywords: string[];

  @ApiPropertyOptional({ 
    example: 'contains',
    enum: ['exact', 'contains', 'startsWith', 'endsWith', 'word']
  })
  @IsOptional()
  @IsString()
  matchMode?: string;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  caseSensitive?: boolean;
}

export class RegexTriggerConfig {
  @ApiProperty({ example: '^(order|pesan)\\s+(.+)$' })
  @IsString()
  @IsNotEmpty()
  pattern: string;

  @ApiPropertyOptional({ example: 'i' })
  @IsOptional()
  @IsString()
  flags?: string;
}

// Condition types
export class AutomationCondition {
  // A rule with a condition the engine cannot check would never run, so the API refuses it.
  @ApiProperty({ example: 'is_group', enum: CONDITION_TYPES })
  @IsIn(CONDITION_TYPES)
  type: string;

  @ApiPropertyOptional({ description: 'Condition value: the text of match_text, the regex of message_matches, false for is_group to mean not a group, or the types of message_type' })
  @IsOptional()
  value?: any;

  @ApiPropertyOptional({ example: ['image', 'document'], description: 'message_type: the message types, as the engine names them' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  types?: string[];

  @ApiPropertyOptional({ example: false, description: 'match_text: compare with case' })
  @IsOptional()
  @IsBoolean()
  caseSensitive?: boolean;

  @ApiPropertyOptional({ example: true, description: 'The condition must not hold (the Flow Builder saves its No branch so)' })
  @IsOptional()
  @IsBoolean()
  negate?: boolean;

  @ApiPropertyOptional({ description: 'match_text and message_matches: what they test, message.text (the default), sender.name or sender.phone' })
  @IsOptional()
  @IsString()
  field?: string;

  @ApiPropertyOptional({ description: 'Condition operator (e.g. contains, equals)' })
  @IsOptional()
  @IsString()
  operator?: string;

  @ApiPropertyOptional({ example: ['customer', 'vip'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ example: 9 })
  @IsOptional()
  @IsNumber()
  startHour?: number;

  @ApiPropertyOptional({ example: 17 })
  @IsOptional()
  @IsNumber()
  endHour?: number;

  @ApiPropertyOptional({ example: [1, 2, 3, 4, 5] })
  @IsOptional()
  @IsArray()
  @IsNumber({}, { each: true })
  days?: number[];
}

// Action types
export class AutomationAction {
  @ApiProperty({ example: 'reply', enum: ACTION_TYPES })
  @IsIn(ACTION_TYPES)
  type: string;

  // Shows "typing…" before the action, for typingDuration seconds (3 by default).
  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  simulateTyping?: boolean;

  @ApiPropertyOptional({ example: 3 })
  @IsOptional()
  @IsNumber()
  typingDuration?: number;

  // For reply / send_text action
  @ApiPropertyOptional({ example: 'Hello {{name}}! Thanks for contacting us.' })
  @IsOptional()
  @IsString()
  message?: string;

  @ApiPropertyOptional({ example: 'text' })
  @IsOptional()
  @IsString()
  messageType?: string;

  // For media actions (send_image, send_document)
  @ApiPropertyOptional({ example: 'https://example.com/image.jpg' })
  @IsOptional()
  @IsString()
  url?: string;

  @ApiPropertyOptional({ description: 'Base64 encoded file content' })
  @IsOptional()
  @IsString()
  base64?: string;

  @ApiPropertyOptional({ example: 'Check out this image!' })
  @IsOptional()
  @IsString()
  caption?: string;

  @ApiPropertyOptional({ example: 'report.pdf' })
  @IsOptional()
  @IsString()
  filename?: string;

  @ApiPropertyOptional({ example: 'image/jpeg' })
  @IsOptional()
  @IsString()
  mimetype?: string;

  // For send_poll action
  @ApiPropertyOptional({ example: 'What do you prefer?' })
  @IsOptional()
  @IsString()
  question?: string;

  @ApiPropertyOptional({ example: ['Option A', 'Option B', 'Option C'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  options?: string[];

  // For tag actions
  @ApiPropertyOptional({ example: ['contacted', 'lead'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  // For webhook action
  @ApiPropertyOptional({ example: 'POST' })
  @IsOptional()
  @IsString()
  method?: string;

  // For ai_reply action
  @ApiPropertyOptional({ example: 'You are a helpful customer service assistant.' })
  @IsOptional()
  @IsString()
  systemPrompt?: string;

  @ApiPropertyOptional({ example: 'gpt-4o-mini', description: "ai_reply: the OpenAI model, instead of the server's default" })
  @IsOptional()
  @IsString()
  model?: string;

  // For assign_agent action
  @ApiPropertyOptional({ example: 'user-uuid' })
  @IsOptional()
  @IsString()
  assignedUserId?: string;

  // For delay action
  @ApiPropertyOptional({ example: 5 })
  @IsOptional()
  @IsNumber()
  seconds?: number;

  // For send_audio action
  @ApiPropertyOptional({ example: false, description: 'Push to talk (voice note)' })
  @IsOptional()
  @IsBoolean()
  ptt?: boolean;

  // For send_location action
  @ApiPropertyOptional({ example: -6.2088 })
  @IsOptional()
  @IsNumber()
  latitude?: number;

  @ApiPropertyOptional({ example: 106.8456 })
  @IsOptional()
  @IsNumber()
  longitude?: number;

  @ApiPropertyOptional({ example: 'Head Office' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ example: 'Jl. Example No. 1, Jakarta' })
  @IsOptional()
  @IsString()
  address?: string;

  // For send_contact action
  @ApiPropertyOptional({ example: 'John Doe' })
  @IsOptional()
  @IsString()
  contactName?: string;

  @ApiPropertyOptional({ example: '628123456789' })
  @IsOptional()
  @IsString()
  contactPhone?: string;
}

// Main DTOs
export class CreateAutomationDto {
  @ApiProperty({ example: 'profile-uuid' })
  @IsString()
  @IsNotEmpty()
  profileId: string;

  @ApiProperty({ example: 'Welcome Message' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ example: 'keyword', enum: TRIGGERS })
  @IsIn(TRIGGERS)
  triggerType: string;

  @ApiProperty({ 
    example: { keywords: ['halo', 'hi'], matchMode: 'contains' },
    description: 'Trigger configuration (varies by triggerType)'
  })
  @IsObject()
  triggerConfig: any;

  @ApiPropertyOptional({ type: [AutomationCondition] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AutomationCondition)
  conditions?: AutomationCondition[];

  @ApiProperty({ type: [AutomationAction] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AutomationAction)
  actions: AutomationAction[];

  @ApiPropertyOptional({ example: 60, description: 'Cooldown in seconds between triggers per contact; 0 for none' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  cooldownSecs?: number;

  @ApiPropertyOptional({ example: 100, description: 'How many times a day the rule runs, for every contact together; 0 or none for no cap' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  maxTriggersPerDay?: number;
}

export class UpdateAutomationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ enum: TRIGGERS })
  @IsOptional()
  @IsIn(TRIGGERS)
  triggerType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  triggerConfig?: any;

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AutomationCondition)
  conditions?: AutomationCondition[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AutomationAction)
  actions?: AutomationAction[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  cooldownSecs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  maxTriggersPerDay?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  priority?: number;
}

export class TestAutomationDto {
  @ApiProperty({ example: 'Halo, saya mau order makanan' })
  @IsString()
  @IsNotEmpty()
  message: string;
}

/** The profile's flows, all of them, in their new order. */
export class ReorderAutomationsDto {
  @ApiProperty() @IsString() @IsNotEmpty() profileId: string;

  @ApiProperty({ type: [String], description: 'The ids of the flows' })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  order: string[];
}
