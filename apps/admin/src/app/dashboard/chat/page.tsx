// MultiWA Admin - WhatsApp-style Chat Interface
// apps/admin/src/app/dashboard/chat/page.tsx

'use client';

import { useState, useEffect, useRef, useCallback, useMemo, Fragment, type ReactNode } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { io, Socket } from 'socket.io-client';
import { getSocketUrl } from '@/lib/socket';
import { api, Profile, Conversation, type CallRecord, type ConversationTriage as Triage } from '@/lib/api';
import { fromPayload, isCallEntry, mergeTimeline, type CallUpdatePayload } from '@/lib/calls';
import { canAct, canConfigure, currentUser } from '@/lib/current-user';
import { CallTimelineRow } from '@/components/calls/call-timeline-row';
import { ConversationTriage, InboxFilters, STATUS_LABEL, inInbox, inboxQuery, statusNote, type InboxAssigneeFilter, type InboxMember, type InboxStatusFilter } from '@/components/chat/inbox-triage';
import { CustomerPanel, phoneOfJid } from '@/components/customers/customer-panel';
import { formatRelative, formatFull, formatTime, formatDate, formatDateTime, formatDaySeparator, dayBucket } from '@/lib/datetime';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { QuickReplyList, useQuickReplies } from '@/components/quick-replies';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useToast, toast } from '@/hooks/use-toast';
import { fixMediaUrl, storedMediaPath } from '@/lib/media-url';
import { saveStoredMedia, useStoredMedia } from '@/lib/stored-media';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import {
  Check,
  CheckCheck,
  AlertCircle,
  ArrowLeft,
  Clock,
  MessageCircle,
  User,
  Users,
  Smartphone,
  Link as LinkIcon,
  Search,
  MoreVertical,
  Bell,
  BellOff,
  Trash2,
  Paperclip,
  Loader2,
  Send,
  X,
  Download,
  UserRound,
  SquareSlash,
} from 'lucide-react';

// Message interface
interface Message {
  id: string;
  messageId?: string; // WhatsApp serialized message ID
  conversationId: string;
  content: any;
  type: string;
  direction: 'incoming' | 'outgoing';
  status: 'pending' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'received';
  timestamp: string;
  senderName?: string;
  /** Why a failed message was not sent (metadata.failure on the API's message). */
  metadata?: { failure?: { code?: string; reason?: string } } | null;
}

// Format phone number for display
const formatPhone = (phone: string) => {
  if (!phone) return '';
  const cleaned = phone.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@c.us', '');
  if (cleaned.startsWith('62')) {
    return `+${cleaned.slice(0, 2)} ${cleaned.slice(2, 5)}-${cleaned.slice(5, 9)}-${cleaned.slice(9)}`;
  }
  return cleaned;
};

// Inbound media from before the media storage, or kept without one, is inline as a base64 data URL
// (engine-runtime applyInboundMedia), which fixMediaUrl rejects; a stored one loads with the login
// (MediaOf below). A media element may show a data URL of its own kind, never SVG (it can carry
// script); links and new tabs only ever get http(s), or a blob made from the data URL.
const DATA_URL = /^data:([a-z]+)\/([a-z0-9.+_-]+)[^,]*;base64,/i;

const mediaSrc = (url: string | undefined, kind: 'image' | 'audio' | 'video'): string => {
  const m = url?.match(DATA_URL);
  if (!m) return fixMediaUrl(url);
  return m[1].toLowerCase() === kind && m[2].toLowerCase() !== 'svg+xml' ? (url as string) : '';
};

/** A blob: URL for the bytes of a data URL (`m` is its DATA_URL match). The caller revokes it. */
const blobUrl = (url: string, m: RegExpMatchArray): string => {
  const bytes = Uint8Array.from(atob(url.slice(m[0].length)), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: `${m[1]}/${m[2]}`.toLowerCase() }));
};

// Saves a media a customer sent, fetched with the login first, and says so when it could not be.
const saveStored = (path: string, filename: string) =>
  void saveStoredMedia(path, filename).then((saved) => {
    if (!saved) toast({ title: 'Could not download the file', variant: 'destructive' });
  });

// Open an image in a new tab, or download a file. Browsers block navigating to a data: URL, so
// one goes through a blob: only a non-SVG image is opened, anything else is downloaded.
const openMedia = (url?: string, filename?: string) => {
  const stored = storedMediaPath(url);
  if (stored) return saveStored(stored, filename || stored.slice(stored.lastIndexOf('/') + 1));
  const m = url?.match(DATA_URL);
  if (!m) {
    const href = fixMediaUrl(url);
    if (href) window.open(href, '_blank', 'noopener,noreferrer');
    return;
  }
  const type = `${m[1]}/${m[2]}`.toLowerCase();
  const a = document.createElement('a');
  a.href = blobUrl(url as string, m);
  if (type.startsWith('image/') && type !== 'image/svg+xml') {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  } else {
    a.download = filename || 'download';
  }
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
};

// Save the photo open in the viewer: a data URL as a blob named by its type, a link under the server's own file name.
// A link to another site cannot be downloaded from here, so it opens in a new tab rather than leaving the dashboard.
const downloadMedia = (url?: string) => {
  const stored = storedMediaPath(url);
  if (stored) return saveStored(stored, `photo${stored.slice(stored.lastIndexOf('.'))}`);
  const m = url?.match(DATA_URL);
  const a = document.createElement('a');
  if (m) {
    const sub = m[2].toLowerCase();
    a.href = blobUrl(url as string, m);
    a.download = `photo.${sub === 'jpeg' ? 'jpg' : sub}`;
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  } else {
    const href = fixMediaUrl(url);
    if (!href) return;
    a.href = href;
    a.download = '';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  a.click();
};

// Why a media message has nothing to show (engine-runtime sets mediaOmitted above the size cap).
const missingMedia = (content: any): string =>
  content?.mediaOmitted
    ? `Too large to store${content.mediaBytes ? ` (${(content.mediaBytes / 1048576).toFixed(1)} MB)` : ''}`
    : 'Not available';

const MediaUnavailable = ({ icon, label, content, note }: { icon: string; label: string; content: any; note?: string }) => (
  <div className="bg-secondary/30 rounded-lg p-4 flex items-center gap-3 min-w-[200px]">
    <span className="text-3xl">{icon}</span>
    <div>
      <p className="text-sm font-medium">{label}</p>
      <p className="text-xs text-muted-foreground">{note ?? missingMedia(content)}</p>
    </div>
  </div>
);

// The picture, video or sound of a media message, or why there is none. One a customer sent is fetched with the login
// first (stored-media.ts); `fallback` stands in while it loads, and when there is nothing to show.
const MediaOf = ({ url, kind, icon, label, content, fallback, children }: {
  url?: string;
  kind: 'image' | 'audio' | 'video';
  icon: string;
  label: string;
  content: any;
  fallback?: ReactNode;
  children: (src: string) => ReactNode;
}) => {
  const stored = useStoredMedia(url);
  const isStored = !!storedMediaPath(url);
  const src = isStored ? stored : mediaSrc(url, kind);
  if (src) return <>{children(src)}</>;
  return fallback ?? <MediaUnavailable icon={icon} label={label} content={content} note={isStored && src === '' ? 'Loading…' : undefined} />;
};

// Check if a name looks like a raw JID (e.g. "120363421805328930@g.us" or "628123456789@s.whatsapp.net" or all digits)
const isJidLikeName = (name: string) => {
  if (!name) return true;
  const trimmed = name.trim();
  // Check for full JID pattern
  if (trimmed.includes('@s.whatsapp.net') || trimmed.includes('@g.us') || trimmed.includes('@c.us')) return true;
  // Check for all-digit string
  return /^[0-9]+$/.test(trimmed);
};

// Get best display name for a conversation
const getDisplayName = (conv: any) => {
  // If contactName from backend is available, always prefer it
  if (conv.contactName) return conv.contactName;
  // If name exists and doesn't look like a raw JID, use it (e.g. actual group names synced from WA)
  if (conv.name && !isJidLikeName(conv.name)) return conv.name;
  // For groups, show "Group Chat" since we don't have the group name yet
  if (conv.type === 'group' || conv.jid?.includes('@g.us')) {
    return 'Group Chat';
  }
  // Fallback to formatted phone number for individual chats
  return formatPhone(conv.jid || conv.contactPhone || '') || conv.name || 'Unknown';
};

// Message status icon (Lucide-based; reads better at small sizes)
const MessageStatus = ({ status }: { status: string }) => {
  switch (status) {
    case 'pending':
      return <Clock className="w-3.5 h-3.5 text-muted-foreground" aria-label="Pending" />;
    case 'queued':
      return <Clock className="w-3.5 h-3.5 text-muted-foreground" aria-label="Queued" />;
    case 'sent':
      return <Check className="w-3.5 h-3.5 text-muted-foreground" aria-label="Sent" />;
    case 'delivered':
      return <CheckCheck className="w-3.5 h-3.5 text-muted-foreground" aria-label="Delivered" />;
    case 'read':
      return <CheckCheck className="w-3.5 h-3.5" style={{ color: 'rgb(56 189 248)' }} aria-label="Read" />;
    case 'failed':
      return <AlertCircle className="w-3.5 h-3.5 text-red-400" aria-label="Failed" />;
    default:
      return null;
  }
};

/**
 * A settled outgoing message (message:outgoing) into the open chat: it replaces its own row, or a row of the same
 * WhatsApp message (the phone's copy of a send, stored before the send settled), or else this tab's optimistic row of
 * the same send, whose answer it can beat, or else joins the end.
 */
const placeOutgoing = (prev: Message[], msg: Message): Message[] => {
  let i = prev.findIndex(m => m.id === msg.id || (!!msg.messageId && m.messageId === msg.messageId));
  if (i < 0) i = prev.findIndex(m => m.id.startsWith('temp-') && m.type === msg.type && (msg.type !== 'text' || m.content?.text === msg.content?.text));
  return i < 0 ? [...prev, msg] : prev.map((m, j) => (j === i ? msg : m));
};

/** This tab's optimistic row, settled by its send's answer; dropped when the send's own row came first (message:outgoing). */
const settleOwn = (prev: Message[], tempId: string, patch: Partial<Message>): Message[] =>
  patch.id && patch.id !== tempId && prev.some(m => m.id === patch.id)
    ? prev.filter(m => m.id !== tempId)
    : prev.map(m => (m.id === tempId ? { ...m, ...patch } : m));

/** A chat's number or group id: a number's chat was stored under @c.us before, and under @s.whatsapp.net since. */
const jidKey = (jid: string) => jid?.replace(/@(s\.whatsapp\.net|c\.us|g\.us)$/, '') || jid;

/** A row of the list: a customer's chat with one of our numbers. Another number's chat with them is a row of its own. */
const chatKey = (c: Conversation) => `${c.profileId}:${jidKey(c.jid)}`;

/** The number picker's choice for the chats of every number in one list. A profile's id is a UUID, never this. */
const ALL_NUMBERS = 'all';
/** The profile to ask the list for: none, for every number's chats. */
const listProfile = (picked: string) => (picked === ALL_NUMBERS ? undefined : picked);

/** A number's unread messages, in the number picker. */
const UnreadBadge = ({ count }: { count: number }) =>
  count > 0 ? (
    <Badge className="bg-primary text-primary-foreground text-xs tabular-nums">
      {count > 99 ? '99+' : count}
      <span className="sr-only"> unread</span>
    </Badge>
  ) : null;

/**
 * A page of the list as the chat shows it: without WhatsApp's status broadcasts, and one row per chat. Of a number's
 * two rows the latest is kept, with both rows' unread messages.
 */
function dedupeConversations(rows: Conversation[]): Conversation[] {
  const byJid = new Map<string, Conversation>();
  for (const conv of rows) {
    if (conv.jid?.includes('@broadcast')) continue;
    const key = chatKey(conv);
    const existing = byJid.get(key);
    if (!existing) {
      byJid.set(key, conv);
    } else if (new Date(conv.lastMessageAt || 0).getTime() > new Date(existing.lastMessageAt || 0).getTime()) {
      byJid.set(key, { ...conv, unreadCount: conv.unreadCount + existing.unreadCount });
    } else {
      byJid.set(key, { ...existing, unreadCount: existing.unreadCount + conv.unreadCount });
    }
  }
  return Array.from(byJid.values());
}

export default function ChatPage() {
  const { toast } = useToast();
  const searchParams = useSearchParams();
  const router = useRouter();
  // A viewer reads the chats: no composer, no chat actions, and opening one leaves it unread (the count is the team's).
  const [role] = useState(() => currentUser()?.role);
  const agent = canAct(role);
  // The team inbox: the list starts on everyone's open chats. inboxRef gives a load started by an older render (the
  // socket's) the filters of now.
  const [inboxStatus, setInboxStatus] = useState<InboxStatusFilter>('open');
  const [inboxAssignee, setInboxAssignee] = useState<InboxAssigneeFilter>('all');
  const inboxRef = useRef({ status: inboxStatus, assignee: inboxAssignee });
  inboxRef.current = { status: inboxStatus, assignee: inboxAssignee };
  const [meId] = useState(() => currentUser()?.id);
  const [members, setMembers] = useState<InboxMember[]>([]);
  const [mobileView, setMobileView] = useState<'list' | 'messages'>('list');
  const [loading, setLoading] = useState(true);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedProfile, setSelectedProfile] = useState<string>(''); // a profile's id, or ALL_NUMBERS
  const allNumbers = selectedProfile === ALL_NUMBERS;
  // The unread messages of every number, and of each, for the number picker. Only the latest answer is kept.
  const [unread, setUnread] = useState<{ count: number; byProfile: Record<string, number> }>({ count: 0, byProfile: {} });
  const unreadSeq = useRef(0);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationsLoaded, setConversationsLoaded] = useState(false); // the list has been asked for once (it may have failed)
  // The list comes a page at a time, the latest chats first: how many the server has, and how many were asked for.
  const [conversationsTotal, setConversationsTotal] = useState(0);
  const [conversationsFetched, setConversationsFetched] = useState(0);
  const [loadingMoreConversations, setLoadingMoreConversations] = useState(false);
  // The server's answer to the search typed: it looks through every chat of the profile, not only the ones loaded.
  const [searchResults, setSearchResults] = useState<Conversation[] | null>(null);
  // The profile an answer is for must still be the open one when it lands.
  const profileRef = useRef(selectedProfile);
  profileRef.current = selectedProfile;
  const [selectedConversation, setSelectedConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationCalls, setConversationCalls] = useState<CallRecord[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  // What the API says about older messages in the DB. Unlike hasMoreOlder (optimistic, keeps the
  // "load older" button), this decides whether a call older than the first message is shown.
  const [olderInDb, setOlderInDb] = useState(true);
  const [msgLimit, setMsgLimit] = useState(50);
  const [messageInput, setMessageInput] = useState('');
  const [sending, setSending] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showThreeDotMenu, setShowThreeDotMenu] = useState(false);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showContactInfo, setShowContactInfo] = useState(false);
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null);
  // The photo open in the viewer: its URL, its caption, and who sent it when.
  const [viewer, setViewer] = useState<{ url: string; caption?: string; title: string } | null>(null);
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);
  const [scheduleDateTime, setScheduleDateTime] = useState('');
  const [scheduling, setScheduling] = useState(false);
  const [emojiCategory, setEmojiCategory] = useState('smileys');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // The open chat's quick replies: `/` at the start of the message, or the button beside it.
  const quick = useQuickReplies(selectedConversation?.profileId, messageInput, setMessageInput, inputRef);
  const attachRef = useRef<HTMLInputElement>(null);
  const lastTypingSentRef = useRef<number>(0);
  const socketRef = useRef<Socket | null>(null);
  // The socket handlers are bound once per profile, so they read the open conversation here.
  const openConversationId = useRef<string | null>(null);
  openConversationId.current = selectedConversation?.id ?? null;
  // Bumped each time a conversation is opened: the messages answer, the calls answer and a load-older
  // of a chat we already left are dropped, so none of them lands in the open one.
  const loadSeq = useRef(0);
  // Set right before the calls answer of a load is stored: only that change scrolls to the end, not a live update of a row.
  const scrollForCalls = useRef(false);

  const timeline = useMemo(() => mergeTimeline(messages, conversationCalls, olderInDb), [messages, conversationCalls, olderInDb]);

  // Emoji categories
  const emojiCategories: Record<string, { label: string; emojis: string[] }> = {
    smileys: { label: '😊', emojis: ['😊', '😂', '🤣', '😍', '🥰', '😘', '😜', '🤔', '😎', '🥳', '😴', '🤯', '😱', '😇', '🫡', '🙄'] },
    gestures: { label: '👍', emojis: ['👍', '👎', '👏', '🙌', '🤝', '💪', '🤞', '✌️', '🤟', '👋', '🫶', '🙏', '✋', '🤙', '👊', '🤘'] },
    hearts: { label: '❤️', emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '💕', '💖', '💗', '💝', '💘', '❣️', '💔', '🫀'] },
    objects: { label: '🎉', emojis: ['🎉', '🎊', '🏆', '🎯', '🎵', '📱', '💻', '📸', '🔑', '💡', '📌', '📎', '✏️', '📝', '📋', '📊'] },
    symbols: { label: '✅', emojis: ['✅', '❌', '⭐', '🔥', '💯', '⚡', '💫', '🌟', '✨', '🎯', '🚀', '💎', '🏅', '🎗️', '🔔', '📢'] },
    nature: { label: '🌿', emojis: ['🌿', '🌸', '🌺', '🌻', '🌼', '🍀', '🌙', '☀️', '🌈', '🔥', '💧', '⛄', '🌊', '🌴', '🍁', '🌾'] },
  };

  useEffect(() => {
    loadProfiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once: it reads the link's ?profile=, which then changes with each chat opened
  }, []);

  // URL → state sync. On mount or URL change, hydrate selected conversation.
  useEffect(() => {
    const convId = searchParams.get('conv');
    if (!convId || selectedConversation?.id === convId) return;
    const found = conversations.find(c => c.id === convId);
    if (found) {
      setSelectedConversation(found);
      setMobileView('messages');
      return;
    }
    if (!conversationsLoaded) return;
    // Not among the profile's latest conversations (all the list holds): ask for it.
    let stale = false;
    api.getConversation(convId).then(({ data: conv }) => {
      // Only a chat of the numbers listed: the open profile's, or any for every number's.
      if (stale || !conv || (selectedProfile !== ALL_NUMBERS && conv.profileId !== selectedProfile)) return;
      setSelectedConversation(conv);
      setMobileView('messages');
    });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- not on a chat opened here: the link names the previous one until router.replace lands, and this would open that one again
  }, [searchParams, conversations, conversationsLoaded, selectedProfile]);

  // The latest chats (offset 0), or the page of older ones from `offset`. The latest come again on each incoming
  // message: they replace their rows, and the older pages loaded stay.
  const loadConversations = useCallback(async (offset = 0) => {
    const profileId = selectedProfile;
    const { status, assignee } = inboxRef.current;
    const res = await api.getConversations(listProfile(profileId), { offset, ...inboxQuery(status, assignee) });
    // A load for another profile, or for filters changed since, is dropped.
    if (profileId !== profileRef.current || status !== inboxRef.current.status || assignee !== inboxRef.current.assignee) return;
    if (res.data) {
      const rows = res.data.conversations || [];
      const fresh = dedupeConversations(rows);
      const seen = new Set(fresh.map(chatKey));
      setConversations((prev) => {
        const kept = prev.filter((c) => !seen.has(chatKey(c)));
        return offset === 0 ? [...fresh, ...kept] : [...kept, ...fresh];
      });
      setConversationsFetched((n) => Math.max(n, offset + rows.length));
      setConversationsTotal(res.data.total ?? 0);
    }
    setConversationsLoaded(true);
  }, [selectedProfile]);

  const loadUnread = useCallback(async () => {
    const seq = ++unreadSeq.current;
    const res = await api.getChatUnreadCount();
    if (seq === unreadSeq.current && res.data) setUnread({ count: res.data.count, byProfile: res.data.byProfile ?? {} });
  }, []);

  useEffect(() => {
    loadUnread();
  }, [loadUnread]);

  // The numbers whose rooms the socket joins: the one listed, or each number for every number's chats. The server lets a
  // socket into a number's room only when the number is the user's organization's. A string, so that the same numbers
  // loaded again keep the socket.
  const watchedIds = selectedProfile === ALL_NUMBERS ? profiles.map((p) => p.id).join(',') : selectedProfile;

  // WebSocket connection for real-time message status updates
  useEffect(() => {
    if (!watchedIds) return;
    const watched = watchedIds.split(',');
    const watches = (profileId?: string) => !!profileId && watched.includes(profileId);

    const socket = io(`${getSocketUrl()}/ws`, {
      transports: ['websocket', 'polling'],
      auth: (cb) => cb({ token: typeof window !== 'undefined' ? localStorage.getItem('accessToken') : undefined }),
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;
    const join = () => watched.forEach((profileId) => socket.emit('join', { profileId }));

    socket.on('connect', () => {
      console.log('[WS] Connected, joining profiles:', watched);
      join();
    });

    socket.on('disconnect', (reason) => {
      console.log('[WS] Disconnected:', reason);
    });

    socket.on('reconnect', (attempt) => {
      console.log('[WS] Reconnected after', attempt, 'attempts');
      join();
    });

    // Real-time message status updates (sent → delivered → read)
    socket.on('message:ack', (data: { profileId: string; messageId: string; status: string }) => {
      console.log('[WS] message:ack received:', data);
      if (watches(data.profileId)) {
        setMessages(prev => prev.map(msg => {
          // Match by WhatsApp messageId (primary match)
          if (msg.messageId && msg.messageId === data.messageId) {
            return { ...msg, status: data.status as Message['status'] };
          }
          return msg;
        }));
      }
    });

    // What went out to the open chat, whatever sent it (this tab, another agent, the API, an automation), once its send
    // settled: sent, with the WhatsApp id later acks name, or failed, with why.
    socket.on('message:outgoing', ({ message }: { message: Message & { profileId?: string } }) => {
      if (!watches(message?.profileId) || message.conversationId !== openConversationId.current) return;
      setMessages(prev => placeOutgoing(prev, message));
    });

    // A call of the open chat changes (it ends, is rejected...): its row follows. Rows are not added here: the load has them.
    socket.on('call:update', (p: CallUpdatePayload) => {
      setConversationCalls(prev => prev.map(c => (c.id === p.callId ? fromPayload(p, c) : c)));
    });

    // The list reloads too: a chat that now matches the filters (assigned to me, opened again) joins it.
    socket.on('conversation:update', (t: Triage) => {
      if (!watches(t.profileId)) return;
      applyTriage(t);
      loadConversations();
    });

    // Real-time incoming messages
    // Backend emits: { type: 'message:received', message: savedMessage, conversation }
    socket.on('message', (data: any) => {
      console.log('[WS] message received:', data);
      const msg = data.message || data;
      const msgProfileId = msg.profileId || data.profileId;
      const msgDirection = msg.direction || data.direction;
      
      if (watches(msgProfileId) && msgDirection === 'incoming') {
        // The customer wrote: the server opened the chat again.
        setSelectedConversation(cur => (cur && cur.id === msg.conversationId && cur.status !== 'open' ? { ...cur, status: 'open', snoozedUntil: null } : cur));
        // Only into the open chat: a message of another conversation of this profile must not appear here.
        if (msg.conversationId === openConversationId.current) {
          setMessages(prev => {
            // Avoid duplicates
            if (prev.some(m => m.id === msg.id || (m.messageId && msg.messageId && m.messageId === msg.messageId))) return prev;
            return [...prev, msg as Message];
          });
        }
        // Refresh conversations to update last message, and the numbers' unread counts
        loadUnread();
        loadConversations().then(() => {
          // If this message belongs to the currently open conversation, 
          // mark it as read immediately so badge doesn't increment
          setSelectedConversation(current => {
            if (agent && current && msg.conversationId === current.id) {
              api.markAsRead(current.id).catch(() => {}).then(loadUnread);
              // Also clear badge in conversation list
              setConversations(prev => prev.map(c =>
                c.id === current.id ? { ...c, unreadCount: 0 } : c
              ));
            }
            return current;
          });
        });
      }
    });

    return () => {
      watched.forEach((profileId) => socket.emit('unsubscribe:profile', { profileId }));
      socket.disconnect();
      socketRef.current = null;
    };
  }, [watchedIds, agent, loadConversations, loadUnread]);

  useEffect(() => {
    if (selectedProfile) {
      setConversations([]);
      setConversationsFetched(0);
      setConversationsTotal(0);
      setConversationsLoaded(false);
      loadConversations();
    }
  }, [selectedProfile, inboxStatus, inboxAssignee, loadConversations]);

  // The agents a chat can be assigned to: a viewer reads the chats but holds none.
  useEffect(() => {
    if (!agent) return;
    api.getUsers().then((res) => setMembers((res.data ?? []).filter((m) => m.isActive && canAct(m.role))));
  }, [agent]);

  // A chat's status or assignee changed: here, in another dashboard, through the API, or a snooze ended.
  const applyTriage = (t: Triage) => {
    const { profileId: _profileId, ...fields } = t;
    const merge = <C extends Conversation>(c: C): C => (c.id === t.id ? { ...c, ...fields } : c);
    setConversations((prev) => prev.map(merge));
    setSearchResults((prev) => prev?.map(merge) ?? prev);
    setSelectedConversation((cur) => (cur ? merge(cur) : cur));
  };

  useEffect(() => {
    const text = searchQuery.trim();
    setSearchResults(null);
    if (!text || !selectedProfile) return;
    let stale = false;
    const timer = setTimeout(async () => {
      const res = await api.getConversations(listProfile(selectedProfile), { search: text });
      if (!stale && res.data) setSearchResults(dedupeConversations(res.data.conversations || []));
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [searchQuery, selectedProfile]);

  useEffect(() => {
    if (selectedConversation) {
      loadMessages(selectedConversation);
      // Mark as read when opening a conversation: an agent's, a viewer leaves it unread for the team
      if (agent && selectedConversation.unreadCount > 0) {
        api.markAsRead(selectedConversation.id).catch(() => {}).then(loadUnread);
        // Clear unread badge in local state
        setConversations(prev => prev.map(c =>
          c.id === selectedConversation.id ? { ...c, unreadCount: 0 } : c
        ));
        setSelectedConversation(prev => prev ? { ...prev, unreadCount: 0 } : prev);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- per chat opened: its own updates (unread count, status, assignee) must not load its messages again
  }, [selectedConversation?.id]);

  // Scroll only when the newest entry changes: opening a chat, a new message, or a call arriving (in a second
  // request) that ends the chat. Not on every timeline change: a load-older prepend keeps its own anchor and an
  // ack update must not pull someone reading the history down.
  const newestKey = timeline[timeline.length - 1]?.id ?? '';
  useEffect(() => {
    scrollToBottom();
  }, [newestKey]);

  // The calls answer can add rows above the last message after the scroll above has started: scroll again. Only for
  // that answer (loadMessages flags it): a live update of a row must not pull someone reading the history down.
  useEffect(() => {
    if (!scrollForCalls.current) return;
    scrollForCalls.current = false;
    if (conversationCalls.length) scrollToBottom();
  }, [conversationCalls]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  const loadProfiles = async () => {
    const res = await api.getProfiles();
    if (res.data) {
      setProfiles(res.data);
      if (res.data.length > 0) {
        // The number the link names, or every number's chats; else the first number, as before "All numbers" was there.
        const wanted = searchParams.get('profile');
        setSelectedProfile(wanted === ALL_NUMBERS && res.data.length > 1 ? ALL_NUMBERS : res.data.find((p) => p.id === wanted)?.id ?? res.data[0].id);
      }
    }
    setLoading(false);
  };

  // A number's name, as the picker shows it.
  const numberName = (profileId: string) => {
    const p = profiles.find((x) => x.id === profileId);
    return p ? p.displayName || p.name || 'Unnamed' : 'A deleted number';
  };

  const loadMoreConversations = async () => {
    setLoadingMoreConversations(true);
    await loadConversations(conversationsFetched);
    setLoadingMoreConversations(false);
  };

  const loadMessages = async (conv: Conversation) => {
    // Reset load-older state for the newly opened conversation (optimistic: assume
    // WhatsApp may have deeper history than the DB snapshot).
    setHasMoreOlder(true);
    setMsgLimit(50);
    const seq = ++loadSeq.current;
    // Never show the previous conversation's calls, also when this load fails.
    setConversationCalls([]);
    const res = await api.getMessages(conv.id);
    if (seq !== loadSeq.current) return; // another conversation was opened meanwhile
    if (res.data) {
      // API returns { messages: [...], hasMore } or possibly an array
      const raw = res.data as any;
      const msgArray = Array.isArray(raw) ? raw : (raw.messages || []);
      setMessages(msgArray);
      setOlderInDb(Array.isArray(raw) ? false : !!raw.hasMore);
      // The conversation's own profile, not selectedProfile: after a profile switch the open conversation can still be the old one's.
      // ponytail: the newest 50 calls only, not refetched on load-older; refetch with since=<oldest message> if older periods need their calls
      const callsRes = await api.getCalls(conv.profileId, { from: conv.jid, limit: 50 });
      if (seq === loadSeq.current) {
        scrollForCalls.current = true;
        setConversationCalls(callsRes.data?.calls ?? []);
      }
    }
  };

  // On-demand "load older": pull deeper history from WhatsApp, persist it, prepend
  // to the view while preserving scroll position.
  const handleLoadOlder = async () => {
    const seq = loadSeq.current;
    if (!selectedConversation || loadingOlder) return;
    setLoadingOlder(true);
    const container = messagesContainerRef.current;
    const prevHeight = container?.scrollHeight ?? 0;
    const prevTop = container?.scrollTop ?? 0;
    const newLimit = msgLimit + 50;
    try {
      const res = await api.loadOlderMessages(selectedConversation.id, newLimit);
      if (seq !== loadSeq.current) return; // another conversation was opened meanwhile
      if (res.data) {
        const data = res.data as any;
        setMessages(data.messages || []);
        setMsgLimit(newLimit);
        setHasMoreOlder(!!data.hasMore);
        setOlderInDb(!!data.hasMore);
        // Keep the viewport anchored where the user was after prepend.
        requestAnimationFrame(() => {
          const c = messagesContainerRef.current;
          if (c) c.scrollTop = c.scrollHeight - prevHeight + prevTop;
        });
      }
    } catch {
      // keep current view on failure
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleSend = async () => {
    if (!messageInput.trim() || !selectedConversation || sending) return;

    setSending(true);
    const tempId = `temp-${Date.now()}`;
    const tempMessage: Message = {
      id: tempId,
      conversationId: selectedConversation.id,
      content: { text: messageInput },
      type: 'text',
      direction: 'outgoing',
      status: 'pending',
      timestamp: new Date().toISOString(),
    };

    // Optimistic update
    setMessages(prev => [...prev, tempMessage]);
    const messageText = messageInput;
    setMessageInput('');

    try {
      // Send typing indicator before the message (non-blocking). Both go out from the chat's own number, whichever the
      // list shows.
      api.sendTyping({
        profileId: selectedConversation.profileId,
        to: selectedConversation.jid,
        duration: 2000,
      }).catch(() => {}); // fire-and-forget

      // Wait a short moment for typing to appear, then send
      await new Promise(resolve => setTimeout(resolve, 1500));

      const res = await api.sendMessage({
        profileId: selectedConversation.profileId,
        to: selectedConversation.jid,
        text: messageText,
      });

      // A send the engine refused still answers 200, with { success: false, error }.
      if (res.data && res.data.success !== false) {
        // The WhatsApp id is what acks name. A queued send gets it once it goes out (message:outgoing).
        setMessages(prev => settleOwn(prev, tempId, {
          id: res.data.messageId || tempId,
          messageId: res.data.waMessageId,
          status: res.data.status === 'queued' ? 'queued' : 'sent',
        }));
      } else {
        const reason: string = res.data?.error || res.error || 'The message was not sent';
        setMessages(prev => settleOwn(prev, tempId, { id: res.data?.messageId || tempId, status: 'failed', metadata: { failure: { reason } } }));
        toast({ title: 'Failed to send message', description: reason, variant: 'destructive' });
      }
    } catch (error) {
      setMessages(prev => prev.map(m => 
        m.id === tempId ? { ...m, status: 'failed' } : m
      ));
      toast({ title: 'Failed to send message', variant: 'destructive' });
    }
    setSending(false);
  };

  // Handle file attachment upload and send
  const handleFileUpload = async (file: File) => {
    if (!selectedConversation) return;
    const profileId = selectedConversation.profileId; // the chat's own number

    const mimeType = file.type;
    let msgType = 'document';
    if (mimeType.startsWith('image/')) msgType = 'image';
    else if (mimeType.startsWith('video/')) msgType = 'video';
    else if (mimeType.startsWith('audio/')) msgType = 'audio';

    // Optimistic message
    const tempId = `temp-${Date.now()}`;
    const tempMessage: Message = {
      id: tempId,
      conversationId: selectedConversation.id,
      content: { text: `📎 Sending ${file.name}...`, filename: file.name },
      type: msgType,
      direction: 'outgoing',
      status: 'pending',
      timestamp: new Date().toISOString(),
    };
    setMessages(prev => [...prev, tempMessage]);

    try {
      // 1. Upload file to get URL
      const uploadRes = await api.uploadMedia(file);
      const mediaUrl = uploadRes.data?.url;
      if (!mediaUrl) throw new Error('Upload failed - no URL returned');

      // 2. Send message using appropriate endpoint
      const to = selectedConversation.jid;
      let res: any;
      switch (msgType) {
        case 'image':
          res = await api.sendImageMessage({ profileId, to, url: mediaUrl, mimetype: mimeType });
          break;
        case 'video':
          res = await api.sendVideoMessage({ profileId, to, url: mediaUrl, mimetype: mimeType });
          break;
        case 'audio':
          res = await api.sendAudioMessage({ profileId, to, url: mediaUrl, mimetype: mimeType });
          break;
        default:
          res = await api.sendDocumentMessage({ profileId, to, url: mediaUrl, filename: file.name, mimetype: mimeType });
          break;
      }

      // A send the engine refused still answers 200, with { success: false, error }.
      if (!res.data || res.data.success === false) {
        throw new Error(res.data?.error || res.error || 'The message was not sent');
      }
      setMessages(prev => settleOwn(prev, tempId, {
        id: res.data.messageId || tempId,
        messageId: res.data.waMessageId,
        status: res.data.status === 'queued' ? 'queued' : 'sent',
        content: { filename: file.name, url: mediaUrl },
      }));
      toast({ title: `${msgType.charAt(0).toUpperCase() + msgType.slice(1)} sent` });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The message was not sent';
      setMessages(prev => prev.map(m =>
        m.id === tempId ? { ...m, status: 'failed', content: { text: `Failed to send ${file.name}` }, metadata: { failure: { reason } } } : m
      ));
      toast({ title: `Failed to send ${file.name}`, description: reason, variant: 'destructive' });
    }
  };

  // Clear chat messages (persistent — calls backend API)
  const handleClearChat = async () => {
    if (!selectedConversation) return;
    if (!window.confirm('Are you sure you want to clear this chat? This action cannot be undone.')) return;
    try {
      await api.clearConversationMessages(selectedConversation.id);
      setMessages([]);
      toast({ title: 'Chat cleared' });
    } catch (error) {
      toast({ title: 'Failed to clear chat', variant: 'destructive' });
    }
  };

  // Toggle mute (persistent)
  const handleToggleMute = async () => {
    if (!selectedConversation) return;
    try {
      const res = await api.muteConversation(selectedConversation.id);
      if (res.data) {
        const meta = (selectedConversation as any).metadata || {};
        const updated = { ...selectedConversation, metadata: { ...meta, isMuted: res.data.isMuted } };
        setSelectedConversation(updated as any);
        setConversations(prev => prev.map(c => c.id === selectedConversation.id ? updated as any : c));
        toast({ title: res.data.isMuted ? 'Notifications muted' : 'Notifications unmuted' });
      }
    } catch (error) {
      toast({ title: 'Failed to toggle mute', variant: 'destructive' });
    }
  };

  // Toggle pin (persistent)
  const handleTogglePin = async () => {
    if (!selectedConversation) return;
    try {
      const res = await api.pinConversation(selectedConversation.id);
      if (res.data) {
        const meta = (selectedConversation as any).metadata || {};
        const updated = { ...selectedConversation, metadata: { ...meta, isPinned: res.data.isPinned } };
        setSelectedConversation(updated as any);
        setConversations(prev => prev.map(c => c.id === selectedConversation.id ? updated as any : c));
        toast({ title: res.data.isPinned ? 'Chat pinned' : 'Chat unpinned' });
      }
    } catch (error) {
      toast({ title: 'Failed to toggle pin', variant: 'destructive' });
    }
  };
  const insertEmoji = (emoji: string) => {
    setMessageInput(prev => prev + emoji);
    setShowEmojiPicker(false);
    inputRef.current?.focus();
  };

  const handleSelectConversation = useCallback((conv: Conversation) => {
    setSelectedConversation(conv);
    setMobileView('messages');
    const params = new URLSearchParams(window.location.search);
    params.set('conv', conv.id);
    // A reload opens this chat in the same list: every number's, or its profile's (not the one the link named).
    params.set('profile', profileRef.current === ALL_NUMBERS ? ALL_NUMBERS : conv.profileId);
    router.replace(`/dashboard/chat?${params.toString()}`, { scroll: false });
  }, [router]);

  const handleBackToList = useCallback(() => {
    setMobileView('list');
    router.replace('/dashboard/chat', { scroll: false });
  }, [router]);

  // The chats shown, pinned first. A search shows the server's answer, and the loaded chats that match until it comes.
  const query = searchQuery.trim().toLowerCase();
  const filteredConversations = (query && searchResults ? searchResults : conversations.filter(conv => (query ? (
      conv.name?.toLowerCase().includes(query) ||
      conv.contactName?.toLowerCase().includes(query) ||
      conv.jid?.toLowerCase().includes(query) ||
      conv.contactId?.toLowerCase().includes(query)
    ) : inInbox(conv, inboxStatus, inboxAssignee, meId))))
    .sort((a, b) => {
      const aPinned = (a as any).metadata?.isPinned ? 1 : 0;
      const bPinned = (b as any).metadata?.isPinned ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      return 0; // keep original order for un-pinned
    });

  // Get initials for avatar
  const getInitials = (name: string) => {
    return name?.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2) || '?';
  };

  // Handle delete message
  const handleDeleteMessage = async (messageId: string) => {
    if (!selectedConversation) return;
    setDeletingMessageId(messageId);
    try {
      const res = await api.deleteForEveryone(selectedConversation.profileId, selectedConversation.jid, messageId);
      if (res.data?.success) {
        setMessages(prev => prev.filter(m => (m.messageId || m.id) !== messageId));
        toast({ title: 'Message Deleted', description: 'Message has been deleted' });
      } else {
        toast({ title: 'Error', description: res.error || 'Failed to delete message', variant: 'destructive' });
      }
    } catch {
      toast({ title: 'Error', description: 'Failed to delete message', variant: 'destructive' });
    }
    setDeletingMessageId(null);
    setShowDeleteConfirm(null);
  };

  // Handle schedule message
  const handleScheduleMessage = async () => {
    if (!messageInput.trim() || !scheduleDateTime || !selectedConversation) return;
    setScheduling(true);
    try {
      const scheduledAt = new Date(scheduleDateTime).toISOString();
      const res = await api.scheduleMessage(selectedConversation.profileId, selectedConversation.jid, 'text', messageInput.trim(), scheduledAt);
      if (res.data) {
        // Add scheduled message to chat display immediately
        const scheduledMsg: Message = {
          id: res.data.id || `scheduled-${Date.now()}`,
          conversationId: selectedConversation.id,
          content: messageInput.trim(),
          type: 'text',
          direction: 'outgoing',
          status: 'pending',
          timestamp: scheduledAt,
          senderName: 'You (Scheduled)',
        };
        setMessages(prev => [...prev, scheduledMsg]);
        
        toast({ title: '⏰ Message Scheduled', description: `Will be sent on ${formatDateTime(scheduleDateTime)}` });
        setMessageInput('');
        setScheduleDateTime('');
        setShowSchedulePicker(false);
      } else {
        toast({ title: 'Error', description: res.error || 'Failed to schedule message', variant: 'destructive' });
      }
    } catch {
      toast({ title: 'Error', description: 'Failed to schedule message', variant: 'destructive' });
    }
    setScheduling(false);
  };

  // Render loading skeleton
  if (loading) {
    return (
      <div className="h-[calc(100vh-var(--header-height,77px)-43px)] flex">
        <div className="w-96 border-r border-border p-4 space-y-4">
          <Skeleton className="h-10 w-full" />
          {[1, 2, 3, 4, 5].map(i => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
        <div className="flex-1 p-4">
          <Skeleton className="h-full" />
        </div>
      </div>
    );
  }

  // A message's key uses its index among the messages only, so a call row landing before it does not remount it.
  let msgIdx = 0;
  // A one-to-one chat's number has a customer; a group, or a number WhatsApp hides, has none.
  const customerPhone = selectedConversation?.type === 'user' ? phoneOfJid(selectedConversation.jid) : null;

  // The screen below the header, less the page's padding: the header grows while a call's bar takes a row of its own,
  // and the chat shrinks with it, so the message field stays on the screen.
  return (
    <div className="h-[calc(100vh-var(--header-height,77px)-43px)] flex bg-card rounded-2xl border border-border overflow-hidden">
      {/* Conversation Sidebar */}
      <div className={`${mobileView === 'list' ? 'flex' : 'hidden'} lg:flex w-full lg:w-96 border-r border-border flex-col`}>
        {/* Sidebar Header */}
        <div className="p-4 border-b border-border bg-secondary/30">
          {/* Opened, it counts each number's unread messages again: the list hears only of the numbers it shows. */}
          <Select value={selectedProfile} onValueChange={setSelectedProfile} onOpenChange={(open) => { if (open) loadUnread(); }}>
            <SelectTrigger className="w-full mb-3" aria-label="Number">
              <SelectValue placeholder="Select profile" />
            </SelectTrigger>
            <SelectContent>
              {profiles.length > 1 && (
                <SelectItem value={ALL_NUMBERS}>
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2" aria-hidden="true" />
                    All numbers
                    <UnreadBadge count={unread.count} />
                  </div>
                </SelectItem>
              )}
              {profiles.map(profile => (
                <SelectItem key={profile.id} value={profile.id}>
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full ${profile.status === 'connected' ? 'bg-primary' : 'bg-muted-foreground/40'}`}
                      aria-hidden="true"
                    />
                    {profile.displayName || profile.name || 'Unnamed'}
                    <UnreadBadge count={unread.byProfile[profile.id] ?? 0} />
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              placeholder="Search or start new chat"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="pl-10"
              aria-label="Search conversations"
            />
          </div>
          {/* A search looks through every chat, whatever its status or assignee. */}
          {!query && (
            <InboxFilters status={inboxStatus} assignee={inboxAssignee} onStatus={setInboxStatus} onAssignee={setInboxAssignee} />
          )}
        </div>

        {/* Conversation List */}
        <div className="flex-1 overflow-y-auto">
          {filteredConversations.length === 0 ? (
            <div className="p-8 text-center">
              <div className="flex items-center justify-center w-16 h-16 rounded-full bg-muted mx-auto mb-3"><MessageCircle className="w-8 h-8 text-muted-foreground" /></div>
              <p className="text-sm text-muted-foreground">
                {query || (inboxStatus === 'all' && inboxAssignee === 'all') ? 'No conversations yet' : 'No chats here'}
              </p>
            </div>
          ) : (
            filteredConversations.map(conv => (
              <div
                key={conv.id}
                onClick={() => handleSelectConversation(conv)}
                className={`flex items-center gap-3 p-4 cursor-pointer hover:bg-secondary/50 transition-colors border-b border-border ${
                  selectedConversation?.id === conv.id ? 'bg-secondary' : ''
                }`}
              >
                <Avatar className="w-12 h-12">
                  <AvatarImage src={conv.avatar} />
                  <AvatarFallback className="bg-primary/15 text-primary border border-primary/30">
                    {getInitials(getDisplayName(conv))}
                  </AvatarFallback>
                </Avatar>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between">
                    <h4 className="font-medium text-foreground truncate flex items-center gap-1">
                      {(conv as any).metadata?.isPinned && <span className="text-xs">📌</span>}
                      {(conv.type === 'group' || conv.jid?.includes('@g.us')) ? <span className="text-xs" title="Grup">👥</span> : <span className="text-xs opacity-70" title="Personal">👤</span>}
                      {getDisplayName(conv)}
                      {(conv as any).metadata?.isMuted && <span className="text-xs opacity-60">🔇</span>}
                    </h4>
                    <span className="text-xs text-muted-foreground" title={conv.lastMessageAt ? formatFull(conv.lastMessageAt) : undefined}>
                      {conv.lastMessageAt ? formatRelative(conv.lastMessageAt) : ''}
                    </span>
                  </div>
                  <div className="flex items-center justify-between mt-1">
                    <p className="text-sm text-muted-foreground truncate flex-1">
                      {conv.lastMessage
                        ? conv.lastMessage.content?.text
                          || conv.lastMessage.content?.caption
                          || (conv.lastMessage.type === 'image' ? '🖼️ Image'
                            : conv.lastMessage.type === 'video' ? '🎥 Video'
                            : conv.lastMessage.type === 'audio' ? '🎵 Audio'
                            : conv.lastMessage.type === 'document' ? '📄 Document'
                            : conv.lastMessage.type === 'location' ? `📍 ${conv.lastMessage.content?.name || 'Location'}`
                            : conv.lastMessage.type === 'vcard' || conv.lastMessage.type === 'contact' ? 'Contact'
                            : conv.lastMessage.type === 'sticker' ? 'Sticker'
                            : conv.lastMessage.type === 'poll' ? '📊 Poll'
                            : conv.lastMessage.type === 'ptt' ? '🎙️ Voice message'
                            : 'Message')
                        : 'No messages'}
                    </p>
                    {conv.status && conv.status !== 'open' && (inboxStatus === 'all' || query) && (
                      <span className="ml-2 shrink-0 text-xs text-muted-foreground">{STATUS_LABEL[conv.status]}</span>
                    )}
                    {conv.assignedUser && (
                      <span className="ml-2 inline-flex max-w-[7rem] shrink-0 items-center gap-1 text-xs text-muted-foreground" title={`Assigned to ${conv.assignedUser.name}`}>
                        <UserRound className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span className="truncate">{conv.assignedUser.id === meId ? 'You' : conv.assignedUser.name}</span>
                      </span>
                    )}
                    {conv.unreadCount > 0 && (
                      <Badge className="bg-primary text-primary-foreground text-xs ml-2">
                        {conv.unreadCount}
                      </Badge>
                    )}
                  </div>
                  {/* Every number's chats: the number each one is with, which a reply goes out from. */}
                  {allNumbers && (
                    <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                      <Smartphone className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="truncate">{numberName(conv.profileId)}</span>
                    </p>
                  )}
                </div>
              </div>
            ))
          )}
          {!query && conversationsFetched < conversationsTotal && (
            <button
              type="button"
              onClick={loadMoreConversations}
              disabled={loadingMoreConversations}
              className="w-full p-4 text-sm font-medium text-primary hover:bg-secondary/50 transition-colors disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50"
            >
              {loadingMoreConversations ? 'Loading…' : 'Load older chats'}
            </button>
          )}
        </div>
      </div>

      {/* Chat Area */}
      <div className={`${mobileView === 'messages' ? 'flex' : 'hidden'} lg:flex flex-col flex-1`}>
        {selectedConversation ? (
          <>
            {/* Mobile-only local header with back button */}
            <div className="lg:hidden flex items-center gap-2 px-3 py-2 border-b border-border bg-card">
              <button
                type="button"
                onClick={handleBackToList}
                aria-label="Back to conversation list"
                className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] p-2 rounded-lg hover:bg-secondary/60 text-muted-foreground hover:text-foreground transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary/40"
              >
                <ArrowLeft className="w-5 h-5" aria-hidden="true" />
              </button>
              <div className="flex-1 min-w-0">
                <div className="font-medium text-foreground truncate">
                  {getDisplayName(selectedConversation)}
                </div>
              </div>
            </div>
            {/* Chat Header */}
            <div className="p-4 border-b border-border bg-secondary/30 flex flex-wrap items-center gap-x-4 gap-y-2">
              <Avatar className="w-10 h-10">
                <AvatarImage src={selectedConversation.avatar} />
                <AvatarFallback className="bg-primary/15 text-primary border border-primary/30">
                  {getInitials(getDisplayName(selectedConversation))}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <h3 className="truncate font-semibold text-foreground">
                  {getDisplayName(selectedConversation)}
                </h3>
                <p className="truncate text-xs text-muted-foreground">
                  {formatPhone(selectedConversation.jid || selectedConversation.contactId)}
                  {/* Every number's chats: the number a reply goes out from. */}
                  {allNumbers && ` · via ${numberName(selectedConversation.profileId)}`}
                  {/* A viewer reads the status beside the assignee instead. */}
                  {agent && statusNote(selectedConversation) && ` · ${statusNote(selectedConversation)}`}
                </p>
              </div>
              {/* A line of its own under the name on a phone, so the menu stays beside the name. */}
              <div className="order-last w-full sm:order-none sm:w-auto">
                <ConversationTriage conversation={selectedConversation} members={members} agent={agent} onChange={applyTriage} />
              </div>
              <div className="relative">
                <Button variant="ghost" size="sm" onClick={() => setShowThreeDotMenu(!showThreeDotMenu)} aria-label="More options">
                  <MoreVertical className="w-5 h-5" aria-hidden="true" />
                </Button>
                {showThreeDotMenu && (
                  <div className="absolute right-0 top-10 bg-card border border-border rounded-xl shadow-lg py-1 z-20 w-48">
                    <button onClick={() => { setShowThreeDotMenu(false); setShowContactInfo(!showContactInfo); }} className="w-full px-4 py-2.5 text-sm text-left hover:bg-secondary flex items-center gap-3">
                      <User className="w-4 h-4 inline mr-1.5 -mt-0.5" /> Contact Info
                    </button>
                    {/* Mute and pin are an agent's; clearing the chat an owner's or admin's. */}
                    {agent && (
                    <>
                    <button onClick={() => { setShowThreeDotMenu(false); handleToggleMute(); }} className="w-full px-4 py-2.5 text-sm text-left hover:bg-secondary flex items-center gap-3">
                      {(selectedConversation as any)?.metadata?.isMuted
                        ? <Bell className="w-4 h-4" aria-hidden="true" />
                        : <BellOff className="w-4 h-4" aria-hidden="true" />}
                      {(selectedConversation as any)?.metadata?.isMuted ? 'Unmute Notifications' : 'Mute Notifications'}
                    </button>
                    <button onClick={() => { setShowThreeDotMenu(false); handleTogglePin(); }} className="w-full px-4 py-2.5 text-sm text-left hover:bg-secondary flex items-center gap-3">
                      <span>📌</span>
                      {(selectedConversation as any)?.metadata?.isPinned ? 'Unpin Chat' : 'Pin Chat'}
                    </button>
                    </>
                    )}
                    {canConfigure(role) && (
                    <>
                    <hr className="my-1 border-border" />
                    <button onClick={() => { setShowThreeDotMenu(false); handleClearChat(); }} className="w-full px-4 py-2.5 text-sm text-left hover:bg-secondary text-red-500 flex items-center gap-3">
                      <span>🗑️</span> Clear Chat
                    </button>
                    </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Messages Area */}
            <div
              ref={messagesContainerRef}
              className="flex-1 overflow-y-auto p-4 space-y-3"
              style={{ backgroundImage: 'url("data:image/svg+xml,%3Csvg width=\'60\' height=\'60\' viewBox=\'0 0 60 60\' xmlns=\'http://www.w3.org/2000/svg\'%3E%3Cg fill=\'none\' fill-rule=\'evenodd\'%3E%3Cg fill=\'%239C92AC\' fill-opacity=\'0.03\'%3E%3Cpath d=\'M36 34v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6 34v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6 4V0H4v4H0v2h4v4h2V6h4V4H6z\'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E")' }}
            >
              {messages.length > 0 && hasMoreOlder && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    onClick={handleLoadOlder}
                    disabled={loadingOlder}
                    className="text-xs font-medium px-3 py-1.5 rounded-full bg-secondary/70 text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors cursor-pointer disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-primary/40"
                  >
                    {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
                  </button>
                </div>
              )}
              {timeline.length === 0 ? (
                <div className="flex items-center justify-center h-full">
                  <div className="text-center">
                    <div className="text-6xl mb-4">🔐</div>
                    <p className="text-muted-foreground">Messages are end-to-end encrypted</p>
                  </div>
                </div>
              ) : (
                timeline.map((entry, idx) => {
                  const showDaySeparator = idx === 0 || dayBucket(entry.timestamp) !== dayBucket(timeline[idx - 1]?.timestamp);
                  if (isCallEntry(entry)) {
                    return (
                      <Fragment key={entry.id}>
                        {showDaySeparator && (
                          <div className="flex justify-center my-3">
                            <span className="text-xs text-muted-foreground bg-secondary/60 px-3 py-1 rounded-full">
                              {formatDaySeparator(entry.timestamp)}
                            </span>
                          </div>
                        )}
                        <CallTimelineRow call={entry.call} />
                      </Fragment>
                    );
                  }
                  const msg = entry;
                  return (
                  <Fragment key={`${msg.id}-${msgIdx++}`}>
                    {showDaySeparator && (
                      <div className="flex justify-center my-3">
                        <span className="text-xs text-muted-foreground bg-secondary/60 px-3 py-1 rounded-full">
                          {formatDaySeparator(msg.timestamp)}
                        </span>
                      </div>
                    )}
                  <div
                    className={`flex group ${msg.direction === 'outgoing' ? 'justify-end' : 'justify-start'}`}
                  >
                    {/* Delete button for outgoing messages (appears on hover): an agent's */}
                    {agent && msg.direction === 'outgoing' && (
                      <div className="flex items-center mr-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        {showDeleteConfirm === (msg.messageId || msg.id) ? (
                          <div className="flex items-center gap-1 bg-card rounded-lg shadow-lg border border-border p-1">
                            <button
                              onClick={() => handleDeleteMessage(msg.messageId || msg.id)}
                              disabled={deletingMessageId === (msg.messageId || msg.id)}
                              className="text-xs px-2 py-1 text-red-400 hover:bg-red-500/10 dark:hover:bg-red-900/20 rounded transition-colors"
                            >
                              {deletingMessageId === (msg.messageId || msg.id) ? '...' : 'Delete'}
                            </button>
                            <button
                              onClick={() => setShowDeleteConfirm(null)}
                              className="text-xs px-2 py-1 text-muted-foreground hover:bg-secondary rounded transition-colors"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            onClick={() => setShowDeleteConfirm(msg.messageId || msg.id)}
                            className="p-1.5 rounded-full hover:bg-red-500/10 dark:hover:bg-red-900/20 text-muted-foreground hover:text-red-500 transition-colors"
                            title="Delete message"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )}
                    <div
                      className={`max-w-[70%] rounded-2xl px-4 py-2 overflow-hidden ${
                        msg.direction === 'outgoing'
                          ? 'bg-[rgb(34 197 94 / 0.18)] dark:bg-[rgb(22 163 74 / 0.30)] text-foreground rounded-br-sm'
                          : 'bg-card text-foreground rounded-bl-sm shadow-sm'
                      }`}
                    >
                      {/* Message Content */}
                      {msg.type === 'text' && (
                        <p className="whitespace-pre-wrap break-words">{msg.content?.text}</p>
                      )}
                      {msg.type === 'image' && (
                        <div>
                          <MediaOf url={msg.content?.url} kind="image" icon="📷" label="Photo" content={msg.content}>
                            {(src) => (
                            <button
                              type="button"
                              aria-label="View photo"
                              className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={() =>
                                setViewer({
                                  url: msg.content.url,
                                  caption: msg.content?.caption,
                                  title: `${msg.direction === 'outgoing' ? 'You' : msg.senderName || selectedConversation?.name || 'Photo'} · ${formatDateTime(msg.timestamp)}`,
                                })
                              }
                            >
                              <img
                                src={src}
                                alt="Image"
                                loading="lazy"
                                className="rounded-lg max-w-full max-h-64 object-cover"
                              />
                            </button>
                            )}
                          </MediaOf>
                          {msg.content?.caption && (
                            <p className="mt-2 text-sm">{msg.content.caption}</p>
                          )}
                        </div>
                      )}
                      {msg.type === 'video' && (
                        <div>
                          <MediaOf url={msg.content?.url} kind="video" icon="🎬" label="Video" content={msg.content}>
                            {(src) => <video src={src} controls className="rounded-lg max-w-full max-h-64" />}
                          </MediaOf>
                          {msg.content?.caption && (
                            <p className="mt-2 text-sm">{msg.content.caption}</p>
                          )}
                        </div>
                      )}
                      {(msg.type === 'audio' || msg.type === 'ptt') && (
                        <div className="min-w-[200px]">
                          <MediaOf url={msg.content?.url} kind="audio" icon={msg.type === 'ptt' ? '🎙️' : '🎵'} label={msg.type === 'ptt' ? 'Voice message' : 'Audio'} content={msg.content}>
                            {(src) => <audio src={src} controls className="w-full" />}
                          </MediaOf>
                        </div>
                      )}
                      {msg.type === 'document' && (
                        <div>
                          <a
                            href={fixMediaUrl(msg.content?.url) || '#'}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              if (fixMediaUrl(msg.content?.url)) return;
                              e.preventDefault();
                              openMedia(msg.content?.url, msg.content?.filename);
                            }}
                            className="flex items-center gap-3 bg-secondary/50 rounded-lg p-3 hover:bg-secondary/70 transition-colors cursor-pointer no-underline text-inherit max-w-[300px] overflow-hidden"
                          >
                            <div className="text-3xl">📄</div>
                            <div className="flex-1 min-w-0">
                              <p className="font-medium truncate">{msg.content?.filename || 'Document'}</p>
                              <p className="text-xs text-muted-foreground">{fixMediaUrl(msg.content?.url) || msg.content?.url?.match(DATA_URL) || storedMediaPath(msg.content?.url) ? 'Document' : missingMedia(msg.content)}</p>
                            </div>
                            <div className="text-muted-foreground">⬇️</div>
                          </a>
                          {(msg.content?.caption || msg.content?.text) && (
                            <p className="mt-2 text-sm">{msg.content.caption || msg.content.text}</p>
                          )}
                        </div>
                      )}
                      {msg.type === 'location' && (
                        <a
                          href={`https://www.google.com/maps?q=${msg.content?.latitude || 0},${msg.content?.longitude || 0}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block"
                        >
                          <div className="bg-secondary/50 rounded-lg p-3 hover:bg-secondary/70 transition-colors">
                            <div className="flex items-center gap-2 mb-1">
                              <span className="text-2xl">📍</span>
                              <span className="font-medium">{msg.content?.name || msg.content?.description || 'Location'}</span>
                            </div>
                            {msg.content?.address && (
                              <p className="text-xs text-muted-foreground ml-9">{msg.content.address}</p>
                            )}
                            {msg.content?.latitude && msg.content?.longitude && (
                              <p className="text-xs text-muted-foreground ml-9">{msg.content.latitude.toFixed(6)}, {msg.content.longitude.toFixed(6)}</p>
                            )}
                            <p className="text-xs text-blue-500 mt-1 ml-9">Open in Google Maps →</p>
                          </div>
                        </a>
                      )}
                      {(msg.type === 'vcard' || msg.type === 'contact' || msg.type === 'contacts') && (() => {
                        // Parse vCard for contact info (handles both pre-parsed and raw vCard)
                        let displayName = msg.content?.displayName || msg.content?.name || '';
                        let phone = msg.content?.phone || '';
                        const vcardStr = msg.content?.vcard || msg.content?.text || '';
                        if (!displayName && vcardStr) {
                          const fnMatch = vcardStr.match(/FN:(.*)/i);
                          if (fnMatch) displayName = fnMatch[1].trim();
                        }
                        if (!phone && vcardStr) {
                          const telMatch = vcardStr.match(/TEL[^:]*:([\d+\-\s]+)/i);
                          if (telMatch) phone = telMatch[1].trim();
                        }
                        return (
                          <div className="bg-secondary/50 rounded-lg p-3">
                            <div className="flex items-center gap-3">
                              <div className="w-10 h-10 rounded-full bg-sky-500/15 flex items-center justify-center"><User className="w-5 h-5 text-sky-400" /></div>
                              <div>
                                <p className="font-medium">{displayName || 'Contact'}</p>
                                {phone && <p className="text-xs text-muted-foreground">{phone}</p>}
                              </div>
                            </div>
                          </div>
                        );
                      })()}
                      {(msg.type === 'poll' || msg.type === 'poll_creation') && (
                        <div className="bg-secondary/50 rounded-lg p-3 min-w-[220px]">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="text-lg">📊</span>
                            <p className="font-medium">{msg.content?.pollName || msg.content?.question || msg.content?.text || 'Poll'}</p>
                          </div>
                          {msg.content?.allowMultipleAnswers === false && (
                            <p className="text-xs text-muted-foreground ml-7 mb-2">Select one</p>
                          )}
                          {msg.content?.allowMultipleAnswers === true && (
                            <p className="text-xs text-muted-foreground ml-7 mb-2">Select multiple</p>
                          )}
                          {(msg.content?.pollOptions || msg.content?.options || []).map((opt: any, i: number) => (
                            <div key={i} className="ml-7 py-1.5 text-sm flex items-center gap-2 border-b border-border/30 last:border-0">
                              <span className="w-5 h-5 rounded-full border-2 border-muted-foreground/40 flex items-center justify-center text-[10px] shrink-0"></span>
                              <span>{typeof opt === 'string' ? opt : opt?.name || opt?.optionName || JSON.stringify(opt)}</span>
                              <span className="ml-auto text-xs text-muted-foreground">0</span>
                            </div>
                          ))}
                          {(msg.content?.pollOptions || msg.content?.options || []).length === 0 && !msg.content?.pollName && !msg.content?.question && (
                            <p className="text-sm text-muted-foreground ml-7">{msg.content?.text || 'No poll data'}</p>
                          )}
                        </div>
                      )}
                      {(msg.type === 'event' || msg.type === 'event_creation') && (
                        <div className="bg-secondary/50 rounded-lg p-3 min-w-[220px]">
                          <div className="flex items-center gap-2 mb-2">
                            <span className="text-lg">📅</span>
                            <p className="font-medium">{msg.content?.eventName || msg.content?.text || 'Event'}</p>
                          </div>
                          {msg.content?.eventStartTime && (
                            <div className="ml-7 flex items-center gap-2 text-sm text-muted-foreground mb-1">
                              <span>🕐</span>
                              <span>{formatDateTime(msg.content.eventStartTime * 1000)}</span>
                              {msg.content?.eventEndTime && (
                                <span>– {formatTime(msg.content.eventEndTime * 1000)}</span>
                              )}
                            </div>
                          )}
                          {msg.content?.eventLocation && (
                            <div className="ml-7 flex items-center gap-2 text-sm text-muted-foreground mb-1">
                              <span>📍</span>
                              <span>{msg.content.eventLocation}</span>
                            </div>
                          )}
                          {msg.content?.eventDescription && (
                            <p className="ml-7 text-sm text-muted-foreground mt-1">{msg.content.eventDescription}</p>
                          )}
                        </div>
                      )}
                      {msg.type === 'sticker' && (
                        <div className="w-32 h-32 flex items-center justify-center">
                          <MediaOf url={msg.content?.url} kind="image" icon="🏷️" label="Sticker" content={msg.content} fallback={<div className="text-6xl">🏷️</div>}>
                            {(src) => <img src={src} alt="Sticker" loading="lazy" className="max-w-full max-h-full object-contain" />}
                          </MediaOf>
                        </div>
                      )}
                      {/* Fallback for unknown types */}
                      {!['text', 'image', 'video', 'audio', 'ptt', 'document', 'location', 'vcard', 'contact', 'contacts', 'poll', 'poll_creation', 'event', 'event_creation', 'sticker', 'chat'].includes(msg.type) && (
                        <div className="bg-secondary/50 rounded-lg p-3 text-sm">
                          <p className="text-muted-foreground italic">📎 {msg.type} message</p>
                          {msg.content?.text && <p className="mt-1">{msg.content.text}</p>}
                        </div>
                      )}

                      {/* Timestamp and Status */}
                      <div className={`flex items-center gap-1 mt-1 ${msg.direction === 'outgoing' ? 'justify-end' : ''}`}>
                        <span className="text-xs text-muted-foreground" title={formatFull(msg.timestamp)}>
                          {formatTime(msg.timestamp)}
                        </span>
                        {msg.direction === 'outgoing' && <MessageStatus status={msg.status} />}
                      </div>
                      {msg.direction === 'outgoing' && msg.status === 'failed' && msg.metadata?.failure?.reason && (
                        <p className="mt-0.5 text-right text-xs text-destructive break-words">{msg.metadata.failure.reason}</p>
                      )}
                    </div>
                  </div>
                  </Fragment>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Message Input: an agent's; a viewer reads the chat */}
            {!agent ? (
              <p className="p-4 border-t border-border bg-secondary/30 text-sm text-muted-foreground">
                Your role can read this chat but not send messages.
              </p>
            ) : (
            <div className="relative p-4 border-t border-border bg-secondary/30 pb-safe">
              <QuickReplyList
                quick={quick}
                manageHref={canConfigure(role) ? `/dashboard/templates?tab=quick-replies&profile=${selectedConversation.profileId}` : undefined}
              />
              <div className="flex items-center gap-3">
                {/* Emoji Button */}
                <div className="relative">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowEmojiPicker(!showEmojiPicker)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <span className="text-xl">😊</span>
                  </Button>
                  
                  {showEmojiPicker && (
                    <div className="absolute bottom-12 left-0 bg-card border border-border rounded-2xl shadow-xl z-20 w-[320px]">
                      {/* Category tabs */}
                      <div className="flex gap-1 p-2 border-b border-border">
                        {Object.entries(emojiCategories).map(([key, cat]) => (
                          <button
                            key={key}
                            onClick={() => setEmojiCategory(key)}
                            className={`p-1.5 rounded-lg text-lg transition-colors ${
                              emojiCategory === key ? 'bg-secondary' : 'hover:bg-secondary/50'
                            }`}
                          >
                            {cat.label}
                          </button>
                        ))}
                      </div>
                      {/* Emoji grid */}
                      <div className="p-2 max-h-[200px] overflow-y-auto">
                        <div className="grid grid-cols-8 gap-0.5">
                          {emojiCategories[emojiCategory].emojis.map(emoji => (
                            <button
                              key={emoji}
                              onClick={() => insertEmoji(emoji)}
                              className="text-xl w-9 h-9 flex items-center justify-center hover:bg-secondary rounded-lg transition-colors"
                            >
                              {emoji}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Attachment Button */}
                <div className="relative">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => { setShowAttachMenu(!showAttachMenu); setShowEmojiPicker(false); }}
                  >
                    <Paperclip className="w-5 h-5" aria-hidden="true" />
                  </Button>
                  {showAttachMenu && (
                    <div className="absolute bottom-12 left-0 bg-card border border-border rounded-2xl shadow-xl z-20 p-3 w-56">
                      <p className="text-xs text-muted-foreground mb-2 font-medium">Attach file</p>
                      <div className="grid grid-cols-3 gap-2">
                        {[
                          { icon: '📷', label: 'Camera', accept: 'image/*', capture: true },
                          { icon: '🖼️', label: 'Image', accept: 'image/*' },
                          { icon: '🎥', label: 'Video', accept: 'video/*' },
                          { icon: '📄', label: 'Document', accept: '.pdf,.doc,.docx,.xls,.xlsx' },
                          { icon: '🎵', label: 'Audio', accept: 'audio/*' },
                          { icon: 'user', label: 'Contact' },
                        ].map(item => (
                          <button
                            key={item.label}
                            onClick={() => {
                              setShowAttachMenu(false);
                              if (item.accept && attachRef.current) {
                                attachRef.current.accept = item.accept;
                                attachRef.current.click();
                              }
                            }}
                            className="flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-secondary transition-colors"
                          >
                            <span className="text-xl">{item.icon}</span>
                            <span className="text-xs text-muted-foreground">{item.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <input ref={attachRef} type="file" className="hidden" onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleFileUpload(file);
                    e.target.value = '';
                  }} />
                </div>

                {/* Quick replies: the button keeps the focus in the message box, which works the list. A phone types `/`:
                    there, the button would push Send off a 390 px screen. */}
                <Button
                  variant="ghost"
                  size="sm"
                  className="hidden text-muted-foreground hover:text-foreground sm:inline-flex"
                  aria-label="Quick replies"
                  aria-expanded={quick.open}
                  title="Quick replies (type / to search them)"
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => { quick.toggle(); setShowEmojiPicker(false); setShowAttachMenu(false); }}
                >
                  <SquareSlash className="w-5 h-5" aria-hidden="true" />
                </Button>

                {/* Input: a line break with Shift+Enter, as a quick reply may have */}
                <Textarea
                  ref={inputRef}
                  rows={1}
                  {...quick.inputProps}
                  value={messageInput}
                  onChange={e => {
                    setMessageInput(e.target.value);
                    // Send real-time typing indicator (debounced, max once per 3s)
                    if (selectedConversation && e.target.value) {
                      const now = Date.now();
                      if (now - lastTypingSentRef.current > 3000) {
                        lastTypingSentRef.current = now;
                        api.sendTyping({ profileId: selectedConversation.profileId, to: selectedConversation.jid }).catch(() => {});
                      }
                    }
                  }}
                  onKeyDown={e => {
                    if (quick.onKeyDown(e) || e.key !== 'Enter' || e.shiftKey) return;
                    e.preventDefault();
                    handleSend();
                  }}
                  placeholder="Type a message"
                  className="flex-1 min-w-0 min-h-9 max-h-32 resize-none py-1.5 [field-sizing:content]"
                />

                {/* Schedule Button */}
                <div className="relative">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!messageInput.trim()}
                    onClick={() => { setShowSchedulePicker(!showSchedulePicker); setShowEmojiPicker(false); setShowAttachMenu(false); }}
                    className="text-muted-foreground hover:text-foreground"
                    title="Schedule message"
                  >
                    <Clock className="w-5 h-5" aria-hidden="true" />
                  </Button>
                  {showSchedulePicker && (
                    <div className="absolute bottom-12 right-0 bg-card border border-border rounded-2xl shadow-xl z-20 p-4 w-72">
                      <h4 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
                        <Clock className="w-4 h-4 text-primary" aria-hidden="true" />
                        Schedule Message
                      </h4>
                      <input
                        type="datetime-local"
                        value={scheduleDateTime}
                        onChange={e => setScheduleDateTime(e.target.value)}
                        min={new Date(Date.now() + 60000).toISOString().slice(0, 16)}
                        className="w-full px-3 py-2 rounded-lg border border-border bg-secondary/30 text-sm text-foreground mb-3 focus:ring-2 focus:ring-emerald-500 focus:border-transparent"
                      />
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          disabled={!scheduleDateTime || scheduling}
                          onClick={handleScheduleMessage}
                          className="flex-1 bg-primary hover:bg-primary/90 text-primary-foreground text-xs"
                        >
                          {scheduling ? 'Scheduling...' : '⏰ Schedule'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => { setShowSchedulePicker(false); setScheduleDateTime(''); }}
                          className="text-xs"
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Send Button */}
                <Button
                  onClick={handleSend}
                  disabled={!messageInput.trim() || sending}
                  className="bg-primary hover:bg-primary/90 text-primary-foreground min-h-[44px] min-w-[44px] md:min-h-9 md:min-w-9"
                  size="sm"
                  aria-label="Send message"
                >
                  {sending
                    ? <Loader2 className="w-5 h-5 mw-spin" aria-hidden="true" />
                    : <Send className="w-5 h-5" aria-hidden="true" />}
                </Button>
              </div>
            </div>
            )}
          </>
        ) : (
          /* No Conversation Selected */
          <div className="flex-1 flex items-center justify-center bg-secondary/10">
            <div className="text-center">
              <div className="w-24 h-24 mx-auto mb-6 rounded-full bg-secondary/50 text-muted-foreground flex items-center justify-center">
                <MessageCircle className="w-12 h-12" aria-hidden="true" />
              </div>
              <h3 className="text-xl font-semibold text-foreground mb-2">MultiWA Chat</h3>
              <p className="text-muted-foreground max-w-sm mx-auto">
                Select a conversation from the sidebar to view messages and start chatting
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Contact Info Sidebar */}
      {showContactInfo && selectedConversation && (
        <div className="fixed inset-0 z-40 lg:relative lg:inset-auto lg:z-auto w-full lg:w-80 bg-card border-l border-border flex flex-col">
          {/* Header */}
          <div className="p-4 border-b border-border bg-secondary/30 flex items-center justify-between">
            <h3 className="font-semibold text-foreground">Contact Info</h3>
            <Button variant="ghost" size="sm" onClick={() => setShowContactInfo(false)} aria-label="Close contact info">
              <X className="w-4 h-4" aria-hidden="true" />
            </Button>
          </div>

          {/* Profile Card */}
          <div className="p-6 text-center border-b border-border">
            <Avatar className="w-20 h-20 mx-auto mb-3">
              <AvatarImage src={(selectedConversation as any).avatar} />
              <AvatarFallback className="bg-primary/20 text-primary text-2xl border border-primary/30">
                {getInitials(getDisplayName(selectedConversation))}
              </AvatarFallback>
            </Avatar>
            <h4 className="font-semibold text-lg text-foreground">
              {getDisplayName(selectedConversation)}
            </h4>
            <p className="text-sm text-muted-foreground mt-1">
              {formatPhone(selectedConversation.jid || '')}
            </p>
            <Badge className="mt-2" variant="outline">
              {selectedConversation.type === 'group' ? (<><Users className='w-3.5 h-3.5 inline mr-1' />Group</>) : (<><User className='w-3.5 h-3.5 inline mr-1' />Personal</>)}
            </Badge>
          </div>

          {/* Details */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {/* Keyed by the number: another chat's never shows this one's customer. */}
            {customerPhone && (
              <CustomerPanel key={customerPhone} phone={customerPhone} profileId={selectedConversation.profileId} />
            )}

            {/* Phone */}
            <div className="bg-secondary/30 rounded-xl p-3">
              <p className="text-xs text-muted-foreground mb-1 flex items-center gap-1.5"><Smartphone className="w-3 h-3" /> Phone</p>
              <p className="text-sm font-medium text-foreground">
                {formatPhone(selectedConversation.jid || '')}
              </p>
            </div>

            {/* JID */}
            <div className="bg-secondary/30 rounded-xl p-3">
              <p className="text-xs text-muted-foreground mb-1 flex items-center gap-1.5"><LinkIcon className="w-3 h-3" /> WhatsApp ID</p>
              <p className="text-xs font-mono text-foreground break-all">
                {selectedConversation.jid}
              </p>
            </div>

            {/* Messages Count */}
            <div className="bg-secondary/30 rounded-xl p-3">
              <p className="text-xs text-muted-foreground mb-1 flex items-center gap-1.5"><MessageCircle className="w-3 h-3" /> Messages</p>
              <p className="text-sm font-medium text-foreground">
                {messages.length} messages in this conversation
              </p>
            </div>

            {/* First & Last Message */}
            {messages.length > 0 && (
              <div className="bg-secondary/30 rounded-xl p-3">
                <p className="text-xs text-muted-foreground mb-1">📅 Activity</p>
                <div className="space-y-1">
                  <p className="text-xs text-foreground">
                    <span className="text-muted-foreground">First: </span>
                    {formatDate(messages[0]?.timestamp)}
                  </p>
                  <p className="text-xs text-foreground">
                    <span className="text-muted-foreground">Last: </span>
                    {formatDate(messages[messages.length - 1]?.timestamp)}
                  </p>
                </div>
              </div>
            )}

            {/* Tags */}
            {(selectedConversation as any).contact?.tags?.length > 0 && (
              <div className="bg-secondary/30 rounded-xl p-3">
                <p className="text-xs text-muted-foreground mb-2">🏷️ Tags</p>
                <div className="flex flex-wrap gap-1">
                  {(selectedConversation as any).contact.tags.map((tag: string) => (
                    <Badge key={tag} variant="secondary" className="text-xs">{tag}</Badge>
                  ))}
                </div>
              </div>
            )}

            {/* Quick Actions */}
            <div className="pt-2 space-y-2">
              <Button
                variant="outline"
                className="w-full justify-start gap-2 text-sm"
                onClick={() => window.open(`/dashboard/contacts?phone=${encodeURIComponent(selectedConversation?.jid?.split('@')[0] || '')}`, '_self')}
              >
                View in Contacts
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* A photo, large, over the chat: Esc, the close button or a click outside closes it. */}
      <Dialog open={!!viewer} onOpenChange={(open) => { if (!open) setViewer(null); }}>
        {viewer && (
          <DialogContent
            className="w-max min-w-[min(92vw,20rem)] max-w-[92vw] gap-0 overflow-hidden p-0"
            {...(viewer.caption ? {} : { 'aria-describedby': undefined })}
          >
            <div className="flex items-center gap-3 border-b px-4 py-2 pr-12">
              <DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium">{viewer.title}</DialogTitle>
              <Button variant="ghost" size="sm" className="gap-2" onClick={() => downloadMedia(viewer.url)}>
                <Download className="h-4 w-4" aria-hidden="true" />
                Download
              </Button>
            </div>
            <MediaOf url={viewer.url} kind="image" icon="📷" label="Photo" content={{}}>
              {(src) => <img src={src} alt={viewer.caption || 'Photo'} className="mx-auto block max-h-[78vh] max-w-full bg-muted object-contain" />}
            </MediaOf>
            {viewer.caption && (
              <DialogDescription className="border-t px-4 py-3 text-sm text-foreground">{viewer.caption}</DialogDescription>
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
