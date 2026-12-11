// The DTOs that replaced inline body types, through the global pipe's settings: what a well-formed body keeps, and the
// malformed ones it refuses with a 400 instead of letting a service fail on them.
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CompleteDto, SearchKnowledgeDto, TranslateDto } from '../modules/ai/dto';
import { CreateApiKeyDto } from '../modules/api-keys/dto';
import { ChangePasswordDto, UpdatePreferencesDto } from '../modules/auth/dto';
import { ReorderAutomationsDto } from '../modules/automation/dto';
import { WebhookReplyConfigDto } from '../modules/autoreply/dto';
import { ContactTagsDto } from '../modules/contacts/dto';
import { PushSubscriptionDto } from '../modules/notifications/dto';
import { SmtpConfigDto, StorageConfigDto } from '../modules/settings/dto';

const pipe = new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } });
const run = (metatype: new () => object, value: unknown) => pipe.transform(value, { type: 'body', metatype, data: '' });

describe('body DTOs', () => {
  it('keep the AI endpoints\' fields, which the whitelist used to drop all of', async () => {
    expect(await run(TranslateDto, { message: 'Halo', targetLanguage: 'English' })).toEqual({ message: 'Halo', targetLanguage: 'English' });
    expect(await run(CompleteDto, { prompt: 'Hi', maxTokens: 50, temperature: 0.2 })).toMatchObject({ prompt: 'Hi', maxTokens: 50 });
  });

  it('keep the preferences the server reads, and only those', async () => {
    const out = await run(UpdatePreferencesDto, { notifyOnMessage: false, pushNotifications: true, isAdmin: true });
    expect(out).toEqual({ notifyOnMessage: false, pushNotifications: true });
  });

  it('keep a well-formed push subscription, with its keys', async () => {
    const body = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } };
    expect(await run(PushSubscriptionDto, body)).toMatchObject(body);
  });

  it.each<[string, new () => object, object]>([
    ['permissions that are not a list', CreateApiKeyDto, { name: 'k', permissions: 'messages:read' }],
    ['a scope that does not exist', CreateApiKeyDto, { name: 'k', permissions: ['messages:raed'] }],
    ['a negative expiry', CreateApiKeyDto, { name: 'k', expiresInDays: -1 }],
    ['a key with no name', CreateApiKeyDto, { permissions: ['*'] }],
    ['a new password under 12 characters', ChangePasswordDto, { currentPassword: 'x', newPassword: 'short' }],
    ['a missing new password', ChangePasswordDto, { currentPassword: 'x' }],
    ['a preference that is not true or false', UpdatePreferencesDto, { notifyOnMessage: 'no' }],
    ['a subscription without keys', PushSubscriptionDto, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' }],
    ['tags that are not a list', ContactTagsDto, { tags: 'vip' }],
    ['an order that is not a list', ReorderAutomationsDto, { profileId: 'p1', order: 'a,b' }],
    ['enabled that is not true or false', WebhookReplyConfigDto, { profileId: 'p1', webhookUrl: '', enabled: 'yes' }],
    ['a storage type that does not exist', StorageConfigDto, { type: 'ftp' }],
    ['an SMTP port out of range', SmtpConfigDto, { port: 70000 }],
    ['an empty prompt', CompleteDto, { prompt: '' }],
    ['more than 50 search results', SearchKnowledgeDto, { query: 'q', maxResults: 500 }],
  ])('refuse %s', async (_label, metatype, body) => {
    await expect(run(metatype, body)).rejects.toBeInstanceOf(BadRequestException);
  });
});
