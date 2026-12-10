import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class IngestKnowledgeTextDto {
  @ApiProperty({ example: 'Opening hours' }) @IsString() @IsNotEmpty() @MaxLength(255) name: string;
  @ApiProperty() @IsString() @IsNotEmpty() content: string;
}

export class SearchKnowledgeDto {
  @ApiProperty({ example: 'When are you open?' }) @IsString() @IsNotEmpty() @MaxLength(1000) query: string;

  @ApiPropertyOptional({ default: 5, minimum: 1, maximum: 50 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxResults?: number;
}

// The bodies of /ai/complete, /ai/auto-reply, /ai/sentiment and /ai/translate. Without rules the pipe's whitelist
// dropped every field, so the AI got an empty prompt.
const TEXT = 20_000;

export class CompleteDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(TEXT) prompt: string;
  @ApiPropertyOptional({ example: 'gpt-4o-mini' }) @IsOptional() @IsString() @MaxLength(100) model?: string;
  @ApiPropertyOptional({ minimum: 1, maximum: 32000 }) @IsOptional() @IsInt() @Min(1) @Max(32000) maxTokens?: number;
  @ApiPropertyOptional({ minimum: 0, maximum: 2 }) @IsOptional() @IsNumber() @Min(0) @Max(2) temperature?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(TEXT) systemPrompt?: string;
}

export class AutoReplyDto {
  @ApiProperty({ description: 'The incoming message' }) @IsString() @IsNotEmpty() @MaxLength(TEXT) message: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) customerName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) businessName?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(TEXT, { each: true })
  previousMessages?: string[];

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(TEXT) customPrompt?: string;
}

export class TranslateDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(TEXT) message: string;
  @ApiPropertyOptional({ default: 'English' }) @IsOptional() @IsString() @MaxLength(50) targetLanguage?: string;
}

export class SentimentDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(TEXT) message: string;
}
