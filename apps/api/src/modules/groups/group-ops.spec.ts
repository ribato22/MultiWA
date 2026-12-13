// engine-runtime's runGroupOp: the group operations the API runs on its own engine and the worker runs for the
// 'group-op' engine command. A number becomes a user JID; the answers have the shape the API shows.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { GET_GROUPS_TIMEOUT_MS, runGroupOp } from '@multiwa/engine-runtime';

const engine = () => ({
  getGroups: vi.fn(),
  getGroupInfo: vi.fn(),
  createGroup: vi.fn(),
  setGroupName: vi.fn(),
  setGroupDescription: vi.fn(),
  addGroupParticipants: vi.fn(),
  removeGroupParticipants: vi.fn(),
  promoteGroupParticipants: vi.fn(),
  demoteGroupParticipants: vi.fn(),
  leaveGroup: vi.fn(),
  getGroupInviteLink: vi.fn(),
  revokeGroupInviteLink: vi.fn(),
});
const run = (e: ReturnType<typeof engine>, op: string, params: object = {}) => runGroupOp(e as any, op, params);
const NOW = new Date('2026-12-13T03:00:00Z');

afterEach(() => vi.useRealTimers());

describe('runGroupOp', () => {
  it("lists the engine's groups with their member counts", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const e = engine();
    e.getGroups.mockResolvedValue([
      { id: '1@g.us', name: 'Team', participantCount: 3, participants: [] },
      { id: '2@g.us', name: 'Shop', description: 'Orders', participants: [{ id: 'a' }, { id: 'b' }] },
    ]);

    expect(await run(e, 'getAll')).toEqual([
      { id: '1@g.us', name: 'Team', description: '', owner: '', createdAt: NOW, participantsCount: 3 },
      { id: '2@g.us', name: 'Shop', description: 'Orders', owner: '', createdAt: NOW, participantsCount: 2 },
    ]);
  });

  it('gives up on a group list that never comes', async () => {
    vi.useFakeTimers();
    const e = engine();
    e.getGroups.mockReturnValue(new Promise(() => {}));

    const listed = run(e, 'getAll').catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(GET_GROUPS_TIMEOUT_MS);

    expect(await listed).toBe(`getGroups timed out after ${GET_GROUPS_TIMEOUT_MS}ms`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows a group with its members, their numbers and their roles; a group it does not know is null', async () => {
    const e = engine();
    const created = new Date('2026-01-02T00:00:00Z');
    e.getGroupInfo.mockResolvedValueOnce({
      id: '1@g.us',
      name: 'Team',
      owner: '628111@c.us',
      createdAt: created,
      participants: [{ id: '628111@c.us', isAdmin: true, isSuperAdmin: true }, { id: '628222@s.whatsapp.net' }],
    });

    expect(await run(e, 'getById', { groupId: '1@g.us' })).toEqual({
      id: '1@g.us',
      name: 'Team',
      description: '',
      owner: '628111@c.us',
      createdAt: created,
      participantsCount: 2,
      participants: [
        { id: '628111@c.us', phone: '628111', isAdmin: true, isSuperAdmin: true },
        { id: '628222@s.whatsapp.net', phone: '628222', isAdmin: false, isSuperAdmin: false },
      ],
    });
    expect(e.getGroupInfo).toHaveBeenCalledWith('1@g.us');

    e.getGroupInfo.mockResolvedValueOnce(null);
    expect(await run(e, 'getById', { groupId: 'gone@g.us' })).toBeNull();
  });

  it('gives a group with no owner or date an empty owner and the time now', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const e = engine();
    e.getGroupInfo.mockResolvedValue({ id: '1@g.us', name: 'Team', participants: [] });

    expect(await run(e, 'getById', { groupId: '1@g.us' })).toMatchObject({ owner: '', createdAt: NOW, participantsCount: 0 });
  });

  it('creates a group of numbers or JIDs, then sets its description', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const e = engine();
    e.createGroup.mockResolvedValue({ id: '9@g.us', owner: '628000@c.us' });

    expect(await run(e, 'create', { name: 'New', description: 'Hello', participants: ['+62 811-1', '628222@c.us'] })).toEqual({
      id: '9@g.us', name: 'New', description: 'Hello', owner: '628000@c.us', createdAt: NOW, participantsCount: 2,
    });
    expect(e.createGroup).toHaveBeenCalledWith('New', ['628111@c.us', '628222@c.us']);
    expect(e.setGroupDescription).toHaveBeenCalledWith('9@g.us', 'Hello');
  });

  it('creates a group without a description, and sets none', async () => {
    const e = engine();
    e.createGroup.mockResolvedValue({ id: '9@g.us' });

    expect(await run(e, 'create', { name: 'New', participants: ['628111'] })).toMatchObject({ description: '', owner: '', participantsCount: 1 });
    expect(e.setGroupDescription).not.toHaveBeenCalled();
  });

  it('renames a group, sets or clears its description, and leaves alone what was not given', async () => {
    const e = engine();

    expect(await run(e, 'update', { groupId: '1@g.us', name: 'Team 2', description: '' })).toEqual({ success: true });
    expect(e.setGroupName).toHaveBeenCalledWith('1@g.us', 'Team 2');
    expect(e.setGroupDescription).toHaveBeenCalledWith('1@g.us', '');

    await run(e, 'update', { groupId: '1@g.us' });
    expect(e.setGroupName).toHaveBeenCalledTimes(1);
    expect(e.setGroupDescription).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['addParticipants', 'addGroupParticipants', { success: true, added: ['628111', '628222@c.us'] }],
    ['removeParticipants', 'removeGroupParticipants', { success: true, removed: ['628111', '628222@c.us'] }],
    ['promoteParticipants', 'promoteGroupParticipants', { success: true }],
    ['demoteParticipants', 'demoteGroupParticipants', { success: true }],
  ] as const)('%s hands the engine JIDs', async (op, method, answer) => {
    const e = engine();

    expect(await run(e, op, { groupId: '1@g.us', participants: ['628111', '628222@c.us'] })).toEqual(answer);
    expect(e[method]).toHaveBeenCalledWith('1@g.us', ['628111@c.us', '628222@c.us']);
  });

  it('leaves a group, and reads or revokes its invite link', async () => {
    const e = engine();
    e.getGroupInviteLink.mockResolvedValue('https://chat.whatsapp.com/old');
    e.revokeGroupInviteLink.mockResolvedValue('https://chat.whatsapp.com/new');

    expect(await run(e, 'leave', { groupId: '1@g.us' })).toEqual({ success: true });
    expect(e.leaveGroup).toHaveBeenCalledWith('1@g.us');
    expect(await run(e, 'getInviteLink', { groupId: '1@g.us' })).toEqual({ link: 'https://chat.whatsapp.com/old' });
    expect(await run(e, 'revokeInviteLink', { groupId: '1@g.us' })).toEqual({ link: 'https://chat.whatsapp.com/new' });
  });

  it('refuses an operation it does not know', async () => {
    await expect(run(engine(), 'deleteGroup')).rejects.toThrow('Unknown group op: deleteGroup');
  });
});
