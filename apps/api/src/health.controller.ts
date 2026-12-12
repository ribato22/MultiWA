// MultiWA Gateway API - Health Controller
// apps/api/src/health.controller.ts

import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { postgresUp, redisCheck } from './dependency-checks';
import { CallMediaService } from './modules/calls/media/call-media.service';
import { API_VERSION } from './version';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(private readonly callMedia: CallMediaService) {}

  @Get()
  @ApiOperation({ summary: 'Health check endpoint' })
  @ApiResponse({ status: 200, description: 'API is healthy' })
  health() {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      version: API_VERSION,
      service: 'multiwa-gateway-api',
      uptime: process.uptime(),
      callsMedia: this.callMedia.publicStatus(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness check endpoint' })
  @ApiResponse({ status: 200, description: 'API is ready' })
  @ApiResponse({ status: 503, description: 'API is not ready' })
  async ready(@Res() reply: FastifyReply) {
    const [database, redis] = await Promise.all([postgresUp(), redisCheck()]);
    const checks = { database: database ? 'ok' : 'error', redis: redis.up ? 'ok' : 'error' };
    const allHealthy = database && redis.up;

    const statusCode = allHealthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
    return reply.status(statusCode).send({
      status: allHealthy ? 'ready' : 'degraded',
      timestamp: new Date().toISOString(),
      checks,
    });
  }
}
