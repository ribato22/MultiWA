// Whether the API reaches PostgreSQL and Redis, and Redis's memory, checked at each scrape. A provider of its own, so
// the specs that build a MetricsService touch neither.
import { Injectable } from '@nestjs/common';
import { Gauge } from 'prom-client';
import { postgresUp, redisCheck } from '../dependency-checks';
import { MetricsService } from './metrics.service';

@Injectable()
export class DependencyMetrics {
  constructor(metrics: MetricsService) {
    // prom-client collects every metric at once: the gauges share one check per scrape.
    let inFlight: Promise<[boolean, Awaited<ReturnType<typeof redisCheck>>]> | undefined;
    const check = () => (inFlight ??= Promise.all([postgresUp(), redisCheck(true)]).finally(() => (inFlight = undefined)));
    const registers = [metrics.registry];

    new Gauge({
      name: 'multiwa_dependency_up',
      help: 'Whether the API reaches each dependency at the scrape: 1 yes, 0 no (postgres: SELECT 1, redis: PING).',
      labelNames: ['dependency'] as const,
      registers,
      async collect() {
        const [postgres, redis] = await check();
        this.set({ dependency: 'postgres' }, postgres ? 1 : 0);
        this.set({ dependency: 'redis' }, redis.up ? 1 : 0);
      },
    });
    new Gauge({
      name: 'multiwa_redis_memory_bytes',
      help:
        "Redis's memory in bytes (INFO memory): kind=\"used\", and kind=\"max\", its limit (maxmemory; 0: none). At the " +
        'limit with noeviction, Redis refuses every write, so no job is queued.',
      labelNames: ['kind'] as const,
      registers,
      async collect() {
        const [, redis] = await check();
        this.reset(); // unknown at this scrape: no series rather than a stale one
        if (!redis.memory) return;
        this.set({ kind: 'used' }, redis.memory.usedBytes);
        this.set({ kind: 'max' }, redis.memory.maxBytes);
      },
    });
  }
}
