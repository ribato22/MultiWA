// Each organizations route works on the signed-in user's organization, never one the request names, and the team
// changes also hand over who asks. Who may call a route is held by role-route-coverage.spec.ts.
import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
vi.mock('./organizations.service', () => ({ OrganizationsService: class {} }));

import { OrganizationsController } from './organizations.controller';
import type { OrganizationsService } from './organizations.service';
import { AddMemberDto, UpdateMemberRoleDto, UpdateOrganizationDto } from './dto';

const user = { id: 'u1', role: 'admin', organizationId: 'org-1' };
const req = { user };

describe('OrganizationsController', () => {
  it.each([
    ['getCurrent', 'findById', [req], ['org-1']],
    ['update', 'update', [req, { name: 'Acme' }], ['org-1', { name: 'Acme' }]],
    ['listMembers', 'listMembers', [req], ['org-1']],
    ['addMember', 'addMember', [req, { email: 'a@example.com', name: 'A' }], ['org-1', user, { email: 'a@example.com', name: 'A' }]],
    ['updateMemberRole', 'updateMemberRole', [req, 'm1', { role: 'viewer' }], ['org-1', user, 'm1', 'viewer']],
    ['removeMember', 'removeMember', [req, 'm1'], ['org-1', user, 'm1']],
    ['passwordResetLink', 'passwordResetLink', [req, 'm1'], ['org-1', user, 'm1']],
  ] as const)('%s', async (route, method, args, expected) => {
    const service = { [method]: vi.fn().mockResolvedValue('answer') };
    const controller = new OrganizationsController(service as unknown as OrganizationsService);

    await expect((controller[route] as (...a: unknown[]) => Promise<unknown>)(...args)).resolves.toBe('answer');
    expect(service[method]).toHaveBeenCalledWith(...expected);
  });
});

describe('organizations request bodies', () => {
  const refused = async (dto: new () => object, body: object) => (await validate(plainToInstance(dto, body))).map((e) => e.property);

  it('a member needs an email and a name; an organization name, when sent, is not empty', async () => {
    expect(await refused(AddMemberDto, { email: 'a@example.com', name: 'A', role: 'viewer' })).toEqual([]);
    expect(await refused(AddMemberDto, { email: 'a@example.com', name: '' })).toEqual(['name']);
    expect(await refused(AddMemberDto, { email: 'not an email', name: 'A' })).toEqual(['email']);
    expect(await refused(UpdateOrganizationDto, { name: '' })).toEqual(['name']);
    expect(await refused(UpdateOrganizationDto, { settings: { theme: 'dark' } })).toEqual([]);
  });

  it('a time zone, when sent, is one Intl knows', async () => {
    expect(await refused(UpdateOrganizationDto, { timezone: 'America/New_York' })).toEqual([]);
    expect(await refused(UpdateOrganizationDto, { timezone: 'Asia/Kathmandu', name: 'Acme' })).toEqual([]);
    expect(await refused(UpdateOrganizationDto, { name: 'Acme' })).toEqual([]);
    for (const timezone of ['Mars/Olympus_Mons', 'Etc/Unknown', '', 7, null]) {
      expect(await refused(UpdateOrganizationDto, { timezone })).toEqual(['timezone']);
    }
  });

  it('documents the roles the team routes give, and no other', () => {
    const documented = (dto: object) => Reflect.getMetadata('swagger/apiModelProperties', dto, 'role').enum;
    expect(documented(AddMemberDto.prototype)).toEqual(['admin', 'member', 'viewer']);
    expect(documented(UpdateMemberRoleDto.prototype)).toEqual(['admin', 'member', 'viewer']);
  });
});
