// apps/worker/src/main.ts
import 'reflect-metadata'; // MUST be first — required for NestJS DI decorator metadata
import { reportFinalFailure } from './instrument'; // Sentry next, before the rest is loaded
import { Worker, Queue } from 'bullmq';
import Redis from 'ioredis';
import http from 'node:http';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';
import pino from 'pino';
import { createPrismaClient } from '@multiwa/database';
import {
  installBrowserRejectionGuard,
  logAsJson,
  logLevel,
  useAppLogger,
  SEND_GATE_REJECTIONS,
  sendGateRejections,
} from '@multiwa/engine-runtime';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { WorkerEngineModule } from './engine/worker-engine.module';
import { EngineManagerService } from './engine/engine-manager.service';
import { WorkerMessagesService } from './engine/messages.service';
import { EngineCommandProcessor } from './engine/engine-command-processor';
import { MessageProcessor } from './processors/message.processor';
import { AutomationProcessor } from './processors/automation.processor';
import { WebhookProcessor, webhookDeliveriesTotal } from './processors/webhook.processor';
import { ScheduledProcessor } from './processors/scheduled.processor';

// Nest application context + workers hosting the engine runtime (ENGINE_HOST=worker).
let nestApp: INestApplicationContext | undefined;
let engineCommandWorker: Worker | undefined;
let outboundSendWorker: Worker | undefined;

// LOG_LEVEL and LOG_FORMAT, for Nest's loggers and console.* alike (docs/18, "Logging").
useAppLogger();

const logger = pino(
  process.env.NODE_ENV === 'production' || logAsJson()
    ? { level: logLevel() }
    : {
        level: logLevel(),
        transport: {
          target: 'pino-pretty',
          options: { colorize: true },
        },
      },
);

// A profile's headless browser going away must not kill every other session
// (relevant when this process hosts the engine, ENGINE_HOST=worker).
installBrowserRejectionGuard((message) => logger.warn(message));

const prisma = createPrismaClient();

// Redis connection
const connection = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
});

// Initialize processors
const messageProcessor = new MessageProcessor();
const automationProcessor = new AutomationProcessor();
const webhookProcessor = new WebhookProcessor();
const scheduledProcessor = new ScheduledProcessor();

// Queues
// Stable id for the scheduled-message tick. Also used to recognise (and drop) the
// legacy BullMQ 5 repeatable left behind by the v6 upgrade.
const SCHEDULED_JOB_SCHEDULER_ID = 'check-scheduled-messages';
const scheduledQueue = new Queue('scheduled', { connection });

// Workers
const messageWorker = new Worker(
  'messages',
  async (job) => messageProcessor.process(job),
  { connection, concurrency: 10 }
);

const automationWorker = new Worker(
  'automation',
  async (job) => automationProcessor.process(job),
  { connection, concurrency: 5 }
);

const webhookWorker = new Worker(
  'webhooks',
  async (job) => webhookProcessor.process(job),
  { connection, concurrency: 20 }
);

const scheduledWorker = new Worker(
  'scheduled',
  async (job) => scheduledProcessor.process(job),
  { connection, concurrency: 1 }
);

// Prometheus metrics: default Node/process metrics + BullMQ queue-depth gauges.
const metricsRegistry = new Registry();
metricsRegistry.setDefaultLabels({ app: 'multiwa-worker' });
collectDefaultMetrics({ register: metricsRegistry });
metricsRegistry.registerMetric(webhookDeliveriesTotal);
// The send gate runs here when the worker hosts the engine (ENGINE_HOST=worker); the API counts it otherwise.
const sendGateRejectionsTotal = new Counter({
  name: 'multiwa_send_gate_rejections_total',
  help: 'Sends the send gate stopped, by error code: a daily cap, the cold circuit, a repeated reply, or SEND_TIMEOUT',
  labelNames: ['reason'],
  registers: [metricsRegistry],
});
for (const reason of SEND_GATE_REJECTIONS) sendGateRejectionsTotal.inc({ reason }, 0);
sendGateRejections.on('rejected', (reason: string) => sendGateRejectionsTotal.inc({ reason }));

// Lightweight Queue handles used only to read job counts on scrape (share the
// worker's Redis connection; getJobCounts is read-only).
const metricsQueues: Record<string, Queue> = {
  messages: new Queue('messages', { connection }),
  automation: new Queue('automation', { connection }),
  webhooks: new Queue('webhooks', { connection }),
  scheduled: scheduledQueue,
};
new Gauge({
  name: 'multiwa_bullmq_jobs',
  help: 'BullMQ job counts by queue and state',
  labelNames: ['queue', 'state'],
  registers: [metricsRegistry],
  async collect() {
    for (const [name, q] of Object.entries(metricsQueues)) {
      try {
        const counts = await q.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
        for (const [state, value] of Object.entries(counts)) {
          this.set({ queue: name, state }, value as number);
        }
      } catch {
        // Redis unavailable — skip this scrape rather than fail the endpoint.
      }
    }
  },
});

// Liveness probe (GET / — used by the Docker HEALTHCHECK; 200 only while Redis
// is ready) + Prometheus GET /metrics. The worker has no other HTTP surface.
// WORKER_HEALTH_PORT is internal (not published in compose) — scrape it from a
// Prometheus on the same network.
const HEALTH_PORT = Number(process.env.WORKER_HEALTH_PORT) || 3002;
const healthServer = http.createServer(async (req, res) => {
  if (req.method !== 'GET') {
    res.writeHead(405).end();
    return;
  }
  if ((req.url || '').startsWith('/metrics')) {
    try {
      res.writeHead(200, { 'Content-Type': metricsRegistry.contentType });
      res.end(await metricsRegistry.metrics());
    } catch {
      res.writeHead(500).end();
    }
    return;
  }
  const redisReady = connection.status === 'ready';
  res.writeHead(redisReady ? 200 : 503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: redisReady ? 'ok' : 'degraded', redis: connection.status }));
});
healthServer.on('error', (err) => logger.error({ error: err.message }, 'Health server error'));
healthServer.listen(HEALTH_PORT, () => logger.info(`❤️  Worker health + metrics on :${HEALTH_PORT} (/, /metrics)`));

// Event handlers
messageWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'messages' }, 'Job completed');
});

messageWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'messages', error: err.message }, 'Job failed');
  reportFinalFailure('messages', job, err);
});

automationWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'automation' }, 'Job completed');
});

automationWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'automation', error: err.message }, 'Job failed');
  reportFinalFailure('automation', job, err);
});

webhookWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'webhooks' }, 'Webhook delivered');
});

webhookWorker.on('failed', (job, err) => {
  logger.error(
    { jobId: job?.id, attempt: job?.attemptsMade, queue: 'webhooks', error: err.message },
    'Webhook delivery failed',
  );
  reportFinalFailure('webhooks', job, err);
});

scheduledWorker.on('completed', (job, result) => {
  logger.info({ jobId: job.id, result }, 'Scheduled messages processed');
});

scheduledWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, error: err.message }, 'Scheduled processing failed');
  reportFinalFailure('scheduled', job, err);
});

// Schedule periodic job for checking scheduled messages (every minute)
const setupScheduledJobs = async () => {
  // BullMQ v6 Job Scheduler: upsert is idempotent, so repeated calls (worker
  // restarts) never create duplicate schedules — this replaces the v5
  // repeatable-job cleanup loop (getRepeatableJobs/removeRepeatableByKey),
  // which is removed in BullMQ 6.
  await scheduledQueue.upsertJobScheduler(
    SCHEDULED_JOB_SCHEDULER_ID,
    { every: 60000 },
    {
      name: 'check-scheduled-messages',
      data: { type: 'check' },
      opts: { removeOnComplete: 100, removeOnFail: 50 },
    }
  );

  // Drop any scheduler that is NOT ours. Upgrading from BullMQ 5 leaves the old
  // repeatable behind (its key is an md5 of the v5 repeat options, e.g.
  // `bull:scheduled:repeat:e631811d…`) because v6 removed the
  // getRepeatableJobs/removeRepeatableByKey cleanup this function used to do.
  // Redis is append-only on a persistent volume, so without this the legacy entry
  // survives the upgrade and the tick fires twice a minute forever. Harmless while
  // ScheduledProcessor is a no-op, but it would become duplicate delivery the day
  // that processor gains real send logic. Idempotent, so re-running is safe.
  try {
    for (const scheduler of await scheduledQueue.getJobSchedulers()) {
      if (scheduler.key && scheduler.key !== SCHEDULED_JOB_SCHEDULER_ID) {
        await scheduledQueue.removeJobScheduler(scheduler.key);
        logger.warn(`Removed stale job scheduler: ${scheduler.key}`);
      }
    }
  } catch (err) {
    // Never let cleanup stop the worker from starting.
    logger.warn(`Stale-scheduler cleanup skipped: ${(err as Error).message}`);
  }

  logger.info('📅 Scheduled message check job registered (every 1 minute)');
};

// Graceful shutdown
const shutdown = async () => {
  logger.info('Shutting down workers...');
  healthServer.close();
  await Promise.all([
    messageWorker.close(),
    automationWorker.close(),
    webhookWorker.close(),
    scheduledWorker.close(),
    scheduledQueue.close(),
    // Metrics-only queue handles (scheduledQueue is closed above).
    metricsQueues.messages.close(),
    metricsQueues.automation.close(),
    metricsQueues.webhooks.close(),
  ]);
  if (engineCommandWorker) await engineCommandWorker.close();
  if (outboundSendWorker) await outboundSendWorker.close();
  if (nestApp) await nestApp.close();
  await connection.quit();
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start workers
const start = async () => {
  // Test database connection
  await prisma.$connect();
  logger.info('📦 Database connected');

  // When the engine is hosted in the worker, bootstrap the Nest context that
  // provides the engine runtime (RealtimeEmitter, send gate, and — as they
  // relocate — EngineManager/RuleEngine/Messages/etc.). Inert when ENGINE_HOST=api.
  if (process.env.ENGINE_HOST === 'worker') {
    nestApp = await NestFactory.createApplicationContext(WorkerEngineModule);
    await nestApp.init();
    logger.info('🧩 Worker engine Nest context initialized (ENGINE_HOST=worker)');

    const engineManager = nestApp.get(EngineManagerService);
    const messages = nestApp.get(WorkerMessagesService);
    const commandProcessor = new EngineCommandProcessor(engineManager);

    // API -> worker engine commands (connect/disconnect/status/group/contacts/etc.)
    engineCommandWorker = new Worker(
      'engine-commands',
      (job) => commandProcessor.process(job),
      {
        connection,
        concurrency: 20,
        lockDuration: parseInt(process.env.WORKER_COMMAND_TIMEOUT_MS ?? '30000', 10) + 10000,
      },
    );
    engineCommandWorker.on('failed', (job, err) => {
      logger.error({ jobId: job?.id, name: job?.name, error: err.message }, 'Engine command failed');
      reportFinalFailure('engine-commands', job, err);
    });

    // Durable outbound sends drained through the per-profile send gate. Concurrency
    // 1 keeps strict FIFO; per-profile pacing is enforced by the gate itself.
    const OUTBOUND_ATTEMPTS = 3;
    outboundSendWorker = new Worker(
      'outbound-send',
      async (job) => {
        const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? OUTBOUND_ATTEMPTS);
        await messages.deliverQueued(job.data, isLastAttempt);
      },
      { connection, concurrency: 1 },
    );
    outboundSendWorker.on('failed', (job, err) => {
      logger.warn({ jobId: job?.id, attempt: job?.attemptsMade, error: err.message }, 'Queued send failed');
      reportFinalFailure('outbound-send', job, err);
    });

    logger.info('🛰️  Engine command + outbound send workers started (ENGINE_HOST=worker)');
  }

  await setupScheduledJobs();

  logger.info('🚀 Workers started');
  logger.info('📨 Message queue: concurrency 10');
  logger.info('🤖 Automation queue: concurrency 5');
  logger.info('🔔 Webhook queue: concurrency 20');
  logger.info('📅 Scheduled queue: concurrency 1');
};

start().catch((err) => {
  logger.error({ error: err.message }, 'Failed to start workers');
  process.exit(1);
});
