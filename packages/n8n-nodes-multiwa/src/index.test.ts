// The n8n nodes against a fake of n8n's node context, with MultiWA's API behind helpers.request: the trigger
// registers its own webhook in MultiWA, runs the workflow only on an event MultiWA signed, and both nodes call
// the API under /api/v1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ALL_APP_EVENTS } from '../../core/src/app-events';
import { MULTIWA_EVENTS, apiBaseUrl } from './nodes/MultiWA/GenericFunctions';
import { MultiWATrigger } from './nodes/MultiWA/MultiWATrigger.node';
import { MultiWA } from './nodes/MultiWA/MultiWA.node';

const N8N_URL = 'https://n8n.example.com/webhook/0a1b/webhook';
const API = 'https://multiwa.example.com/api/v1';

type Request = { method: string; uri: string; headers?: Record<string, string>; body?: any };

/** n8n's context for a trigger's webhook methods; `hooks` are the profile's webhooks in MultiWA. */
function hookContext(opts: { params?: Record<string, unknown>; credentials?: Record<string, unknown>; hooks?: any[]; failDelete?: number } = {}) {
  const requests: Request[] = [];
  const staticData: Record<string, unknown> = {};
  const params: Record<string, unknown> = { event: 'message.received', profileId: 'p1', ...opts.params };
  const ctx: any = {
    getNodeParameter: (name: string, fallback?: unknown) => params[name] ?? fallback,
    getCredentials: async () => ({ apiUrl: `${API}/`, apiKey: 'key-1', ...opts.credentials }),
    getNodeWebhookUrl: () => N8N_URL,
    getWorkflowStaticData: () => staticData,
    getNode: () => ({ name: 'MultiWA Trigger', type: 'n8n-nodes-multiwa.multiWATrigger', typeVersion: 1, parameters: {} }),
    helpers: {
      request: async (r: Request) => {
        requests.push(r);
        if (r.method === 'GET') return opts.hooks ?? [];
        if (r.method === 'POST') return { id: 'w1', secret: 'secret-1', ...r.body };
        if (r.method === 'DELETE' && opts.failDelete) throw Object.assign(new Error('failed'), { statusCode: opts.failDelete });
        return {};
      },
    },
  };
  return { ctx, requests, staticData };
}
const lifecycle = new MultiWATrigger().webhookMethods.default;

test("the trigger offers the events MultiWA sends, and the credential's URL ends with /api/v1", () => {
  assert.deepEqual([...MULTIWA_EVENTS].sort(), [...ALL_APP_EVENTS].sort());
  const event = new MultiWATrigger().description.properties.find((p) => p.name === 'event')!;
  assert.deepEqual((event.options as { value: string }[]).map((o) => o.value), [...MULTIWA_EVENTS, '*']);

  assert.equal(apiBaseUrl('https://multiwa.example.com/api/v1/'), API);
  assert.equal(apiBaseUrl('https://multiwa.example.com/api'), API); // the placeholder the credential once showed
  assert.equal(apiBaseUrl(' https://multiwa.example.com/api/ '), API);
});

test('activation registers a webhook for the profile and event, and keeps its id and secret', async () => {
  const { ctx, requests, staticData } = hookContext();
  assert.equal(await lifecycle.checkExists.call(ctx), false);
  assert.equal(await lifecycle.create.call(ctx), true);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.uri}`), [`GET ${API}/webhooks?profileId=p1`, `POST ${API}/webhooks`]);
  assert.deepEqual(requests[1].body, { profileId: 'p1', url: N8N_URL, events: ['message.received'] });
  assert.equal(requests[1].headers?.['X-API-Key'], 'key-1');
  assert.deepEqual(staticData, { webhookId: 'w1', secret: 'secret-1' });
});

test("All Events subscribes to every event; with no Profile ID the credential's default is used, and with neither activation fails", async () => {
  const { ctx, requests } = hookContext({ params: { event: '*', profileId: '' }, credentials: { defaultProfileId: 'p9' } });
  await lifecycle.create.call(ctx);
  assert.deepEqual(requests[0].body, { profileId: 'p9', url: N8N_URL, events: [...MULTIWA_EVENTS] });

  const neither = hookContext({ params: { profileId: '' } });
  await assert.rejects(lifecycle.create.call(neither.ctx), /Profile ID/);
  assert.equal(neither.requests.length, 0);
});

test('a webhook already there for this URL is reused and brought in line, not added a second time', async () => {
  const mine = { id: 'w0', url: N8N_URL, events: ['message.sent'], enabled: false, secret: 'secret-0' };
  const other = { id: 'w7', url: 'https://crm.example.com/hook', events: ['message.received'], enabled: true, secret: 'x' };
  const { ctx, requests, staticData } = hookContext({ hooks: [other, mine] });
  assert.equal(await lifecycle.checkExists.call(ctx), true);
  assert.deepEqual(requests.slice(1).map((r) => [`${r.method} ${r.uri}`, r.body]), [[`PUT ${API}/webhooks/w0`, { events: ['message.received'], enabled: true }]]);
  assert.deepEqual(staticData, { webhookId: 'w0', secret: 'secret-0' });

  const inLine = hookContext({ hooks: [{ ...mine, events: ['message.received'], enabled: true }] });
  assert.equal(await lifecycle.checkExists.call(inLine.ctx), true);
  assert.equal(inLine.requests.length, 1); // the GET only
});

test('deactivation deletes the webhook; one deleted in MultiWA already counts as gone', async () => {
  for (const [failDelete, removed] of [[undefined, true], [404, true], [500, false]] as const) {
    const { ctx, requests, staticData } = hookContext({ failDelete });
    Object.assign(staticData, { webhookId: 'w1', secret: 'secret-1' });
    assert.equal(await lifecycle.delete.call(ctx), removed);
    assert.deepEqual(requests.map((r) => `${r.method} ${r.uri}`), [`DELETE ${API}/webhooks/w1`]);
    assert.deepEqual(staticData, removed ? {} : { webhookId: 'w1', secret: 'secret-1' });
  }
});

test('an event runs the workflow only when MultiWA signed it, lately, with the secret of this webhook', async () => {
  const deliver = async (body: object, sign: (raw: string) => string | undefined) => {
    const raw = JSON.stringify(body);
    const response = { code: 200, status(code: number) { this.code = code; return this; }, send() { return this; }, end() { return this; } };
    const signature = sign(raw);
    const ctx: any = {
      getRequestObject: () => ({ body, rawBody: Buffer.from(raw), readRawBody: async () => undefined, header: (name: string) => (name.toLowerCase() === 'x-multiwa-signature' ? signature : undefined) }),
      getResponseObject: () => response,
      getWorkflowStaticData: () => ({ webhookId: 'w1', secret: 'secret-1' }),
      getNodeParameter: (name: string, fallback?: unknown) => ({ event: 'message.received', profileId: '' } as Record<string, unknown>)[name] ?? fallback,
    };
    return { result: await new MultiWATrigger().webhook.call(ctx), status: response.code };
  };
  const hmac = (secret: string) => (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  const event = (minutesAgo: number, name = 'message.received') => ({ event: name, timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(), profileId: 'p1', data: { body: 'hi' } });

  const fresh = event(0);
  const signed = await deliver(fresh, hmac('secret-1'));
  assert.deepEqual(signed.result.workflowData, [[{ json: fresh }]]);

  for (const [why, body, sign] of [
    ['unsigned', event(0), () => undefined],
    ['another secret', event(0), hmac('secret-2')],
    ['signed 6 minutes ago', event(6), hmac('secret-1')],
  ] as const) {
    const { result, status } = await deliver(body, sign);
    assert.equal(status, 401, why);
    assert.deepEqual(result, { noWebhookResponse: true }, why);
  }

  // Another event: answered (n8n's 200), and the workflow does not start.
  assert.deepEqual((await deliver(event(0, 'message.sent'), hmac('secret-1'))).result, {});
});

test('the action node sends under /api/v1, with the API key', async () => {
  const requests: Request[] = [];
  const params: Record<string, unknown> = { operation: 'sendText', profileId: 'p1', to: '6281100000001', text: 'Halo' };
  const ctx: any = {
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name: string, _i: number, fallback?: unknown) => params[name] ?? fallback,
    getCredentials: async () => ({ apiUrl: 'https://multiwa.example.com/api', apiKey: 'key-1' }),
    getNode: () => ({ name: 'MultiWA' }),
    continueOnFail: () => false,
    helpers: { request: async (r: Request) => (requests.push(r), { id: 'm1' }) },
  };
  const [[item]] = await new MultiWA().execute.call(ctx);
  assert.deepEqual(item.json, { id: 'm1' });
  assert.equal(requests[0].uri, `${API}/messages/text`);
  assert.deepEqual(requests[0].body, { profileId: 'p1', to: '6281100000001', text: 'Halo' });
  assert.equal(requests[0].headers?.['X-API-Key'], 'key-1');
});
