// Templates. The list searches the names of the profile's templates for the text typed, in any case; a %, an _ or a \ in
// it is that character, no wildcard. A name the profile already uses answers 409, whether a template is created, renamed
// or duplicated: before, a duplicate under a used name answered 500. A preview fills in the variables it is given.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({
  prisma: { template: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() } },
}));

import { prisma } from '@multiwa/database';
import { TemplatesService } from './templates.service';

const db = prisma as any;
const svc = new TemplatesService();

const TEMPLATE = {
  id: 't1', profileId: 'p1', name: 'Welcome', category: 'greeting', messageType: 'text',
  content: { text: 'Hi {{name}}, your code is {{code}}' }, variables: ['name', 'code'],
};
// What Prisma throws for a write that breaks @@unique([profileId, name]).
const nameInUse = () => Object.assign(new Error('Unique constraint failed on the fields: (`profileId`,`name`)'), { code: 'P2002' });

beforeEach(() => {
  for (const fn of Object.values(db.template)) (fn as ReturnType<typeof vi.fn>).mockReset();
  db.template.findMany.mockResolvedValue([]);
  db.template.findUnique.mockImplementation(({ where }: any) => Promise.resolve(where.id === 't1' ? TEMPLATE : null));
  db.template.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 't2', ...data }));
  db.template.update.mockImplementation(({ where, data }: any) => Promise.resolve({ ...TEMPLATE, id: where.id, ...data }));
  db.template.delete.mockResolvedValue(TEMPLATE);
});

describe('TemplatesService.findAll', () => {
  it('searches the names of the profile for the text typed', async () => {
    await svc.findAll('p1', { search: 'welcome' });
    expect(db.template.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { profileId: 'p1', OR: [{ name: { contains: 'welcome', mode: 'insensitive' } }] } }),
    );
  });

  it("searches for the text typed: a search's %, _ and \\ are no wildcards", async () => {
    await svc.findAll('p1', { search: '50%_off\\' });
    expect(db.template.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { profileId: 'p1', OR: [{ name: { contains: '50\\%\\_off\\\\', mode: 'insensitive' } }] } }),
    );
  });

  it('lists every template of the profile without a search, or those of a category', async () => {
    await svc.findAll('p1', {});
    expect(db.template.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { profileId: 'p1' } }));
    await svc.findAll('p1', { category: 'greeting' });
    expect(db.template.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { profileId: 'p1', category: 'greeting' } }));
  });
});

describe('TemplatesService writes', () => {
  it('creates a template with the variables its content names, each once', async () => {
    await svc.create({ profileId: 'p1', name: 'Code', messageType: 'text', content: { text: '{{code}} for {{name}}: {{code}}' } } as any);
    expect(db.template.create).toHaveBeenCalledWith({ data: expect.objectContaining({ profileId: 'p1', name: 'Code', variables: ['code', 'name'] }) });
  });

  it('answers 409 for a name the profile uses, whether a template is created, renamed or duplicated', async () => {
    db.template.create.mockRejectedValue(nameInUse());
    db.template.update.mockRejectedValue(nameInUse());
    await expect(svc.create({ profileId: 'p1', name: 'Welcome', messageType: 'text', content: 'Hi' } as any)).rejects.toThrow(ConflictException);
    await expect(svc.update('t1', { name: 'Promo' } as any)).rejects.toThrow(ConflictException);
    await expect(svc.duplicate('t1', 'Welcome (Copy)')).rejects.toThrow(ConflictException);
  });

  it('passes on an error that is not a name in use', async () => {
    db.template.create.mockRejectedValue(new Error('connection lost'));
    await expect(svc.duplicate('t1', 'Welcome (Copy)')).rejects.toThrow('connection lost');
  });

  it('reads the variables again when the content changes, and keeps them when it does not', async () => {
    await svc.update('t1', { content: { text: 'Bye {{first}}' } } as any);
    expect(db.template.update).toHaveBeenLastCalledWith({ where: { id: 't1' }, data: { content: { text: 'Bye {{first}}' }, variables: ['first'] } });
    await svc.update('t1', { name: 'Hello' } as any);
    expect(db.template.update).toHaveBeenLastCalledWith({ where: { id: 't1' }, data: { name: 'Hello', variables: ['name', 'code'] } });
  });

  it('duplicates a template into its profile under the new name', async () => {
    await svc.duplicate('t1', 'Welcome (Copy)');
    expect(db.template.create).toHaveBeenCalledWith({
      data: { profileId: 'p1', name: 'Welcome (Copy)', category: 'greeting', messageType: 'text', content: TEMPLATE.content, variables: ['name', 'code'] },
    });
  });

  it('deletes a template, and counts its uses', async () => {
    expect(await svc.delete('t1')).toEqual({ success: true });
    expect(db.template.delete).toHaveBeenCalledWith({ where: { id: 't1' } });
    await svc.incrementUsage('t1');
    expect(db.template.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: { usageCount: { increment: 1 } } });
  });

  it('answers 404 for a template that does not exist, and changes nothing', async () => {
    await expect(svc.update('t9', { name: 'X' } as any)).rejects.toThrow(NotFoundException);
    await expect(svc.duplicate('t9', 'X')).rejects.toThrow(NotFoundException);
    await expect(svc.delete('t9')).rejects.toThrow(NotFoundException);
    expect(db.template.update).not.toHaveBeenCalled();
    expect(db.template.create).not.toHaveBeenCalled();
    expect(db.template.delete).not.toHaveBeenCalled();
  });
});

describe('TemplatesService.preview', () => {
  it('fills in the variables given, and leaves the others as they are', async () => {
    expect(await svc.preview('t1', { name: 'Ada' })).toEqual({
      template: 'Welcome',
      original: TEMPLATE.content,
      rendered: { text: 'Hi Ada, your code is {{code}}' },
      variables: ['name', 'code'],
    });
  });

  it('fills in a text template, and passes on content that is not text', () => {
    expect(svc.renderTemplate('Hi {{name}}', { name: 'Ada' })).toBe('Hi Ada');
    expect(svc.renderTemplate({ caption: '{{name}}', width: 640, url: null }, { name: 'Ada' })).toEqual({ caption: 'Ada', width: 640, url: null });
  });
});
