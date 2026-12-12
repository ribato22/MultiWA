'use client';

// The team inbox in the chat page: the list's filters, and the open chat's assignee and status. A message from the
// customer opens a chat again on the server; these only show and change what an agent sets.
import { useState } from 'react';
import { Check, ChevronDown, RotateCcw } from 'lucide-react';
import { api, type Conversation, type ConversationStatus, type ConversationTriage as Triage } from '@/lib/api';
import { formatDateTime } from '@/lib/datetime';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export type InboxStatusFilter = ConversationStatus | 'all';
export type InboxAssigneeFilter = 'all' | 'mine' | 'unassigned';
export type InboxMember = { id: string; name: string };

const STATUSES: ConversationStatus[] = ['open', 'pending', 'snoozed', 'resolved'];
export const STATUS_LABEL: Record<ConversationStatus, string> = { open: 'Open', pending: 'Pending', snoozed: 'Snoozed', resolved: 'Resolved' };
const UNASSIGNED = '__unassigned__';

/** The chat's status in words when it is not open, for the line under its name: "Snoozed until …". */
export function statusNote(c: Conversation): string | null {
  const status = c.status ?? 'open';
  if (status === 'open') return null;
  return status === 'snoozed' && c.snoozedUntil ? `Snoozed until ${formatDateTime(c.snoozedUntil)}` : STATUS_LABEL[status];
}

/** The list's filters as the API takes them. */
export const inboxQuery = (status: InboxStatusFilter, assignee: InboxAssigneeFilter) => ({
  status: status === 'all' ? undefined : status,
  assignee: assignee === 'mine' ? 'me' : assignee === 'unassigned' ? 'unassigned' : undefined,
});

/** Whether a chat belongs in the filtered list: one that changed since the list loaded leaves it. */
export function inInbox(c: Conversation, status: InboxStatusFilter, assignee: InboxAssigneeFilter, meId?: string): boolean {
  if (status !== 'all' && (c.status ?? 'open') !== status) return false;
  if (assignee === 'mine') return !!meId && c.assignedUserId === meId;
  if (assignee === 'unassigned') return !c.assignedUserId;
  return true;
}

export function InboxFilters({ status, assignee, onStatus, onAssignee }: {
  status: InboxStatusFilter;
  assignee: InboxAssigneeFilter;
  onStatus: (s: InboxStatusFilter) => void;
  onAssignee: (a: InboxAssigneeFilter) => void;
}) {
  return (
    <div className="mt-3 flex items-center gap-2">
      <Select value={status} onValueChange={(v) => onStatus(v as InboxStatusFilter)}>
        <SelectTrigger className="h-9 w-[132px] shrink-0 text-sm" aria-label="Show chats with status">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {STATUSES.map((s) => (
            <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
          ))}
          <SelectItem value="all">All statuses</SelectItem>
        </SelectContent>
      </Select>
      <Tabs value={assignee} onValueChange={(v) => onAssignee(v as InboxAssigneeFilter)} className="min-w-0 flex-1">
        <TabsList className="grid h-9 w-full grid-cols-3" aria-label="Show chats assigned to">
          <TabsTrigger value="all" className="text-xs">All</TabsTrigger>
          <TabsTrigger value="mine" className="text-xs">Mine</TabsTrigger>
          <TabsTrigger value="unassigned" className="text-xs">Unassigned</TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  );
}

/** When a snooze ends, in the browser's time: in an hour, tomorrow at 08:00, next Monday at 08:00. */
function snoozeChoices(now: Date): { label: string; at: Date }[] {
  const at = (days: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(8, 0, 0, 0);
    return d;
  };
  return [
    { label: 'In 1 hour', at: new Date(now.getTime() + 60 * 60 * 1000) },
    { label: 'Tomorrow, 08:00', at: at(1) },
    { label: 'Next Monday, 08:00', at: at((8 - now.getDay()) % 7 || 7) },
  ];
}

/** The open chat's assignee and status. A viewer sees them; an agent changes them. */
export function ConversationTriage({ conversation, members, agent, onChange }: {
  conversation: Conversation;
  members: InboxMember[];
  agent: boolean;
  onChange: (t: Triage) => void;
}) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const status = conversation.status ?? 'open';
  const snoozedUntil = status === 'snoozed' && conversation.snoozedUntil ? formatDateTime(conversation.snoozedUntil) : null;

  const save = async (data: Parameters<typeof api.updateConversation>[1], done: string) => {
    setBusy(true);
    const res = await api.updateConversation(conversation.id, data);
    setBusy(false);
    if (res.error || !res.data) {
      toast({ title: 'The chat was not updated', description: res.error, variant: 'destructive' });
      return;
    }
    onChange(res.data);
    toast({ title: done });
  };

  if (!agent) {
    return (
      <p className="text-xs text-muted-foreground">
        {STATUS_LABEL[status]}
        {snoozedUntil && ` until ${snoozedUntil}`}
        {' · '}
        {conversation.assignedUser?.name ?? 'Unassigned'}
      </p>
    );
  }

  // The assignee may have left the team since: still shown, by the name the chat carries.
  const listed = members.some((m) => m.id === conversation.assignedUserId);
  return (
    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
      <Select
        value={conversation.assignedUserId ?? UNASSIGNED}
        disabled={busy}
        onValueChange={(v) => save({ assignedUserId: v === UNASSIGNED ? null : v }, v === UNASSIGNED ? 'Chat unassigned' : 'Chat assigned')}
      >
        <SelectTrigger className="h-8 w-[148px] text-xs" aria-label="Assignee">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
          {!listed && conversation.assignedUserId && (
            <SelectItem value={conversation.assignedUserId}>{conversation.assignedUser?.name ?? 'Someone else'}</SelectItem>
          )}
          {members.map((m) => (
            <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>

      <div className="flex">
        {status === 'resolved' ? (
          <Button size="sm" variant="outline" className="h-8 rounded-r-none" disabled={busy} onClick={() => save({ status: 'open' }, 'Chat reopened')}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Reopen
          </Button>
        ) : (
          <Button size="sm" className="h-8 rounded-r-none" disabled={busy} onClick={() => save({ status: 'resolved' }, 'Chat resolved')}>
            <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Resolve
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant={status === 'resolved' ? 'outline' : 'default'}
              className="h-8 rounded-l-none border-l border-l-background/30 px-2"
              disabled={busy}
              aria-label="Other statuses"
            >
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {status !== 'open' && <DropdownMenuItem onSelect={() => save({ status: 'open' }, 'Chat reopened')}>Mark as open</DropdownMenuItem>}
            {status !== 'pending' && (
              <DropdownMenuItem onSelect={() => save({ status: 'pending' }, 'Waiting for the customer')}>Pending: waiting for the customer</DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Snooze until</DropdownMenuLabel>
            {snoozeChoices(new Date()).map((c) => (
              <DropdownMenuItem key={c.label} onSelect={() => save({ status: 'snoozed', snoozedUntil: c.at.toISOString() }, `Snoozed until ${formatDateTime(c.at)}`)}>
                {c.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
