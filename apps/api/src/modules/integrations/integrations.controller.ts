// MultiWA Gateway - Integrations Configuration Controller
// apps/api/src/modules/integrations/integrations.controller.ts

import {
  Controller, Get, Put, Post, Body,
  UseGuards, Logger,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiForbiddenResponse } from '@nestjs/swagger';
import { ApiAuthErrors, ApiValidationError } from '../../common/decorators/api-responses';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ServerOwnerOnly } from '../auth/decorators/server-owner.decorator';
import { TypeBotService } from './typebot.service';
import { ChatwootService } from './chatwoot.service';
import { ConfigService } from '@nestjs/config';
import { TestIntegrationDto } from './dto';

interface IntegrationConfig {
  typebot?: {
    apiUrl: string;
    defaultBotId: string;
    enabled: boolean;
  };
  chatwoot?: {
    url: string;
    apiToken: string;
    accountId: string;
    inboxId: string;
    enabled: boolean;
  };
}

// Configured from the server's environment, like SMTP and storage: only the server's owner reads or changes it.
@ApiTags('Integrations')
@Controller('integrations')
@UseGuards(JwtAuthGuard)
@Roles('owner')
@ServerOwnerOnly()
@ApiBearerAuth()
@ApiAuthErrors()
@ApiForbiddenResponse({ description: "Only the server's owner manages server-wide settings" })
export class IntegrationsController {
  private readonly logger = new Logger(IntegrationsController.name);

  constructor(
    private readonly typebotService: TypeBotService,
    private readonly chatwootService: ChatwootService,
    private readonly configService: ConfigService,
  ) {}

  @Get('config')
  @ApiOperation({ summary: 'Get integration configuration' })
  @ApiResponse({ status: 200, description: 'Integration configuration' })
  async getConfig(): Promise<IntegrationConfig> {
    return {
      typebot: {
        apiUrl: this.configService.get('TYPEBOT_API_URL', ''),
        defaultBotId: this.configService.get('TYPEBOT_DEFAULT_BOT_ID', ''),
        enabled: this.typebotService.isEnabled(),
      },
      chatwoot: {
        url: this.configService.get('CHATWOOT_URL', ''),
        apiToken: this.configService.get('CHATWOOT_API_TOKEN', '') ? '••••••••' : '',
        accountId: this.configService.get('CHATWOOT_ACCOUNT_ID', ''),
        inboxId: this.configService.get('CHATWOOT_INBOX_ID', ''),
        enabled: this.chatwootService.isEnabled(),
      },
    };
  }

  @Put('config')
  @ApiOperation({ summary: 'Saves nothing: the integrations are configured with environment variables' })
  @ApiResponse({ status: 200, description: 'Where the settings go instead' })
  async updateConfig() {
    // The services read their settings from the environment only, so there is nothing to save here.
    return {
      success: false,
      message: 'Nothing was saved: set TYPEBOT_API_URL or the CHATWOOT_ variables in the environment, then restart the server.',
    };
  }

  @Post('test')
  @ApiOperation({ summary: 'Test integration connection' })
  @ApiResponse({ status: 200, description: 'Connection test result' })
  @ApiValidationError()
  async testConnection(@Body() body: TestIntegrationDto) {
    try {
      if (body.type === 'typebot') {
        if (!this.typebotService.isEnabled()) {
          return { success: false, message: 'TypeBot is not configured. Set TYPEBOT_API_URL environment variable.' };
        }
        // Attempt a basic health check
        const apiUrl = this.configService.get('TYPEBOT_API_URL', '');
        const res = await fetch(`${apiUrl}/api/v1/typebots`, { method: 'GET' }).catch(() => null);
        return {
          success: !!res?.ok,
          message: res?.ok ? 'TypeBot connection successful!' : 'TypeBot connection failed. Check URL and ensure the server is running.',
        };
      }

      if (body.type === 'chatwoot') {
        if (!this.chatwootService.isEnabled()) {
          return { success: false, message: 'Chatwoot is not configured. Set CHATWOOT_URL, CHATWOOT_API_TOKEN, and CHATWOOT_ACCOUNT_ID environment variables.' };
        }
        const url = this.configService.get('CHATWOOT_URL', '');
        const token = this.configService.get('CHATWOOT_API_TOKEN', '');
        const accountId = this.configService.get('CHATWOOT_ACCOUNT_ID', '');
        const res = await fetch(`${url}/api/v1/accounts/${accountId}/inboxes`, {
          headers: { 'api_access_token': token },
        }).catch(() => null);
        return {
          success: !!res?.ok,
          message: res?.ok ? 'Chatwoot connection successful!' : 'Chatwoot connection failed. Check URL, API token, and account ID.',
        };
      }

      return { success: false, message: `Unknown integration type: ${body.type}` };
    } catch (error: any) {
      return { success: false, message: `Connection test failed: ${error.message}` };
    }
  }
}
