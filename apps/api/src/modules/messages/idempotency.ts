// MultiWA Gateway - the Idempotency-Key of the single-send routes
// apps/api/src/modules/messages/idempotency.ts
//
// A client that got no answer to a send (a timeout, a dropped connection) cannot tell whether the message went out.
// Sent again with the same Idempotency-Key, the request gets the first one's answer and sends nothing. The unique index
// of idempotency_keys lets one request of several with the same key run, on any number of API servers. A request
// without the header is handled as before.

import {
  applyDecorators,
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NestInterceptor,
  UseInterceptors,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiConflictResponse, ApiHeader, ApiUnprocessableEntityResponse } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { createHash } from 'node:crypto';
import { Observable, catchError, mergeMap, of } from 'rxjs';
import { prisma } from '@multiwa/database';

/** How long a key keeps its answer. */
export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

/** What Stripe allows, and what fits a UUID or a caller's own ids. */
const KEY = /^[\x20-\x7e]{1,255}$/;

/** The answer to the first request with a key: its status, and its body (an error's too). */
interface Answer {
  status: number;
  body: unknown;
}

const reused = () =>
  new HttpException(
    {
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      error: 'IDEMPOTENCY_KEY_REUSED',
      message: 'This Idempotency-Key was used for a different request; use a new key for each message',
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );

const inUse = () =>
  new HttpException(
    {
      statusCode: HttpStatus.CONFLICT,
      error: 'IDEMPOTENCY_KEY_IN_USE',
      message: 'The request with this Idempotency-Key has not finished; send it again later',
    },
    HttpStatus.CONFLICT,
  );

/**
 * Claims the key for this request, or answers the request with the first answer. Throws 422 for a key that came with
 * a different request, and 409 while the request that claimed it runs. A key older than 24 hours no longer counts.
 */
async function claim(scope: string, key: string, fingerprint: string): Promise<{ claimed: string } | { answer: Answer }> {
  // A claim lost to a key that is deleted meanwhile (released, or expired) is tried again, a few times at most.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return { claimed: (await prisma.idempotencyKey.create({ data: { scope, key, fingerprint }, select: { id: true } })).id };
    } catch (e) {
      if ((e as { code?: string })?.code !== 'P2002') throw e;
    }
    const held = await prisma.idempotencyKey.findUnique({ where: { scope_key: { scope, key } } });
    if (!held) continue;
    if (held.createdAt.getTime() <= Date.now() - IDEMPOTENCY_KEY_TTL_MS) {
      await prisma.idempotencyKey.deleteMany({ where: { id: held.id } });
      continue;
    }
    if (held.fingerprint !== fingerprint) throw reused();
    if (!held.response) throw inUse();
    return { answer: held.response as unknown as Answer };
  }
  throw inUse();
}

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const req = http.getRequest();
    const header: unknown = req.headers['idempotency-key'];
    if (header === undefined) return next.handle();
    // The IETF draft sends the key as a quoted string; most clients send it bare.
    const key = String(header).replace(/^"(.*)"$/, '$1');
    if (!KEY.test(key)) throw new BadRequestException('Idempotency-Key must be 1 to 255 printable ASCII characters');

    // Whose key it is. Each caller picks its own keys, so two callers may pick the same one, and neither may get the
    // other's answer: a request made with an API key is scoped to that key, since each integration keeps its own keys,
    // and one made from a dashboard sign-in to the user. The organization leads, so each row names its tenant.
    const { organizationId, apiKeyId, id: userId } = req.user;
    const scope = `${organizationId}:${apiKeyId ? `key:${apiKeyId}` : `user:${userId}`}`;
    // The route and the body as they came: the same key on another route, or with another body, is another request.
    const fingerprint = createHash('sha256')
      .update(`${context.getClass().name}.${context.getHandler().name}\n${JSON.stringify(req.body ?? null)}`)
      .digest('hex');

    const claimed = await claim(scope, key, fingerprint);
    const reply = http.getResponse<FastifyReply>();
    if ('answer' in claimed) {
      reply.header('Idempotent-Replayed', 'true');
      const { status, body } = claimed.answer;
      if (status >= 400) throw new HttpException(body as string | Record<string, unknown>, status);
      return of(body); // with the route's status, which Nest set before the interceptors ran
    }

    const id = claimed.claimed;
    return next.handle().pipe(
      mergeMap(async (body) => {
        await this.keep(id, { status: reply.statusCode, body });
        return body;
      }),
      catchError(async (error: unknown) => {
        const status = error instanceof HttpException ? error.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
        // A 4xx sent nothing (an invalid request, a disconnected profile, a send-gate refusal), so the key may be used
        // again. A 5xx is kept, as a timed-out send may still go out: a retry must not send it a second time.
        if (status < 500) await this.release(id);
        else {
          const body = error instanceof HttpException ? error.getResponse() : { statusCode: status, message: 'Internal server error' };
          await this.keep(id, { status, body });
        }
        throw error;
      }),
    );
  }

  /** Keeps the answer. Should that fail, the key answers 409 until it expires, which still sends nothing twice. */
  private async keep(id: string, answer: Answer): Promise<void> {
    try {
      await prisma.idempotencyKey.update({ where: { id }, data: { response: answer as any } }); // a handler's answer is JSON
    } catch (e) {
      this.logger.error(`Could not keep the answer of idempotency key ${id}: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }

  private async release(id: string): Promise<void> {
    try {
      await prisma.idempotencyKey.deleteMany({ where: { id } });
    } catch (e) {
      this.logger.error(`Could not release idempotency key ${id}: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }
}

/** Deletes the keys older than 24 hours, each hour: they no longer count, and nothing reads them again. */
@Injectable()
export class IdempotencyKeyPruneCron {
  private readonly logger = new Logger(IdempotencyKeyPruneCron.name);

  // The cron library calls the job with its onComplete as the first argument, so the prune takes no clock.
  @Cron(CronExpression.EVERY_HOUR)
  async prune(): Promise<void> {
    try {
      await prisma.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_KEY_TTL_MS) } } });
    } catch (e) {
      this.logger.error(`The prune of idempotency keys failed: ${String((e as Error)?.message ?? e).replace(/[\r\n]/g, '')}`);
    }
  }
}

/** An optional Idempotency-Key on a send route, and its answers in the API docs. */
export const Idempotent = () =>
  applyDecorators(
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({
      name: 'Idempotency-Key',
      required: false,
      description:
        'A key of your own for this message, such as a UUID: 1 to 255 printable ASCII characters. Sent again with the same key within 24 hours, the request sends nothing and gets the first answer, with `Idempotent-Replayed: true`.',
    }),
    ApiConflictResponse({
      description:
        'The profile is not connected (`PROFILE_DISCONNECTED`), or the request with this Idempotency-Key has not finished (`IDEMPOTENCY_KEY_IN_USE`).',
    }),
    ApiUnprocessableEntityResponse({
      description: 'This Idempotency-Key came with a different request, another body or route (`IDEMPOTENCY_KEY_REUSED`).',
    }),
  );
