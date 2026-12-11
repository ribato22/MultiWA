// A route that checks the password takes 5 tries a minute, as signing in does: a stolen token must not test passwords
// at the global 120 a minute.
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AuthController } from './auth.controller';
import { GdprController } from '../accounts/gdpr.controller';

const limitOf = (handler: object) => [Reflect.getMetadata('THROTTLER:LIMITdefault', handler), Reflect.getMetadata('THROTTLER:TTLdefault', handler)];

describe('routes that check the password', () => {
  it.each([
    ['POST /auth/login', AuthController.prototype.login],
    ['POST /auth/2fa/verify', AuthController.prototype.verify2FA],
    ['POST /auth/change-password', AuthController.prototype.changePassword],
    ['POST /auth/2fa/disable', AuthController.prototype.disable2FA],
    ['POST /auth/2fa/backup-codes', AuthController.prototype.regenerateBackupCodes],
    ['DELETE /auth/account', AuthController.prototype.deleteAccount],
    ['DELETE /account/delete', GdprController.prototype.deleteAccount],
  ])('%s takes 5 a minute', (_route, handler) => {
    expect(limitOf(handler)).toEqual([5, 60000]);
  });
});
