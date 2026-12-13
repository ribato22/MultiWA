// The interceptor writes one audit entry for each change made through the API and for each bulk read of data, none
// for the other reads, and a failed sign-in as one. Which routes those are is held by audit-actions.spec.ts.
import { describe, it, expect, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError, type Observable } from 'rxjs';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { AuditInterceptor } from './audit.interceptor';
import type { AuditService } from './audit.service';

class ContactsController {
  exportCsv() {}
  findAll() {}
  create() {}
}
class AuthController {
  login() {}
}
class GdprController {
  exportData() {}
}
class StatisticsController {
  refresh() {}
}
class WidgetsController {
  spin() {}
}

const user = { id: 'u1', organizationId: 'o1' };

function run(
  controller: { name: string; prototype: any },
  handler: string,
  req: Record<string, any>,
  outcome: Observable<unknown> = of('done'),
  log = vi.fn().mockResolvedValue(undefined),
) {
  const audit = { log };
  const context = { switchToHttp: () => ({ getRequest: () => req }), getClass: () => controller, getHandler: () => controller.prototype[handler] };
  const handle = vi.fn(() => outcome);
  const result = lastValueFrom(new AuditInterceptor(audit as unknown as AuditService).intercept(context as any, { handle }));
  return { audit, result, handle };
}

describe('AuditInterceptor', () => {
  it('audits a GET of an export, the contacts as contact.export and an account as auth.account_export, no other GET, no HEAD', async () => {
    const exported = run(ContactsController, 'exportCsv', { method: 'GET', user, ip: '203.0.113.9', headers: { 'user-agent': 'UA' } });
    expect(await exported.result).toBe('done');
    expect(exported.audit.log).toHaveBeenCalledWith({
      action: 'contact.export',
      userId: 'u1',
      organizationId: 'o1',
      resourceType: 'contacts',
      resourceId: undefined,
      metadata: { status: 'success' },
      ip: '203.0.113.9',
      userAgent: 'UA',
    });
    const account = run(GdprController, 'exportData', { method: 'GET', user, headers: {} });
    await account.result;
    expect(account.audit.log.mock.calls[0][0]).toMatchObject({ action: 'auth.account_export', userId: 'u1', organizationId: 'o1' });
    for (const [handler, method] of [['findAll', 'GET'], ['exportCsv', 'HEAD']]) {
      const read = run(ContactsController, handler, { method, user, headers: {} });
      expect(await read.result).toBe('done');
      expect(read.audit.log).not.toHaveBeenCalled();
    }
  });

  it('audits a change with its action, its resource and the parts of its body that are safe to keep', async () => {
    const created = run(ContactsController, 'create', {
      method: 'POST',
      user,
      headers: { 'x-forwarded-for': '198.51.100.7' },
      params: {},
      body: { name: 'Ana', phone: '628123456789', profileId: 'p1', password: 'secret' },
    });
    await created.result;
    expect(created.audit.log.mock.calls[0][0]).toMatchObject({
      action: 'contact.create',
      resourceId: 'p1',
      metadata: { name: 'Ana', profileId: 'p1', status: 'success' },
      ip: '198.51.100.7',
    });
    expect(Object.keys(created.audit.log.mock.calls[0][0].metadata).sort()).toEqual(['name', 'profileId', 'status']);

    const spun = run(WidgetsController, 'spin', { method: 'PUT', user, headers: {}, params: { id: 'w1' } });
    await spun.result;
    expect(spun.audit.log.mock.calls[0][0]).toMatchObject({ action: 'widgets.spin', resourceType: 'widgets', resourceId: 'w1', metadata: { targetId: 'w1' } });

    const skipped = run(StatisticsController, 'refresh', { method: 'POST', user, headers: {} });
    await skipped.result;
    expect(skipped.audit.log).not.toHaveBeenCalled();
  });

  it('audits a failed sign-in as one, no other failure, and both still fail', async () => {
    const login = run(AuthController, 'login', { method: 'POST', headers: {}, body: {} }, throwError(() => new Error('Invalid credentials')));
    await expect(login.result).rejects.toThrow('Invalid credentials');
    expect(login.audit.log.mock.calls[0][0]).toMatchObject({ action: 'auth.login_failed', metadata: { status: 'failed', error: 'Invalid credentials' } });

    const create = run(ContactsController, 'create', { method: 'POST', user, headers: {}, body: {} }, throwError(() => new Error('Bad phone')));
    await expect(create.result).rejects.toThrow('Bad phone');
    expect(create.audit.log).not.toHaveBeenCalled();
  });

  it('a failed audit write is a warning, and the request still answers', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const created = run(ContactsController, 'create', { method: 'POST', user, headers: {}, body: {} }, of('done'), vi.fn().mockRejectedValue(new Error('database down')));
    expect(await created.result).toBe('done');
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Failed to log audit: database down'));
    warn.mockRestore();
  });
});
