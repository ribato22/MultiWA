// MultiWA Gateway API - Metrics Module
// apps/api/src/metrics/metrics.module.ts

import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { HttpMetricsInterceptor } from './http-metrics.interceptor';
import { MetricsEventsListener } from './metrics-events.listener';
import { DependencyMetrics } from './dependency-metrics';
import { ProfileMetrics } from './profile-metrics';

@Module({
  controllers: [MetricsController],
  providers: [
    MetricsService,
    // Global HTTP RED interceptor. MetricsModule is imported first in AppModule,
    // so this is the outermost interceptor and measures total handler time.
    { provide: APP_INTERCEPTOR, useClass: HttpMetricsInterceptor },
    // Domain metrics from the EventEmitter bus (messages sent/failed, the send gate, calls).
    MetricsEventsListener,
    // PostgreSQL and Redis, checked at each scrape.
    DependencyMetrics,
    // The connected profiles, read from the database at each scrape.
    ProfileMetrics,
  ],
  exports: [MetricsService],
})
export class MetricsModule {}
