// GroupsService: each group operation runs on the profile's engine, the API's own (ENGINE_HOST=api) or the worker's
// through the 'group-op' engine command (ENGINE_HOST=worker), and its failures get the same answers either way: no
// engine 404, no answer in time 504, any other failure 400 with its reason. The list's fallback to stored groups is in
// groups-getall.spec.ts; the operations themselves in group-ops.spec.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ServiceUnavailableException, type HttpException } from '@nestjs/common';

vi.mock('@multiwa/database', () => ({ prisma: {} }));
// Keep the heavy engine adapters (puppeteer/whatsapp-web.js) out of this unit test.
vi.mock('../profiles/engine-manager.service', () => ({ EngineManagerService: class {} }));
vi.mock('../engine-commands/engine-commands.service', () => ({ EngineCommandsService: class {} }));
vi.mock('../../common/engine-host', () => ({ isWorkerEngine: vi.fn(() => false) }));

import { isWorkerEngine } from '../../common/engine-host';
import { GroupsService } from './groups.service';

const engine = {
  getGroupInfo: vi.fn(),
  addGroupParticipants: vi.fn(),
  leaveGroup: vi.fn(),
};
const engineManager = { getEngine: vi.fn() };
const engineCommands = { groupOp: vi.fn() };
const service = new GroupsService(engineManager as any, engineCommands as any, { emit: vi.fn() } as any);
const ADD = { profileId: 'p1', participants: ['628111'] };
/** The status and the message of the answer a call fails with. */
const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);

beforeEach(() => {
  vi.mocked(isWorkerEngine).mockReturnValue(false);
  for (const fn of [...Object.values(engine), engineManager.getEngine, engineCommands.groupOp]) fn.mockReset();
  engineManager.getEngine.mockReturnValue(engine);
});

describe('on the API engine', () => {
  it("runs the operation on the profile's engine", async () => {
    expect(await service.addParticipants('1@g.us', ADD)).toEqual({ success: true, added: ['628111'] });

    expect(engineManager.getEngine).toHaveBeenCalledWith('p1');
    expect(engine.addGroupParticipants).toHaveBeenCalledWith('1@g.us', ['628111@c.us']);
    expect(engineCommands.groupOp).not.toHaveBeenCalled();
  });

  it('a profile with no engine: 404, and nothing runs', async () => {
    engineManager.getEngine.mockReturnValue(undefined);

    expect(await failure(service.leave('p1', '1@g.us'))).toEqual([404, 'Profile p1 not found or not connected']);
    expect(engine.leaveGroup).not.toHaveBeenCalled();
  });

  it('a group the engine does not know: 404', async () => {
    engine.getGroupInfo.mockResolvedValue(null);

    expect(await failure(service.getById('p1', 'gone@g.us'))).toEqual([404, 'Group gone@g.us not found']);
  });

  it('a failure: 400 with its reason; one that took too long: 504', async () => {
    engine.addGroupParticipants.mockRejectedValueOnce(new Error('not an admin'));
    expect(await failure(service.addParticipants('1@g.us', ADD))).toEqual([400, 'Failed to add participants: not an admin']);

    engine.leaveGroup.mockRejectedValueOnce(new Error('Runtime.callFunctionOn timed out'));
    expect(await failure(service.leave('p1', '1@g.us'))).toEqual([504, 'Failed to leave group: WhatsApp did not answer in time']);
  });
});

describe('on the worker engine', () => {
  beforeEach(() => vi.mocked(isWorkerEngine).mockReturnValue(true));

  it.each([
    ['getById', () => service.getById('p1', '1@g.us'), 'getById', { groupId: '1@g.us' }],
    ['create', () => service.create({ profileId: 'p1', name: 'New', description: 'Hi', participants: ['628111'] }), 'create', { name: 'New', description: 'Hi', participants: ['628111'] }],
    ['update', () => service.update('1@g.us', { profileId: 'p1', name: 'Team 2' }), 'update', { groupId: '1@g.us', name: 'Team 2', description: undefined }],
    ['addParticipants', () => service.addParticipants('1@g.us', ADD), 'addParticipants', { groupId: '1@g.us', participants: ['628111'] }],
    ['removeParticipants', () => service.removeParticipants('1@g.us', ADD), 'removeParticipants', { groupId: '1@g.us', participants: ['628111'] }],
    ['promoteParticipants', () => service.promoteParticipants('1@g.us', ADD), 'promoteParticipants', { groupId: '1@g.us', participants: ['628111'] }],
    ['demoteParticipants', () => service.demoteParticipants('1@g.us', ADD), 'demoteParticipants', { groupId: '1@g.us', participants: ['628111'] }],
    ['leave', () => service.leave('p1', '1@g.us'), 'leave', { groupId: '1@g.us' }],
    ['getInviteLink', () => service.getInviteLink('p1', '1@g.us'), 'getInviteLink', { groupId: '1@g.us' }],
    ['revokeInviteLink', () => service.revokeInviteLink('p1', '1@g.us'), 'revokeInviteLink', { groupId: '1@g.us' }],
  ] as const)('%s goes to the worker with its parameters, and its answer comes back', async (_label, call, op, params) => {
    engineCommands.groupOp.mockResolvedValue({ answer: op });

    expect(await call()).toEqual({ answer: op });
    expect(engineCommands.groupOp).toHaveBeenCalledWith('p1', op, params);
    expect(engineManager.getEngine).not.toHaveBeenCalled();
  });

  it('gets the same answers to the same failures, read from their message; an answer the API already gave stays', async () => {
    engineCommands.groupOp.mockRejectedValueOnce(new Error('Profile p1 not connected'));
    expect(await failure(service.leave('p1', '1@g.us'))).toEqual([404, 'Profile p1 not found or not connected']);

    engineCommands.groupOp.mockRejectedValueOnce(new Error('Job wait group-op-p1-1 timed out before finishing, no finish notification arrived after 45000ms'));
    expect(await failure(service.leave('p1', '1@g.us'))).toEqual([504, 'Failed to leave group: WhatsApp did not answer in time']);

    engineCommands.groupOp.mockRejectedValueOnce(new Error('not an admin'));
    expect(await failure(service.leave('p1', '1@g.us'))).toEqual([400, 'Failed to leave group: not an admin']);

    engineCommands.groupOp.mockRejectedValueOnce(new ServiceUnavailableException('Engine command client not ready'));
    expect(await failure(service.leave('p1', '1@g.us'))).toEqual([503, 'Engine command client not ready']);

    engineCommands.groupOp.mockResolvedValueOnce(null);
    expect(await failure(service.getById('p1', 'gone@g.us'))).toEqual([404, 'Group gone@g.us not found']);
  });
});
