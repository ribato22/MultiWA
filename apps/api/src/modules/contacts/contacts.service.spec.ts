// ContactsService Unit Tests — locks three invariants:
//   1. A contact is stored and checked under its normalized number (common/phone.ts):
//      any Indonesian spelling of a number collapses to one digits-only, 62-prefixed form.
//   2. The #80 type-confusion fix: addTags/removeTags coerce a non-array/non-string
//      `tags` argument to [] so it can NEVER throw on spread, and removeTags never
//      falls back to String.includes substring matching that would delete unrelated
//      tags. A malformed input must leave existing tags untouched.
//   3. create() de-dupes tags when merging into an existing contact.
// And the rest of the contact book: an update stores its number as create() does, the imports (JSON and CSV, the CSV
// export read back the same), the sync from WhatsApp, the number checks, and the WhatsApp address book.
// Prisma and the engine services are mocked, so these run without a DB or engine.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GatewayTimeoutException, type HttpException } from '@nestjs/common';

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
    $queryRaw: vi.fn(),
  },
}));

// Light stubs so importing the service never pulls in engine adapters / puppeteer.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));
vi.mock('../engine-commands/engine-commands.service', () => ({ EngineCommandsService: class {} }));

import { prisma } from '@multiwa/database';
import { ContactsService } from './contacts.service';

/** The status and the message of the answer a call fails with. */
const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);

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

  describe('tagCounts', () => {
    it("answers each of the profile's tags with how many contacts carry it, as numbers", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ tag: 'vip', count: 12n }, { tag: 'new', count: 3n }] as any);
      expect(await service.tagCounts('p-1')).toEqual([{ tag: 'vip', count: 12 }, { tag: 'new', count: 3 }]);
      // The profile is a bound parameter, never part of the SQL text.
      const [sql, ...values] = vi.mocked(prisma.$queryRaw).mock.calls[0] as unknown as [string[], ...unknown[]];
      expect(values).toEqual(['p-1']);
      expect(sql.join('')).not.toContain('p-1');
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

  describe('update', () => {
    beforeEach(() => vi.mocked(prisma.contact.findUnique).mockResolvedValue({ id: 'c1' } as any));

    it('stores a new number normalized, as create() does, and the other fields as given', async () => {
      await service.update('c1', { phone: '0812-3456-7890', name: 'Ana', tags: ['vip'] });

      expect(prisma.contact.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { phone: '6281234567890', name: 'Ana', tags: ['vip'] },
      });
      await service.update('c1', { name: 'Ana B' });
      expect(vi.mocked(prisma.contact.update).mock.lastCall?.[0]).toEqual({ where: { id: 'c1' }, data: { name: 'Ana B' } });
    });

    it('a number another contact of the profile has: 409; one with no digits: 400, and nothing written', async () => {
      vi.mocked(prisma.contact.update).mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
      expect(await failure(service.update('c1', { phone: '6281234567890' }))).toEqual([409, 'The profile already has a contact with this number']);

      vi.mocked(prisma.contact.update).mockClear();
      expect(await failure(service.update('c1', { phone: 'n/a' }))).toEqual([400, 'The phone number has no digits']);
      expect(prisma.contact.update).not.toHaveBeenCalled();
    });

    it('create() refuses a number with no digits too', async () => {
      expect(await failure(service.create({ profileId: 'p1', phone: '-' }))).toEqual([400, 'The phone number has no digits']);
      expect(prisma.contact.create).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('deletes a contact, and one that is not there: 404', async () => {
      vi.mocked(prisma.contact.findUnique).mockResolvedValueOnce({ id: 'c1' } as any);
      expect(await service.delete('c1')).toEqual({ success: true });
      expect(prisma.contact.delete).toHaveBeenCalledWith({ where: { id: 'c1' } });

      vi.mocked(prisma.contact.findUnique).mockResolvedValueOnce(null);
      expect(await failure(service.delete('gone'))).toEqual([404, 'Contact not found']);
    });
  });

  describe('bulkImport', () => {
    it('creates the new numbers, merges into the known ones, and counts a row it cannot store', async () => {
      vi.mocked(prisma.contact.findFirst)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'c2', name: 'Budi', tags: ['old'] } as any);

      const result = await service.bulkImport({
        profileId: 'p1',
        contacts: [
          { phone: '0811-1', name: 'Ana', tags: ['new'] },
          { phone: '62812', tags: ['old', 'vip'] },
          { phone: 'n/a', name: 'Nobody' },
        ],
      });

      expect(result).toEqual({ created: 1, updated: 1, failed: 1, errors: ['n/a: The phone number has no digits'] });
      expect(prisma.contact.create).toHaveBeenCalledWith({ data: { profileId: 'p1', phone: '628111', name: 'Ana', tags: ['new'], metadata: {} } });
      expect(prisma.contact.update).toHaveBeenCalledWith({ where: { id: 'c2' }, data: { name: 'Budi', tags: ['old', 'vip'] } });
    });
  });

  describe('importFromCsv', () => {
    const csv = (...lines: string[]) => service.importFromCsv({ profileId: 'p1', csvData: lines.join('\r\n') });
    const created = () => vi.mocked(prisma.contact.create).mock.calls.map(([args]) => args.data);

    it('refuses csvData that is not text before reading it', async () => {
      await expect(service.importFromCsv({ profileId: 'p1', csvData: { length: 1e9 } as unknown as string })).rejects.toThrow('csvData must be text');
      expect(prisma.contact.findFirst).not.toHaveBeenCalled();
    });

    it('reads a quoted header, quoted cells, "" as a quote, Indonesian column names and ; between tags', async () => {
      vi.mocked(prisma.contact.findFirst).mockResolvedValue(null);

      const result = await csv('"Nama","Nomor","Label"', '"Ana ""Boss"" Lee","0811-1",vip; buyer', 'Budi,628122,', '', ',,');

      expect(result).toEqual({ created: 2, updated: 0, failed: 1, errors: ['Row 5: Empty phone number'] });
      expect(created()).toEqual([
        { profileId: 'p1', phone: '628111', name: 'Ana "Boss" Lee', tags: ['vip', 'buyer'], metadata: {} },
        { profileId: 'p1', phone: '628122', name: 'Budi', tags: [], metadata: {} },
      ]);
    });

    it('reads back what the export wrote', async () => {
      const createdAt = new Date('2026-12-13T00:00:00Z');
      vi.mocked(prisma.contact.findMany).mockResolvedValue([
        { phone: '628111', name: 'Ana "Boss", Lee', whatsappName: null, tags: ['vip', 'buyer'], createdAt },
      ] as any);
      vi.mocked(prisma.contact.findFirst).mockResolvedValue(null);

      await service.importFromCsv({ profileId: 'p2', csvData: (await service.exportToCsv('p1')).csv });

      expect(created()).toEqual([{ profileId: 'p2', phone: '628111', name: 'Ana "Boss", Lee', tags: ['vip', 'buyer'], metadata: {} }]);
    });

    it('merges a known number, and counts a row whose number has no digits as failed', async () => {
      vi.mocked(prisma.contact.findFirst).mockResolvedValueOnce({ id: 'c1', name: 'Ana', tags: ['vip'] } as any);

      expect(await csv('phone,name,tags', '628111,,buyer', 'n/a,Nobody,')).toEqual({
        created: 0, updated: 1, failed: 1, errors: ['Row 3: The phone number has no digits'],
      });
      expect(prisma.contact.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { name: 'Ana', tags: ['vip', 'buyer'] } });
    });

    it('a CSV with no phone column: 400, and nothing stored', async () => {
      expect(await failure(csv('name,tags', 'Ana,vip'))).toEqual([400, 'The CSV needs a "phone" column (or "nomor", "number", "whatsapp", "hp")']);
      expect(prisma.contact.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('syncFromWhatsApp', () => {
    const engine = { getContacts: vi.fn() };
    const engineCommands = { contactsSync: vi.fn() };
    const syncing = (connected = true) =>
      new ContactsService({ getEngine: vi.fn(() => (connected ? engine : undefined)) } as any, engineCommands as any);
    const WA = [
      { phone: '628111', name: 'Ana WA', pushName: 'Ana' },
      { phone: '628122', name: 'Budi WA' },
      { phone: '628133', name: 'Same' },
      { phone: '628144', name: 'Broken' },
    ];

    beforeEach(() => {
      engine.getContacts.mockReset().mockResolvedValue(WA);
      engineCommands.contactsSync.mockReset().mockResolvedValue(WA);
      vi.useFakeTimers({ now: new Date('2026-12-13T03:00:00Z'), toFake: ['Date'] });
      vi.mocked(prisma.contact.findFirst).mockImplementation((async ({ where }: any) =>
        ({
          '628122': { id: 'c2', name: 'Budi', whatsappName: 'Old', metadata: { source: 'csv' } },
          '628133': { id: 'c3', name: null, whatsappName: 'Same', metadata: {} },
          '628144': { id: 'c4', name: null, whatsappName: null, metadata: {} },
        })[where.phone as string] ?? null) as any);
      vi.mocked(prisma.contact.update).mockImplementation((async (args: any) => {
        if (args.where.id === 'c4') throw new Error('deadlock');
        return args.data;
      }) as any);
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("creates the numbers it does not know, gives the known ones their WhatsApp name, and goes on past a failure", async () => {
      expect(await syncing().syncFromWhatsApp('p1')).toEqual({
        success: true,
        message: 'Synced 3 contacts from WhatsApp',
        synced: 3,
        created: 1,
        updated: 1,
        errors: ['628144: deadlock'],
      });
      expect(prisma.contact.create).toHaveBeenCalledWith({
        data: {
          profileId: 'p1',
          phone: '628111',
          name: 'Ana WA',
          whatsappName: 'Ana WA',
          tags: ['whatsapp-sync'],
          metadata: { source: 'whatsapp-sync', syncedAt: '2026-12-13T03:00:00.000Z', pushName: 'Ana' },
        },
      });
      expect(prisma.contact.update).toHaveBeenCalledWith({
        where: { id: 'c2' },
        data: { whatsappName: 'Budi WA', name: 'Budi', metadata: { source: 'csv', lastSyncedAt: '2026-12-13T03:00:00.000Z' } },
      });
      expect(prisma.contact.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c3' } }));
    });

    it("asks the worker for the contacts when the engine runs there", async () => {
      vi.stubEnv('ENGINE_HOST', 'worker');

      expect(await syncing(false).syncFromWhatsApp('p1')).toMatchObject({ synced: 3, created: 1 });
      expect(engineCommands.contactsSync).toHaveBeenCalledWith('p1');
      expect(engine.getContacts).not.toHaveBeenCalled();

      // A worker that does not answer in time stays a 504; it was a 400.
      engineCommands.contactsSync.mockRejectedValueOnce(new GatewayTimeoutException('WhatsApp did not answer in time'));
      expect(await failure(syncing(false).syncFromWhatsApp('p1'))).toEqual([504, 'WhatsApp did not answer in time']);
    });

    it('a profile that is not connected: 400; contacts WhatsApp would not give: 400 with the reason', async () => {
      expect(await failure(syncing(false).syncFromWhatsApp('p1'))).toEqual([400, 'Profile not connected. Please connect WhatsApp first.']);

      engine.getContacts.mockRejectedValueOnce(new Error('page closed'));
      expect(await failure(syncing().syncFromWhatsApp('p1'))).toEqual([400, 'Failed to sync contacts: page closed']);
    });
  });

  describe('the number checks', () => {
    beforeEach(() => vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue({ status: 'connected' } as any));

    it('check many numbers with one read of the profile, and never ask WhatsApp', async () => {
      const result = await service.validateBulk('p1', ['0812-3456-7890', '12', '+44 7911 123456']);

      expect(prisma.profile.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.profile.findUnique).toHaveBeenCalledWith({ where: { id: 'p1' }, select: { status: true } });
      expect(result.total).toBe(3);
      expect(result.valid).toBe(2);
      expect(result.results.map((r) => [r.phone, r.validFormat, r.onWhatsApp, r.profileStatus])).toEqual([
        ['6281234567890', true, null, 'connected'],
        ['12', false, null, 'connected'],
        ['447911123456', true, null, 'connected'],
      ]);
    });

    it('a profile that is not there: 404', async () => {
      vi.mocked(prisma.profile.findUnique).mockResolvedValue(null);

      expect(await failure(service.validatePhone('gone', '628111'))).toEqual([404, 'Profile not found']);
      expect(await failure(service.validateBulk('gone', ['628111']))).toEqual([404, 'Profile not found']);
    });
  });

  describe("the WhatsApp account's address book", () => {
    const book = { saveWhatsAppContact: vi.fn(), deleteWhatsAppContact: vi.fn() };
    const withEngine = (engine: object | undefined) => new ContactsService({ getEngine: vi.fn(() => engine) } as any, {} as any);

    beforeEach(() => {
      book.saveWhatsAppContact.mockReset();
      book.deleteWhatsAppContact.mockReset();
      vi.mocked(prisma.profile.findUnique).mockReset().mockResolvedValue({ status: 'connected' } as any);
    });

    it('saves a number, under the number when no name is given, and deletes one', async () => {
      expect(await withEngine(book).saveToWhatsApp('p1', '0811-1', undefined, undefined, true)).toEqual({
        success: true, phone: '628111', savedToWhatsAppAddressbook: true, syncedToPhone: true,
      });
      expect(book.saveWhatsAppContact).toHaveBeenCalledWith('628111', '628111', '', true);

      await withEngine(book).saveToWhatsApp('p1', '628111', 'Ana', 'Lee');
      expect(book.saveWhatsAppContact).toHaveBeenLastCalledWith('628111', 'Ana', 'Lee', false);

      expect(await withEngine(book).deleteFromWhatsApp('p1', '0811-1')).toEqual({ success: true, phone: '628111', deletedFromWhatsAppAddressbook: true });
      expect(book.deleteWhatsAppContact).toHaveBeenCalledWith('628111');
    });

    it('a profile that is not there: 404; not connected: 400; an engine with no address book: 400', async () => {
      vi.mocked(prisma.profile.findUnique).mockResolvedValueOnce(null);
      expect(await failure(withEngine(book).saveToWhatsApp('gone', '628111'))).toEqual([404, 'Profile not found']);

      vi.mocked(prisma.profile.findUnique).mockResolvedValueOnce({ status: 'disconnected' } as any);
      expect(await failure(withEngine(book).saveToWhatsApp('p1', '628111'))).toEqual([400, 'Profile must be connected to save a WhatsApp contact']);

      expect(await failure(withEngine({}).saveToWhatsApp('p1', '628111'))).toEqual([400, 'This engine does not support saving WhatsApp contacts (whatsapp-web-js only)']);
      expect(await failure(withEngine(undefined).deleteFromWhatsApp('p1', '628111'))).toEqual([
        400, 'This engine does not support WhatsApp addressbook deletion (whatsapp-web-js only)',
      ]);
      expect(book.saveWhatsAppContact).not.toHaveBeenCalled();
    });
  });
});
