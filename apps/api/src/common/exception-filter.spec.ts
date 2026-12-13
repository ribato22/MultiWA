// The API's exception filter: an error Nest did not expect is answered 500 as before, and logged once, with the id
// of its request (the X-Request-Id the caller got), so a caller who quotes it leads to the error and its stack.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentsHost, Controller, Get, IntrinsicException, Logger } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { configureApp } from '../app.factory';
import { AppExceptionFilter } from './exception-filter';

function request(id: string) {
  const response = {};
  const adapter = { reply: vi.fn(), isHeadersSent: vi.fn(() => false), end: vi.fn() };
  const host = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ id }), getResponse: () => response }),
    getArgByIndex: (i: number) => (i === 1 ? response : { id }),
  } as unknown as ArgumentsHost;
  // Nest's own logger for these errors is a Logger too: a second line would show here.
  const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  return { filter: new AppExceptionFilter(adapter as any), host, adapter, response, logged };
}

afterEach(() => vi.restoreAllMocks());

describe('an error Nest did not expect', () => {
  it("is answered 500 as Nest answers it, and logged once, with its stack and its request's id", () => {
    const { filter, host, adapter, response, logged } = request('3f2b9c1d-0e7a-46c5-8b1d-2e3f4a5b6c7d');
    const error = new Error('Cannot read properties of undefined');
    filter.catch(error, host);
    expect(adapter.reply).toHaveBeenCalledWith(response, { statusCode: 500, message: 'Internal server error' }, 500);
    expect(logged.mock.calls).toEqual([
      ['Cannot read properties of undefined (request 3f2b9c1d-0e7a-46c5-8b1d-2e3f4a5b6c7d)', error.stack],
    ]);
  });

  it('that Nest does not log (an IntrinsicException) is still answered 500, and not logged', () => {
    const { filter, host, adapter, response, logged } = request('req-1');
    filter.catch(new IntrinsicException('quiet'), host);
    expect(adapter.reply).toHaveBeenCalledWith(response, { statusCode: 500, message: 'Internal server error' }, 500);
    expect(logged).not.toHaveBeenCalled();
  });
});

@Controller('broken')
class BrokenController {
  @Get()
  get(): never {
    throw new TypeError("Cannot read properties of undefined (reading 'id')");
  }
}

describe('in the API, over HTTP', () => {
  it('the line names the X-Request-Id the caller got with its 500', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BrokenController],
      providers: [{ provide: APP_FILTER, useClass: AppExceptionFilter }],
    }).compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await configureApp(app); // the request ids, as main.ts sets them up
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/broken', headers: { 'x-request-id': 'call-42' } });
      expect([res.statusCode, res.headers['x-request-id'], res.json()]).toEqual([500, 'call-42', { statusCode: 500, message: 'Internal server error' }]);
      expect(logged.mock.calls).toEqual([
        ["Cannot read properties of undefined (reading 'id') (request call-42)", expect.stringContaining('BrokenController.get')],
      ]);
    } finally {
      await app.close();
    }
  });
});
