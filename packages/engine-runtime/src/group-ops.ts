// MultiWA Gateway - Group operations (shared engine runtime)
// packages/engine-runtime/src/group-ops.ts
//
// The group operations on a connected engine, in one place: the API runs them on its own engine (ENGINE_HOST=api), the
// worker for the API's 'group-op' engine command (ENGINE_HOST=worker). The API turns their failures into answers.

import type { GroupInfo, IWhatsAppEngine } from '@multiwa/engines';
import { withTimeout } from './with-timeout';

/** A group as the API shows it. */
export interface GroupView {
  id: string;
  name: string;
  description: string;
  owner: string;
  createdAt: Date;
  participantsCount: number;
  participants?: { id: string; phone: string; isAdmin: boolean; isSuperAdmin: boolean }[];
}

export type GroupOp =
  | 'getAll' | 'getById' | 'create' | 'update' | 'addParticipants' | 'removeParticipants' | 'promoteParticipants'
  | 'demoteParticipants' | 'leave' | 'getInviteLink' | 'revokeInviteLink';

/** A WhatsApp Web build whose group Store is broken never answers the group list. */
export const GET_GROUPS_TIMEOUT_MS = 30_000;

/** A number becomes a user JID; a JID stays as it is. */
const toJids = (participants: string[] = []) => participants.map((p) => (p.includes('@c.us') ? p : `${p.replace(/\D/g, '')}@c.us`));

const view = (group: GroupInfo): GroupView => ({
  id: group.id,
  name: group.name,
  description: group.description || '',
  owner: group.owner || '',
  createdAt: group.createdAt || new Date(),
  participantsCount: group.participants?.length || 0,
  participants: group.participants?.map((p) => ({
    id: p.id,
    phone: p.id.replace('@c.us', '').replace('@s.whatsapp.net', ''),
    isAdmin: p.isAdmin || false,
    isSuperAdmin: p.isSuperAdmin || false,
  })),
});

/**
 * Runs a group operation on the engine. getById answers null for a group the engine does not know. `params` comes from
 * the API's request, or from the job of the engine command that carries it.
 */
export async function runGroupOp(engine: IWhatsAppEngine, op: string, params: any): Promise<unknown> {
  switch (op) {
    case 'getAll': {
      const groups = await withTimeout(engine.getGroups(), GET_GROUPS_TIMEOUT_MS, `getGroups timed out after ${GET_GROUPS_TIMEOUT_MS}ms`);
      return groups.map((g): GroupView => ({
        id: g.id,
        name: g.name,
        description: g.description || '',
        owner: '',
        createdAt: new Date(),
        participantsCount: g.participantCount || g.participants?.length || 0,
      }));
    }
    case 'getById': {
      const group = await engine.getGroupInfo(params.groupId);
      return group ? view(group) : null;
    }
    case 'create': {
      const participants = toJids(params.participants);
      const group = await engine.createGroup(params.name, participants);
      if (params.description && group.id) await engine.setGroupDescription(group.id, params.description);
      return {
        id: group.id,
        name: params.name,
        description: params.description || '',
        owner: group.owner || '',
        createdAt: new Date(),
        participantsCount: participants.length,
      } satisfies GroupView;
    }
    case 'update':
      if (params.name) await engine.setGroupName(params.groupId, params.name);
      if (params.description !== undefined) await engine.setGroupDescription(params.groupId, params.description);
      return { success: true };
    case 'addParticipants':
      await engine.addGroupParticipants(params.groupId, toJids(params.participants));
      return { success: true, added: params.participants };
    case 'removeParticipants':
      await engine.removeGroupParticipants(params.groupId, toJids(params.participants));
      return { success: true, removed: params.participants };
    case 'promoteParticipants':
      await engine.promoteGroupParticipants(params.groupId, toJids(params.participants));
      return { success: true };
    case 'demoteParticipants':
      await engine.demoteGroupParticipants(params.groupId, toJids(params.participants));
      return { success: true };
    case 'leave':
      await engine.leaveGroup(params.groupId);
      return { success: true };
    case 'getInviteLink':
      return { link: await engine.getGroupInviteLink(params.groupId) };
    case 'revokeInviteLink':
      return { link: await engine.revokeGroupInviteLink(params.groupId) };
    default:
      throw new Error(`Unknown group op: ${op}`);
  }
}
