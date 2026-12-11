// ContactsService Unit Tests — locks three invariants:
//   1. A contact is stored and checked under its normalized number (common/phone.ts):
//      any Indonesian spelling of a number collapses to one digits-only, 62-prefixed form.
//   2. The #80 type-confusion fix: addTags/removeTags coerce a non-array/non-string
//      `tags` argument to [] so it can NEVER throw on spread, and removeTags never
//      falls back to String.includes substring matching that would delete unrelated
//      tags. A malformed input must leave existing tags untouched.
//   3. create() de-dupes tags when merging into an existing contact.
// Prisma and the engine services are mocked, so these run without a DB or engine.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({
  prisma: {
    contact: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    profile: { findUnique: vi.fn() },
  },
}));

// Light stubs so importing the service never pulls in engine adapters / puppeteer.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));
vi.mock('../engine-commands/engine-commands.service', () => ({ EngineCommandsService: class {} }));

import { prisma } from '@multiwa/database';
import { ContactsService } from './contacts.service';

function makeService(): ContactsService {
  // The constructor only stores its deps; none are touched on the paths tested here.
  return new ContactsService({} as any, {} as any);
}

describe('ContactsService', () => {
  let service: ContactsService;

  beforeEach(() => {
    vi.mocked(prisma.contact.findFirst).mockReset();
    vi.mocked(prisma.contact.findUnique).mockReset();
    vi.mocked(prisma.contact.create).mockReset();
    vi.mocked(prisma.contact.update).mockReset();
    // update/create echo the data back so the return value is inspectable.
    (prisma.contact.update as any).mockImplementation(async (args: any) => args.data);
    (prisma.contact.create as any).mockImplementation(async (args: any) => args.data);
    service = makeService();
  });

  describe('numbers are normalized (common/phone.ts)', () => {
    it('create() looks the contact up and stores it under the normalized number', async () => {
      await service.create({ profileId: 'p1', phone: '+62 812-3456-7890' } as any);
      expect(prisma.contact.findFirst).toHaveBeenCalledWith({ where: { profileId: 'p1', phone: '6281234567890' } });
      expect(prisma.contact.create).toHaveBeenCalledWith({
        data: { profileId: 'p1', phone: '6281234567890', name: undefined, tags: [], metadata: {} },
      });
    });

    it('validatePhone() answers the normalized number, and keeps a foreign country code', async () => {
      vi.mocked(prisma.profile.findUnique).mockResolvedValue({ id: 'p1', status: 'disconnected' } as any);
      expect(await service.validatePhone('p1', '(0812) 3456-7890')).toMatchObject({ phone: '6281234567890', validFormat: true, isIndonesian: true });
      expect(await service.validatePhone('p1', '+1 (415) 555-2671')).toMatchObject({ phone: '14155552671', isIndonesian: false });
    });
  });

  describe('addTags — #80 type-confusion safety + de-dup', () => {
    beforeEach(() => {
      vi.mocked(prisma.contact.findUnique).mockResolvedValue({
        id: 'c1',
        tags: ['vip', 'customer'],
      } as any);
    });

    it('does NOT throw and leaves tags untouched when `tags` is not an array', async () => {
      await expect(service.addTags('c1', 5 as any)).resolves.toBeDefined();
      expect(prisma.contact.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { tags: ['vip', 'customer'] },
      });
    });

    it('keeps only string entries and de-dupes against existing tags', async () => {
      await service.addTags('c1', ['vip', 'new', 5, null, 'new'] as any);
      expect(prisma.contact.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { tags: ['vip', 'customer', 'new'] },
      });
    });
  });

  describe('removeTags — #80 type-confusion safety', () => {
    beforeEach(() => {
      vi.mocked(prisma.contact.findUnique).mockResolvedValue({
        id: 'c1',
        tags: ['vip', 'customer'],
      } as any);
    });

    it('does NOT substring-delete when `tagsToRemove` is a bare string (fix, not String.includes)', async () => {
      // Pre-fix this ran 'vip'.includes('vip') === true and would have dropped the
      // 'vip' tag. The fix coerces the string to [] so nothing is removed.
      await expect(service.removeTags('c1', 'vip' as any)).resolves.toBeDefined();
      expect(prisma.contact.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { tags: ['vip', 'customer'] },
      });
    });

    it('removes exactly the matching tags for a proper array', async () => {
      await service.removeTags('c1', ['vip']);
      expect(prisma.contact.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { tags: ['customer'] },
      });
    });
  });

  describe('create', () => {
    it('de-dupes tags when merging into an existing contact', async () => {
      vi.mocked(prisma.contact.findFirst).mockResolvedValue({
        id: 'c1',
        name: 'Existing',
        tags: ['a', 'b'],
        metadata: {},
      } as any);

      await service.create({
        profileId: 'p',
        phone: '081234567890',
        name: 'New',
        tags: ['b', 'c', 'c'],
      } as any);

      expect(prisma.contact.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'c1' },
          data: expect.objectContaining({ tags: ['a', 'b', 'c'] }),
        }),
      );
    });

    it('normalizes the phone before lookup and create for a new contact', async () => {
      vi.mocked(prisma.contact.findFirst).mockResolvedValue(null);

      await service.create({ profileId: 'p', phone: '081234567890', name: 'New' } as any);

      expect(prisma.contact.findFirst).toHaveBeenCalledWith({
        where: { profileId: 'p', phone: '6281234567890' },
      });
      expect(prisma.contact.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phone: '6281234567890', tags: [] }),
        }),
      );
    });
  });

  // ?limit=1000000 would load a whole table into one answer: the list takes at most 1000 rows, and says so.
  describe('findAll', () => {
    it('answers at most 1000 rows, and the limit it used', async () => {
      vi.mocked(prisma.contact.findMany).mockReset().mockResolvedValue([]);
      vi.mocked(prisma.contact.count).mockReset().mockResolvedValue(0);
      expect(await service.findAll('p', { limit: 1_000_000 })).toMatchObject({ limit: 1000 });
      expect(vi.mocked(prisma.contact.findMany).mock.calls[0][0]).toMatchObject({ take: 1000 });
    });

    it('searches the name, the number and the WhatsApp name of the profile for the text typed', async () => {
      vi.mocked(prisma.contact.findMany).mockReset().mockResolvedValue([]);
      vi.mocked(prisma.contact.count).mockReset().mockResolvedValue(0);
      await service.findAll('p', { search: 'jane' });
      const where = {
        profileId: 'p',
        OR: [
          { name: { contains: 'jane', mode: 'insensitive' } },
          { phone: { contains: 'jane' } },
          { whatsappName: { contains: 'jane', mode: 'insensitive' } },
        ],
      };
      expect(vi.mocked(prisma.contact.findMany).mock.calls[0][0]).toMatchObject({ where });
      expect(prisma.contact.count).toHaveBeenCalledWith({ where });
    });

    it("searches for the text typed: a search's %, _ and \\ are no wildcards", async () => {
      vi.mocked(prisma.contact.findMany).mockReset().mockResolvedValue([]);
      vi.mocked(prisma.contact.count).mockReset().mockResolvedValue(0);
      await service.findAll('p', { search: '50%_off\\' });
      const text = '50\\%\\_off\\\\';
      const where = {
        profileId: 'p',
        OR: [
          { name: { contains: text, mode: 'insensitive' } },
          { phone: { contains: text } },
          { whatsappName: { contains: text, mode: 'insensitive' } },
        ],
      };
      expect(vi.mocked(prisma.contact.findMany).mock.calls[0][0]).toMatchObject({ where });
      expect(prisma.contact.count).toHaveBeenCalledWith({ where });
    });
  });

  describe('exportToCsv — a cell never runs as a spreadsheet formula', () => {
    it('gives a formula-like cell a leading quote, quotes a cell with a comma or quote, and leaves the rest', async () => {
      const createdAt = new Date('2026-12-11T00:00:00Z');
      vi.mocked(prisma.contact.findMany).mockResolvedValue([
        { phone: '6281100000001', name: '=HYPERLINK("https://example.com","click")', whatsappName: '@SUM(A1)', tags: ['-2+3', 'vip'], createdAt },
        { phone: '6281100000002', name: 'Budi, Jr.', whatsappName: '+62 811', tags: [], createdAt },
        { phone: '6281100000003', name: '\tTAB', whatsappName: '\rCR', tags: [], createdAt },
        { phone: '6281100000004', name: 'Ani', whatsappName: null, tags: ['a-b'], createdAt },
      ] as any);
      const { csv } = await makeService().exportToCsv('p1');
      expect(csv.split('\n')).toEqual([
        'phone,name,whatsapp_name,tags,created_at',
        `6281100000001,"'=HYPERLINK(""https://example.com"",""click"")",'@SUM(A1),'-2+3;vip,2026-12-11T00:00:00.000Z`,
        `6281100000002,"Budi, Jr.",'+62 811,,2026-12-11T00:00:00.000Z`,
        `6281100000003,'\tTAB,"'\rCR",,2026-12-11T00:00:00.000Z`,
        '6281100000004,Ani,,a-b,2026-12-11T00:00:00.000Z',
      ]);
    });
  });
});
