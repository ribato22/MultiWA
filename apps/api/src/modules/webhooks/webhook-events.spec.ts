// The events a webhook can subscribe to are one list: @multiwa/core's. The API refuses any other name, and the
// dashboard's picker and docs/09 offer exactly that list, so nobody subscribes to an event that never arrives.

import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ALL_APP_EVENTS } from '@multiwa/core';
import { CreateWebhookDto, UpdateWebhookDto } from './dto';

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), 'utf8');
const sorted = (names: Iterable<string>) => [...new Set(names)].sort();

describe('webhook events', () => {
  it('the dashboard offers every event and no other', () => {
    const page = read('apps/admin/src/app/dashboard/webhooks/page.tsx');
    const offered = [...page.matchAll(/^\s*\{ value: '([a-z.]+)',/gm)].map((m) => m[1]);
    expect(sorted(offered)).toEqual(sorted(ALL_APP_EVENTS));
  });

  it('docs/09 lists every event and no other', () => {
    const section = read('docs/09-webhook-events.md').split('\n## Event Types\n')[1].split('\n## ')[0];
    const listed = [...section.matchAll(/^\| `([a-z.]+)` \|/gm)].map((m) => m[1]);
    expect(sorted(listed)).toEqual(sorted(ALL_APP_EVENTS));
  });

  const errors = (Dto: new () => object, events: unknown) =>
    validate(plainToInstance(Dto, { profileId: 'p-1', url: 'https://example.com/hook', events })).then((e) =>
      e.map((x) => x.property),
    );

  it('takes every event, and `test`', async () => {
    expect(await errors(CreateWebhookDto, [...ALL_APP_EVENTS, 'test'])).toEqual([]);
    expect(await errors(UpdateWebhookDto, [...ALL_APP_EVENTS, 'test'])).toEqual([]);
  });

  it('refuses a name nothing sends, and a typo', async () => {
    for (const name of ['connection.update', 'group.join', 'contact.created', 'message.recieved']) {
      expect(await errors(CreateWebhookDto, ['message.received', name])).toEqual(['events']);
      expect(await errors(UpdateWebhookDto, ['message.received', name])).toEqual(['events']);
    }
  });
});
