// MultiWA Gateway - AI Controller
// apps/api/src/modules/ai/ai.controller.ts

import { BadRequestException, Controller, Post, Body, Get, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiSecurity } from '@nestjs/swagger';
import { AIService } from '@multiwa/engine-runtime';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AGENT_ROLES } from '../auth/roles';
import { ApiAuthErrors, ApiValidationError } from '../../common/decorators/api-responses';
import { AutoReplyDto, CompleteDto, SentimentDto, TranslateDto } from './dto';

/**
 * The models a caller of POST /ai/complete may pick, and the longest answer it may ask for. The server's OpenAI key
 * pays for every call, and any member or API key can make one: without these, one caller could pick the dearest model
 * and the longest answer.
 */
export function completionLimits(env: NodeJS.ProcessEnv = process.env): { models: string[]; maxTokens: number } {
  const models = (env.OPENAI_ALLOWED_MODELS ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const maxTokens = Number.parseInt(env.OPENAI_MAX_TOKENS ?? '', 10);
  return { models: models.length ? models : ['gpt-4o-mini'], maxTokens: maxTokens > 0 ? maxTokens : 2000 };
}

@ApiTags('AI')
@Controller('ai')
@UseGuards(JwtOrApiKeyGuard)
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class AIController {
  constructor(private readonly aiService: AIService) {}

  @Get('status')
  @ApiOperation({ summary: 'Check AI service status' })
  status() {
    return {
      configured: this.aiService.isConfigured(),
      provider: 'openai',
    };
  }

  @Post('complete')
  @Roles(...AGENT_ROLES)
  @ApiOperation({
    summary: 'Generate AI completion',
    description:
      'Runs a free-form prompt through the configured AI provider and returns the completion. Supports optional model, max tokens, temperature, and system prompt overrides: the model one of OPENAI_ALLOWED_MODELS (default gpt-4o-mini), max tokens at most OPENAI_MAX_TOKENS (default 2000); anything else is a 400.',
  })
  @ApiValidationError()
  async complete(@Body() dto: CompleteDto) {
    const limits = completionLimits();
    if (dto.model !== undefined && !limits.models.includes(dto.model)) {
      throw new BadRequestException(`model must be one of this server's: ${limits.models.join(', ')} (OPENAI_ALLOWED_MODELS)`);
    }
    if (dto.maxTokens !== undefined && dto.maxTokens > limits.maxTokens) {
      throw new BadRequestException(`maxTokens must be at most ${limits.maxTokens} on this server (OPENAI_MAX_TOKENS)`);
    }
    return this.aiService.complete(dto.prompt, {
      model: dto.model,
      maxTokens: dto.maxTokens,
      temperature: dto.temperature,
      systemPrompt: dto.systemPrompt,
    });
  }

  @Post('auto-reply')
  @Roles(...AGENT_ROLES)
  @ApiOperation({
    summary: 'Generate automatic reply for customer message',
    description:
      'Produces a suggested reply to an inbound customer message, optionally conditioned on customer name, business name, prior conversation turns, and a custom prompt.',
  })
  @ApiValidationError()
  async autoReply(@Body() dto: AutoReplyDto) {
    return this.aiService.generateAutoReply(dto.message, {
      customerName: dto.customerName,
      businessName: dto.businessName,
      previousMessages: dto.previousMessages,
      customPrompt: dto.customPrompt,
    });
  }

  @Post('sentiment')
  @Roles(...AGENT_ROLES)
  @ApiOperation({
    summary: 'Analyze message sentiment',
    description: 'Classifies the sentiment (e.g. positive, neutral, negative) of a single message.',
  })
  @ApiValidationError()
  async sentiment(@Body() dto: SentimentDto) {
    return this.aiService.analyzeSentiment(dto.message);
  }

  @Post('translate')
  @Roles(...AGENT_ROLES)
  @ApiOperation({
    summary: 'Translate message to target language',
    description: 'Translates the given message into the requested target language (defaults to the service default when omitted).',
  })
  @ApiValidationError()
  async translate(@Body() dto: TranslateDto) {
    return this.aiService.translate(dto.message, dto.targetLanguage);
  }
}
