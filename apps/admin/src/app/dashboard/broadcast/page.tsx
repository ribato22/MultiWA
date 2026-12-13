// MultiWA Admin - Broadcast Management
// apps/admin/src/app/dashboard/broadcast/page.tsx

'use client';

import { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import {
  Plus,
  X,
  Send,
  Users,
  User,
  Pencil,
  FileText,
  RotateCw,
  Pause,
  Play,
  Ban,
  Trash2,
  Lightbulb,
  AlertTriangle,
  CheckCircle2,
  Megaphone,
  Mail,
  Calendar,
  CalendarClock,
  BarChart3,
  Tag,
  BookUser,
  Image as ImageIcon,
  Video,
  Music,
  MessageSquare,
  type LucideIcon,
} from 'lucide-react';
import { api, Contact, Profile } from '@/lib/api';
import { canConfigure, currentUser } from '@/lib/current-user';
import { formatRelative, formatFull, formatDateTime } from '@/lib/datetime';
import TemplatePicker from '@/components/templates/TemplatePicker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { useToast } from '@/hooks/use-toast';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface Broadcast {
  id: string;
  profileId: string;
  name: string;
  status: 'draft' | 'scheduled' | 'running' | 'paused' | 'completed' | 'failed';
  message?: any;
  recipients?: any;
  stats?: any;
  recipientCount?: number;
  sentCount?: number;
  failedCount?: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  scheduledAt?: string;
  settings?: any;
  /** Set when the send gate paused it (a daily limit, or the cold circuit): why, and when it goes on by itself. */
  pauseReason?: string | null;
  resumeAt?: string | null;
}

/** Why the send gate paused a broadcast, by the gate's code. */
const HELD_BY: Record<string, string> = {
  DAILY_LIMIT_REACHED: 'daily limit reached',
  COLD_DAILY_LIMIT_REACHED: 'daily limit for new chats reached',
  COLD_CIRCUIT_OPEN: 'new chats held after failed deliveries',
};

interface GroupItem {
  id: string;
  name: string;
  jid?: string;
  participantCount?: number;
}

type RecipientTab = 'manual' | 'contacts' | 'groups' | 'tags' | 'all';

/** A datetime-local value for a moment: its minute on the browser's clock. */
const localMinute = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
type MessageType = 'text' | 'image' | 'video' | 'audio' | 'document';

const MESSAGE_TYPES: { value: MessageType; label: string; Icon: LucideIcon }[] = [
  { value: 'text',     label: 'Text',     Icon: MessageSquare },
  { value: 'image',    label: 'Image',    Icon: ImageIcon },
  { value: 'video',    label: 'Video',    Icon: Video },
  { value: 'audio',    label: 'Audio',    Icon: Music },
  { value: 'document', label: 'Document', Icon: FileText },
];

const MEDIA_ICON_MAP: Record<MessageType, LucideIcon> = {
  text: MessageSquare,
  image: ImageIcon,
  video: Video,
  audio: Music,
  document: FileText,
};

export default function BroadcastPage() {
  const { toast } = useToast();
  // Broadcasts are an owner's or admin's to create, send and delete; everyone sees them.
  const [admin] = useState(() => canConfigure(currentUser()?.role));
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const numberName = (id: string) => {
    const p = profiles.find((x) => x.id === id);
    return p ? p.displayName || p.name || p.phone || 'Unnamed' : 'A deleted number';
  };
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [sending, setSending] = useState(false);
  
  // New broadcast form
  const [newBroadcast, setNewBroadcast] = useState({
    name: '',
    profileId: '',
    message: '',
    recipients: '',
  });

  // Media support
  const [messageType, setMessageType] = useState<MessageType>('text');
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaPreview, setMediaPreview] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);

  // Contact & Group picker
  const [recipientTab, setRecipientTab] = useState<RecipientTab>('manual');
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [selectedContacts, setSelectedContacts] = useState<Set<string>>(new Set());
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set());
  const [contactSearch, setContactSearch] = useState('');
  const [groupSearch, setGroupSearch] = useState('');
  const [loadingRecipients, setLoadingRecipients] = useState(false);
  // Every contact of the profile (the picker holds at most its 1000 most recently updated), its tags, and the ones chosen.
  const [contactTotal, setContactTotal] = useState(0);
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([]);
  const [selectedTags, setSelectedTags] = useState<Set<string>>(new Set());
  // How many contacts carry any chosen tag, as the server counts them; null until it answers.
  const [taggedCount, setTaggedCount] = useState<number | null>(null);
  // Send now, or at a time in the browser's time zone (a datetime-local value).
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [sendAt, setSendAt] = useState('');

  // Template picker
  const [showTemplatePicker, setShowTemplatePicker] = useState(false);

  const handleTemplateSelect = (template: any, processedContent: string) => {
    setNewBroadcast(prev => ({ ...prev, message: processedContent }));
    setMessageType('text');
    setShowTemplatePicker(false);
    toast({ title: `Template "${template.name}" applied` });
  };

  // A request to the API as the signed-in user. A POST without a body sends no Content-Type: the API refuses an empty
  // JSON body.
  const apiFetch = (path: string, init: RequestInit = {}) =>
    fetch(`/api/v1${path}`, {
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${localStorage.getItem('accessToken')}`,
      },
    });

  // The server sends a broadcast, a few seconds between messages, and goes on after this page is closed; pause,
  // resume and cancel are its too. The answer is the server's, or null once a failure has been shown.
  const onServer = async (id: string, action: 'start' | 'pause' | 'resume' | 'cancel') => {
    const res = await apiFetch(`/broadcast/${id}/${action}`, { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body as { recipientCount?: number };
    toast({ title: `Could not ${action} the broadcast`, description: body.message, variant: 'destructive' });
    return null;
  };

  const startedToast = (count: number) =>
    toast({
      title: `Sending to ${count.toLocaleString()} recipient${count === 1 ? '' : 's'}`,
      description: 'The server sends them a few seconds apart, and goes on if you close this page.',
    });

  // The broadcasts of every number, newest first. If one number's list fails, the list stays as it is.
  const fetchBroadcasts = useCallback(async (numbers = profiles) => {
    if (numbers.length === 0) return;
    try {
      const lists = await Promise.all(numbers.map(async (p) => {
        const res = await apiFetch(`/broadcast?profileId=${p.id}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return (Array.isArray(data) ? data : (data.data || [])) as Broadcast[];
      }));
      setBroadcasts(lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch {
      // Keep the list as it is
    }
  }, [profiles]);

  useEffect(() => {
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);

  // While one is sending, its counts move on the server: the list is read again every 5 seconds.
  const sendingNow = broadcasts.some((b) => b.status === 'running');
  useEffect(() => {
    if (!sendingNow) return;
    const timer = setInterval(() => fetchBroadcasts(), 5000);
    return () => clearInterval(timer);
  }, [sendingNow, fetchBroadcasts]);

  // Fetch contacts/groups when profile changes
  useEffect(() => {
    if (newBroadcast.profileId) {
      fetchContactsAndGroups(newBroadcast.profileId);
    }
  }, [newBroadcast.profileId]);

  const fetchData = async () => {
    try {
      const profilesRes = await api.getProfiles();
      if (profilesRes.data) {
        const allProfiles = Array.isArray(profilesRes.data) ? profilesRes.data : [];
        setProfiles(allProfiles);
        if (allProfiles.length > 0) {
          setNewBroadcast(prev => ({ ...prev, profileId: allProfiles[0].id }));
          await fetchBroadcasts(allProfiles);
        }
      }
    } catch (error) {
      console.error('Failed to fetch data:', error);
    } finally {
      setLoading(false);
    }
  };

  const fetchContactsAndGroups = async (profileId: string) => {
    setLoadingRecipients(true);
    setSelectedTags(new Set());
    const token = localStorage.getItem('accessToken');
    try {
      // Fetch contacts
      const contactsRes = await fetch(`/api/v1/contacts?profileId=${profileId}&limit=1000`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (contactsRes.ok) {
        const data = await contactsRes.json();
        const contactsList = Array.isArray(data) ? data : (data.contacts || data.data || []);
        setContacts(contactsList);
        setContactTotal(typeof data.total === 'number' ? data.total : contactsList.length);
      }

      // Fetch groups
      const groupsRes = await fetch(`/api/v1/groups/profile/${profileId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (groupsRes.ok) {
        const data = await groupsRes.json();
        const groupsList = Array.isArray(data) ? data : (data.groups || data.data || []);
        setGroups(groupsList);
      }

      // Its tags, for a broadcast to every contact with one of them
      const tagsRes = await fetch(`/api/v1/contacts/tags?profileId=${profileId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (tagsRes.ok) {
        const data = await tagsRes.json();
        setTags(Array.isArray(data) ? data : []);
      }
    } catch (error) {
      console.error('Failed to fetch contacts/groups:', error);
    } finally {
      setLoadingRecipients(false);
    }
  };

  const toggleContact = (contact: Contact) => {
    const jid = contact.phone ? (contact.phone.replace(/\D/g, '') + '@s.whatsapp.net') : contact.id;
    setSelectedContacts(prev => {
      const next = new Set(prev);
      if (next.has(jid)) next.delete(jid);
      else next.add(jid);
      return next;
    });
  };

  const toggleGroup = (group: GroupItem) => {
    const jid = group.jid || group.id;
    setSelectedGroups(prev => {
      const next = new Set(prev);
      if (next.has(jid)) next.delete(jid);
      else next.add(jid);
      return next;
    });
  };

  const selectAllContacts = () => {
    const filtered = filteredContacts;
    const allSelected = filtered.every(c => {
      const jid = c.phone ? (c.phone.replace(/\D/g, '') + '@s.whatsapp.net') : c.id;
      return selectedContacts.has(jid);
    });
    if (allSelected) {
      setSelectedContacts(new Set());
    } else {
      const all = new Set(filtered.map(c => c.phone ? (c.phone.replace(/\D/g, '') + '@s.whatsapp.net') : c.id));
      setSelectedContacts(all);
    }
  };

  const toggleTag = (tag: string) => {
    setSelectedTags(prev => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };

  useEffect(() => {
    setTaggedCount(null);
    if (selectedTags.size === 0 || !newBroadcast.profileId) return;
    let current = true;
    const query = new URLSearchParams({ profileId: newBroadcast.profileId, limit: '1' });
    for (const tag of selectedTags) query.append('tags', tag);
    fetch(`/api/v1/contacts?${query}`, { headers: { Authorization: `Bearer ${localStorage.getItem('accessToken')}` } })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (current && typeof data?.total === 'number') setTaggedCount(data.total); })
      .catch(() => undefined);
    return () => { current = false; };
  }, [selectedTags, newBroadcast.profileId]);

  const selectAllGroups = () => {
    const filtered = filteredGroups;
    const allSelected = filtered.every(g => selectedGroups.has(g.jid || g.id));
    if (allSelected) {
      setSelectedGroups(new Set());
    } else {
      const all = new Set(filtered.map(g => g.jid || g.id));
      setSelectedGroups(all);
    }
  };

  const getTotalRecipientCount = (): number | null => {
    if (recipientTab === 'manual') return newBroadcast.recipients.split('\n').filter(r => r.trim()).length;
    if (recipientTab === 'tags') return selectedTags.size === 0 ? 0 : taggedCount;
    if (recipientTab === 'all') return contactTotal;
    return selectedContacts.size + selectedGroups.size;
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setMediaFile(file);
    // Generate preview for images
    if (file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = (ev) => setMediaPreview(ev.target?.result as string);
      reader.readAsDataURL(file);
    } else {
      setMediaPreview(null);
    }
  };

  const clearMedia = () => {
    setMediaFile(null);
    setMediaPreview(null);
  };

  const handleCreateBroadcast = async () => {
    if (!newBroadcast.name || !newBroadcast.profileId) {
      toast({ title: 'Please fill all required fields', variant: 'destructive' });
      return;
    }

    if (messageType === 'text' && !newBroadcast.message) {
      toast({ title: 'Please enter a message', variant: 'destructive' });
      return;
    }

    if (messageType !== 'text' && !mediaFile) {
      toast({ title: 'Please select a media file', variant: 'destructive' });
      return;
    }

    // Who it goes to: typed numbers or picked contacts and groups, every contact with a chosen tag, or every contact.
    // The server reads the tags and "all" when the broadcast starts.
    let audience: { type: 'contacts' | 'tags' | 'all'; value: string[] };
    if (recipientTab === 'tags') {
      if (selectedTags.size === 0) {
        toast({ title: 'Please choose at least one tag', variant: 'destructive' });
        return;
      }
      audience = { type: 'tags', value: [...selectedTags] };
    } else if (recipientTab === 'all') {
      if (contactTotal === 0) {
        toast({ title: 'This number has no contacts yet', variant: 'destructive' });
        return;
      }
      audience = { type: 'all', value: [] };
    } else {
      let recipients: string[] = [];
      if (recipientTab === 'manual') {
        if (!newBroadcast.recipients.trim()) {
          toast({ title: 'Please add recipients', variant: 'destructive' });
          return;
        }
        recipients = newBroadcast.recipients
          .split('\n')
          .map(r => r.trim())
          .filter(r => r.length > 0)
          // A number goes as typed: the server reads a local 0 as its default country code.
          .map(r => r.replace(/[\s-]/g, ''));
      } else {
        recipients = [...selectedContacts, ...selectedGroups];
      }
      if (recipients.length === 0) {
        toast({ title: 'Please select at least one recipient', variant: 'destructive' });
        return;
      }
      audience = { type: 'contacts', value: recipients };
    }

    // A time in the browser's time zone, sent as an instant.
    let scheduledAt: string | null = null;
    if (when === 'later') {
      const at = new Date(sendAt);
      if (!sendAt || Number.isNaN(at.getTime()) || at <= new Date()) {
        toast({ title: 'Please choose a time in the future', variant: 'destructive' });
        return;
      }
      scheduledAt = at.toISOString();
    }

    setSending(true);
    try {
      const token = localStorage.getItem('accessToken');

      // Sent now, it needs the number connected; scheduled, at its time.
      if (!scheduledAt) try {
        const profileRes = await fetch(`/api/v1/profiles/${newBroadcast.profileId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (profileRes.ok) {
          const profileData = await profileRes.json();
          if (profileData.status !== 'connected') {
            toast({ 
              title: 'WhatsApp not connected',
              description: `Profile is ${profileData.status}. Please connect WhatsApp first from the Profiles page.`,
              variant: 'destructive' 
            });
            setSending(false);
            return;
          }
        }
      } catch { /* continue if check fails */ }

      let mediaUrl = '';
      let mimeType = '';
      let filename = '';

      // Upload media file first if needed (before creating broadcast record)
      if (messageType !== 'text' && mediaFile) {
        setUploadProgress('Uploading media...');

        const uploadRes = await api.uploadMedia(mediaFile);

        if (uploadRes.error || !uploadRes.data) {
          toast({ title: `Failed to upload media file: ${uploadRes.error || 'Unknown error'}`, variant: 'destructive' });
          setSending(false);
          setUploadProgress(null);
          return;
        }

        mediaUrl = uploadRes.data.url;
        mimeType = uploadRes.data.mimeType || mediaFile.type;
        filename = uploadRes.data.filename || mediaFile.name;
        setUploadProgress(null);
      }

      // Build complete message object with media URL
      const messageData: any = {
        type: messageType,
        text: newBroadcast.message || '',
      };
      if (mediaUrl) {
        messageData.url = mediaUrl;
        messageData.mimetype = mimeType;
        messageData.filename = filename;
      }

      // The broadcast, then the server sends it
      const createRes = await apiFetch('/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          profileId: newBroadcast.profileId,
          name: newBroadcast.name,
          message: messageData,
          recipients: audience,
        }),
      });
      if (!createRes.ok) {
        const body = await createRes.json().catch(() => ({}));
        toast({ title: 'Broadcast not created', description: body.message, variant: 'destructive' });
        return;
      }
      const created = await createRes.json();
      if (scheduledAt) {
        const scheduleRes = await apiFetch(`/broadcast/${created.id}/schedule`, {
          method: 'POST',
          body: JSON.stringify({ scheduledAt }),
        });
        if (!scheduleRes.ok) {
          // Kept as a draft, with its Send button
          const body = await scheduleRes.json().catch(() => ({}));
          toast({ title: 'Broadcast not scheduled', description: body.message, variant: 'destructive' });
          fetchBroadcasts();
          return;
        }
        toast({ title: 'Broadcast scheduled', description: `It starts ${formatDateTime(scheduledAt)}.` });
      } else {
        const started = await onServer(created.id, 'start');
        if (!started) {
          // Kept as a draft, with its Send button
          fetchBroadcasts();
          return;
        }
        startedToast(started.recipientCount ?? getTotalRecipientCount() ?? 0);
      }
      setNewBroadcast({ name: '', profileId: profiles[0]?.id || '', message: '', recipients: '' });
      setSelectedContacts(new Set());
      setSelectedGroups(new Set());
      setSelectedTags(new Set());
      setWhen('now');
      setSendAt('');
      setMessageType('text');
      clearMedia();
      setIsDialogOpen(false);
      fetchBroadcasts();
    } catch (error) {
      toast({ title: 'Failed to send broadcast', variant: 'destructive' });
    } finally {
      setSending(false);
      setUploadProgress(null);
    }
  };

  const getStatusBadge = (status: Broadcast['status']) => {
    const statusConfig: Record<string, { className: string; label: string }> = {
      draft:     { className: 'bg-secondary text-muted-foreground border border-border', label: 'Draft' },
      scheduled: { className: 'bg-sky-500/15 text-sky-300 border border-sky-500/30',     label: 'Scheduled' },
      running:   { className: 'bg-amber-500/15 text-amber-300 border border-amber-500/30', label: 'Sending' },
      paused:    { className: 'bg-orange-500/15 text-orange-300 border border-orange-500/30', label: 'Paused' },
      completed: { className: 'bg-primary/15 text-primary border border-primary/30',     label: 'Completed' },
      failed:    { className: 'bg-destructive/15 text-destructive border border-destructive/30', label: 'Failed' },
    };
    const config = statusConfig[status] || statusConfig.draft;
    return <Badge className={config.className} variant="secondary">{config.label}</Badge>;
  };

  const filteredContacts = contacts.filter(c =>
    (c.name || '').toLowerCase().includes(contactSearch.toLowerCase()) ||
    (c.phone || '').includes(contactSearch)
  );

  const filteredGroups = groups.filter(g =>
    (g.name || '').toLowerCase().includes(groupSearch.toLowerCase())
  );

  const recipientTotal = getTotalRecipientCount();

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <Skeleton className="h-8 w-40 mb-2" />
            <Skeleton className="h-4 w-64" />
          </div>
          <Skeleton className="h-10 w-32" />
        </div>
        <div className="grid gap-4">
          {[1, 2, 3].map(i => (
            <Skeleton key={i} className="h-24 rounded-2xl" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <>
    <div className="space-y-6 animate-fade-in">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Broadcast</h1>
          <p className="text-muted-foreground mt-1">
            Send bulk messages to multiple contacts
          </p>
        </div>
        {admin && (
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button className="gap-2 cursor-pointer" disabled={profiles.length === 0}>
              <Plus className="w-5 h-5" aria-hidden="true" />
              New Broadcast
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Create Broadcast</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="name">Campaign Name *</Label>
                <Input
                  id="name"
                  value={newBroadcast.name}
                  onChange={e => setNewBroadcast(prev => ({ ...prev, name: e.target.value }))}
                  placeholder="e.g., New Year Promotion"
                />
              </div>
              
              <div className="space-y-2">
                <Label htmlFor="profile">From Profile *</Label>
                <Select
                  value={newBroadcast.profileId}
                  onValueChange={value => setNewBroadcast(prev => ({ ...prev, profileId: value }))}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select profile" />
                  </SelectTrigger>
                  <SelectContent>
                    {profiles.map(profile => (
                      <SelectItem key={profile.id} value={profile.id}>
                        {profile.displayName || profile.name || 'Unnamed'} ({profile.phone || 'No phone'})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Message Type Selector */}
              <div className="space-y-2">
                <Label>Message Type</Label>
                <div className="flex flex-wrap gap-1 p-1 bg-secondary/50 rounded-lg" role="tablist" aria-label="Message type">
                  {MESSAGE_TYPES.map(mt => {
                    const Icon = mt.Icon;
                    const active = messageType === mt.value;
                    return (
                      <button
                        key={mt.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => { setMessageType(mt.value); if (mt.value === 'text') clearMedia(); }}
                        className={`flex-1 whitespace-nowrap inline-flex items-center justify-center gap-1.5 text-sm py-2 px-2 rounded-md transition-colors font-medium cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary/50 ${
                          active
                            ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{mt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Media Upload (shown for non-text types) */}
              {messageType !== 'text' && (() => {
                const MediaIcon = MEDIA_ICON_MAP[messageType];
                return (
                  <div className="space-y-2">
                    <Label>Media File *</Label>
                    {!mediaFile ? (
                      <label className="flex flex-col items-center justify-center w-full h-28 border-2 border-dashed border-border rounded-xl cursor-pointer hover:border-primary/50 hover:bg-secondary/30 transition-colors focus-within:border-primary/60">
                        <div className="flex flex-col items-center text-muted-foreground">
                          <MediaIcon className="w-6 h-6 mb-1" aria-hidden="true" />
                          <span className="text-sm">Click to select {messageType} file</span>
                          <span className="text-xs mt-1">
                            {messageType === 'image' && 'JPG, PNG, GIF, WebP (max 5MB)'}
                            {messageType === 'video' && 'MP4, WebM (max 16MB)'}
                            {messageType === 'audio' && 'MP3, OGG, WAV (max 5MB)'}
                            {messageType === 'document' && 'PDF, DOC, XLS, PPT, TXT, ZIP (max 10MB)'}
                          </span>
                        </div>
                        <input
                          type="file"
                          className="hidden"
                          accept={
                            messageType === 'image' ? 'image/*' :
                            messageType === 'video' ? 'video/*' :
                            messageType === 'audio' ? 'audio/*' :
                            '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.zip'
                          }
                          onChange={handleFileChange}
                        />
                      </label>
                    ) : (
                      <div className="flex items-center gap-3 p-3 bg-secondary/40 border border-border/60 rounded-xl">
                        {mediaPreview ? (
                          <img src={mediaPreview} alt={`Preview of ${mediaFile.name}`} className="w-16 h-16 object-cover rounded-lg" />
                        ) : (
                          <div className="w-16 h-16 bg-secondary rounded-lg flex items-center justify-center text-muted-foreground">
                            <MediaIcon className="w-7 h-7" aria-hidden="true" />
                          </div>
                        )}
                        <div className="flex-1 min-w-0 overflow-hidden">
                          <p className="text-sm font-medium text-foreground truncate max-w-[340px]" title={mediaFile.name}>{mediaFile.name}</p>
                          <p className="text-xs text-muted-foreground">{(mediaFile.size / 1024 / 1024).toFixed(2)} MB</p>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={clearMedia}
                          className="text-destructive hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                          aria-label="Remove file"
                        >
                          <X className="w-4 h-4" aria-hidden="true" />
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Message / Caption */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="message">{messageType === 'text' ? 'Message *' : `Caption${messageType === 'audio' ? ' (not supported)' : ' (optional)'}`}</Label>
                  {messageType === 'text' && newBroadcast.profileId && (
                    <button
                      type="button"
                      onClick={() => setShowTemplatePicker(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-medium bg-sky-500/15 text-sky-300 hover:bg-sky-500/25 transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500/50"
                    >
                      <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                      Use Template
                    </button>
                  )}
                </div>
                <Textarea
                  id="message"
                  value={newBroadcast.message}
                  onChange={e => setNewBroadcast(prev => ({ ...prev, message: e.target.value }))}
                  placeholder={messageType === 'text' ? 'Your broadcast message...' : 'Add a caption to your media...'}
                  rows={messageType === 'text' ? 4 : 2}
                  disabled={messageType === 'audio'}
                />
                <p className="text-xs text-muted-foreground">
                  {newBroadcast.message.length} characters
                </p>
              </div>

              {/* Recipients Section with Tabs */}
              <div className="space-y-3">
                <Label>Recipients *</Label>
                <div className="flex flex-wrap gap-1 p-1 bg-secondary/50 rounded-lg" role="tablist" aria-label="Recipient source">
                  {(['manual', 'contacts', 'groups', 'tags', 'all'] as RecipientTab[]).map(tab => {
                    const active = recipientTab === tab;
                    return (
                      <button
                        key={tab}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setRecipientTab(tab)}
                        className={`flex-1 whitespace-nowrap inline-flex items-center justify-center gap-1.5 text-sm py-2 px-3 rounded-md transition-colors font-medium cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary/50 ${
                          active
                            ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {tab === 'manual' && (<><Pencil className="w-3.5 h-3.5" aria-hidden="true" /> Manual</>)}
                        {tab === 'contacts' && (<><User className="w-3.5 h-3.5" aria-hidden="true" /> Contacts{contactTotal > 0 ? ` (${contactTotal.toLocaleString()})` : ''}</>)}
                        {tab === 'groups' && (<><Users className="w-3.5 h-3.5" aria-hidden="true" /> Groups{groups.length > 0 ? ` (${groups.length})` : ''}</>)}
                        {tab === 'tags' && (<><Tag className="w-3.5 h-3.5" aria-hidden="true" /> Tags</>)}
                        {tab === 'all' && (<><BookUser className="w-3.5 h-3.5" aria-hidden="true" /> All contacts</>)}
                      </button>
                    );
                  })}
                </div>

                {/* Manual Tab */}
                {recipientTab === 'manual' && (
                  <div className="space-y-2">
                    <Textarea
                      id="recipients"
                      aria-label="Phone numbers, one per line"
                      value={newBroadcast.recipients}
                      onChange={e => setNewBroadcast(prev => ({ ...prev, recipients: e.target.value }))}
                      placeholder={"628123456789\n628987654321\n..."}
                      rows={4}
                      className="font-mono text-sm"
                    />
                    <p className="text-xs text-muted-foreground">
                      {newBroadcast.recipients.split('\n').filter(r => r.trim()).length} recipients • One phone number per line
                    </p>
                  </div>
                )}

                {/* Contacts Tab */}
                {recipientTab === 'contacts' && (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <Input
                        placeholder="Search contacts..."
                        value={contactSearch}
                        onChange={e => setContactSearch(e.target.value)}
                        className="flex-1"
                      />
                      <Button variant="outline" size="sm" onClick={selectAllContacts}>
                        {filteredContacts.length > 0 && filteredContacts.every(c => {
                          const jid = c.phone ? (c.phone.replace(/\D/g, '') + '@s.whatsapp.net') : c.id;
                          return selectedContacts.has(jid);
                        }) ? 'Deselect All' : 'Select All'}
                      </Button>
                    </div>
                    {loadingRecipients ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">Loading contacts...</div>
                    ) : filteredContacts.length === 0 ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">
                        {contacts.length === 0 ? 'No contacts found. Sync contacts from WhatsApp first.' : 'No matching contacts'}
                      </div>
                    ) : (
                      <div className="max-h-48 overflow-y-auto rounded-lg border border-border divide-y divide-border">
                        {filteredContacts.map(contact => {
                          const jid = contact.phone ? (contact.phone.replace(/\D/g, '') + '@s.whatsapp.net') : contact.id;
                          const isSelected = selectedContacts.has(jid);
                          return (
                            <label
                              key={contact.id}
                              className={`flex items-center gap-3 p-3 cursor-pointer hover:bg-secondary/50 transition-colors ${isSelected ? 'bg-primary/5' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleContact(contact)}
                                className="rounded border-gray-300 w-4 h-4 accent-primary"
                              />
                              <div className="flex-1 min-w-0">
                                <div className="font-medium text-sm truncate">{contact.name || 'Unknown'}</div>
                                <div className="text-xs text-muted-foreground">{contact.phone || 'No phone'}</div>
                              </div>
                              {(contact.tags || []).length > 0 && (
                                <div className="flex gap-1">
                                  {(contact.tags || []).slice(0, 2).map(tag => (
                                    <Badge key={tag} variant="secondary" className="text-xs">{tag}</Badge>
                                  ))}
                                </div>
                              )}
                            </label>
                          );
                        })}
                      </div>
                    )}
                    {selectedContacts.size > 0 && (
                      <p className="inline-flex items-center gap-1.5 text-xs text-primary font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        {selectedContacts.size} contact{selectedContacts.size !== 1 ? 's' : ''} selected
                      </p>
                    )}
                    {contactTotal > contacts.length && (
                      <p className="text-xs text-muted-foreground">
                        This list holds the {contacts.length.toLocaleString()} most recently updated of {contactTotal.toLocaleString()} contacts.
                        To reach the others, use Tags or All contacts.
                      </p>
                    )}
                  </div>
                )}

                {/* Tags Tab */}
                {recipientTab === 'tags' && (
                  <div className="space-y-2">
                    {loadingRecipients ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">Loading tags...</div>
                    ) : tags.length === 0 ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">
                        No tags yet. Tag contacts on the <Link href="/dashboard/contacts" className="text-primary hover:underline">Contacts</Link> page.
                      </div>
                    ) : (
                      <div className="max-h-48 overflow-y-auto rounded-lg border border-border divide-y divide-border">
                        {tags.map(({ tag, count }) => {
                          const isSelected = selectedTags.has(tag);
                          return (
                            <label
                              key={tag}
                              className={`flex items-center gap-3 p-3 cursor-pointer hover:bg-secondary/50 transition-colors ${isSelected ? 'bg-primary/5' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleTag(tag)}
                                className="rounded border-gray-300 w-4 h-4 accent-primary"
                              />
                              <span className="flex-1 min-w-0 font-medium text-sm truncate">{tag}</span>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {count.toLocaleString()} contact{count === 1 ? '' : 's'}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Every contact with any of the chosen tags, as they are when it starts.
                    </p>
                  </div>
                )}

                {/* All contacts Tab */}
                {recipientTab === 'all' && (
                  <p className="rounded-lg border border-border p-3 text-sm text-muted-foreground">
                    Every contact of this number, as they are when it starts: {contactTotal.toLocaleString()} now.
                  </p>
                )}

                {/* Groups Tab */}
                {recipientTab === 'groups' && (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <Input
                        placeholder="Search groups..."
                        value={groupSearch}
                        onChange={e => setGroupSearch(e.target.value)}
                        className="flex-1"
                      />
                      <Button variant="outline" size="sm" onClick={selectAllGroups}>
                        {filteredGroups.length > 0 && filteredGroups.every(g => selectedGroups.has(g.jid || g.id))
                          ? 'Deselect All' : 'Select All'}
                      </Button>
                    </div>
                    {loadingRecipients ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">Loading groups...</div>
                    ) : filteredGroups.length === 0 ? (
                      <div className="py-8 text-center text-sm text-muted-foreground">
                        {groups.length === 0 ? 'No groups found. Make sure the profile is connected.' : 'No matching groups'}
                      </div>
                    ) : (
                      <div className="max-h-48 overflow-y-auto rounded-lg border border-border divide-y divide-border">
                        {filteredGroups.map(group => {
                          const jid = group.jid || group.id;
                          const isSelected = selectedGroups.has(jid);
                          return (
                            <label
                              key={group.id}
                              className={`flex items-center gap-3 p-3 cursor-pointer hover:bg-secondary/50 transition-colors ${isSelected ? 'bg-primary/5' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleGroup(group)}
                                className="rounded border-gray-300 w-4 h-4 accent-primary"
                              />
                              <div className="flex-1 min-w-0">
                                <div className="font-medium text-sm truncate">{group.name || 'Unnamed Group'}</div>
                                <div className="text-xs text-muted-foreground">
                                  {group.participantCount ? `${group.participantCount} members` : 'Group'}
                                </div>
                              </div>
                              <Badge variant="outline" className="text-xs gap-1">
                                <Users className="w-3 h-3" aria-hidden="true" />
                                Group
                              </Badge>
                            </label>
                          );
                        })}
                      </div>
                    )}
                    {selectedGroups.size > 0 && (
                      <p className="inline-flex items-center gap-1.5 text-xs text-primary font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        {selectedGroups.size} group{selectedGroups.size !== 1 ? 's' : ''} selected
                      </p>
                    )}
                  </div>
                )}

                {/* Total count */}
                {!!recipientTotal && (
                  <div className="flex items-center gap-2 p-2 bg-primary/10 border border-primary/20 rounded-lg">
                    <Mail className="w-4 h-4 text-primary" aria-hidden="true" />
                    <span className="text-sm font-medium text-primary">
                      Total: {recipientTotal.toLocaleString()} recipient{recipientTotal !== 1 ? 's' : ''}
                    </span>
                  </div>
                )}
              </div>

              {/* When */}
              <div className="space-y-2">
                <Label>When</Label>
                <div className="flex gap-1 p-1 bg-secondary/50 rounded-lg" role="radiogroup" aria-label="When to send">
                  {(['now', 'later'] as const).map(option => {
                    const active = when === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setWhen(option)}
                        className={`flex-1 inline-flex items-center justify-center gap-1.5 text-sm py-2 px-3 rounded-md transition-colors font-medium cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary/50 ${
                          active
                            ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {option === 'now'
                          ? (<><Send className="w-3.5 h-3.5" aria-hidden="true" /> Send now</>)
                          : (<><CalendarClock className="w-3.5 h-3.5" aria-hidden="true" /> Schedule</>)}
                      </button>
                    );
                  })}
                </div>
                {when === 'later' && (
                  <div className="space-y-1">
                    <Input
                      type="datetime-local"
                      aria-label="Send at"
                      value={sendAt}
                      min={localMinute(new Date())}
                      onChange={e => setSendAt(e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      In your browser&apos;s time zone. The number has to be connected then.
                    </p>
                  </div>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsDialogOpen(false)} className="cursor-pointer">Cancel</Button>
              <Button onClick={handleCreateBroadcast} disabled={sending} className="gap-2 cursor-pointer">
                {when === 'later' ? <CalendarClock className="w-4 h-4" aria-hidden="true" /> : <Send className="w-4 h-4" aria-hidden="true" />}
                {sending
                  ? (uploadProgress || 'Sending...')
                  : `${when === 'later' ? 'Schedule for' : 'Send to'} ${recipientTotal === null ? '' : `${recipientTotal.toLocaleString()} `}recipient${recipientTotal === 1 ? '' : 's'}`}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        )}
      </div>

      {/* No connected profiles warning */}
      {profiles.length === 0 && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-2xl p-6">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-amber-400">
              <AlertTriangle className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h3 className="font-semibold text-amber-300">No Connected Profiles</h3>
              <p className="text-sm text-amber-200/80 mt-1">
                You need at least one connected WhatsApp profile to send broadcasts.
              </p>
              {admin && (
                <Button variant="outline" size="sm" className="mt-3 cursor-pointer" asChild>
                  <Link href="/dashboard/profiles/new">Connect Profile</Link>
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Stats */}
      {(() => {
        const totalBroadcasts = broadcasts.length;
        const totalSent = broadcasts.reduce((sum, b) => sum + ((b.stats as any)?.sent || b.sentCount || 0), 0);
        const totalRecipients = broadcasts.reduce((sum, b) => sum + ((b.stats as any)?.total || (['tags', 'all'].includes((b.recipients as any)?.type) ? 0 : (b.recipients as any)?.value?.length) || b.recipientCount || 0), 0);
        const deliveryRate = totalRecipients > 0 ? Math.round((totalSent / totalRecipients) * 100) : 0;
        const scheduledCount = broadcasts.filter(b => b.status === 'scheduled').length;
        return (
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-card rounded-2xl p-5 border border-border">
          <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
            <BarChart3 className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="text-2xl font-bold text-foreground tabular-nums">{totalBroadcasts}</div>
          <div className="text-sm text-muted-foreground">Total Broadcasts</div>
        </div>
        <div className="bg-card rounded-2xl p-5 border border-border">
          <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg bg-violet-500/15 text-violet-400">
            <Mail className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="text-2xl font-bold text-foreground tabular-nums">{totalSent}</div>
          <div className="text-sm text-muted-foreground">Messages Sent</div>
        </div>
        <div className="bg-card rounded-2xl p-5 border border-border">
          <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <CheckCircle2 className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="text-2xl font-bold text-primary tabular-nums">{deliveryRate}%</div>
          <div className="text-sm text-muted-foreground">Delivery Rate</div>
        </div>
        <div className="bg-card rounded-2xl p-5 border border-border">
          <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
            <Calendar className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="text-2xl font-bold text-foreground tabular-nums">{scheduledCount}</div>
          <div className="text-sm text-muted-foreground">Scheduled</div>
        </div>
      </div>
        );
      })()}

      {/* Recent Broadcasts */}
      <div className="bg-card rounded-2xl border border-border overflow-hidden">
        <div className="p-4 border-b border-border">
          <h2 className="font-semibold text-foreground">Recent Broadcasts</h2>
        </div>
        {broadcasts.length === 0 ? (
          <div className="p-12 text-center">
            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <Megaphone className="w-8 h-8" aria-hidden="true" />
            </div>
            <h3 className="text-lg font-semibold text-foreground mb-2">No broadcasts yet</h3>
            <p className="text-muted-foreground mb-4">
              Create your first broadcast to reach multiple contacts at once
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {broadcasts.map(broadcast => {
              const stats = (broadcast.stats as any) || {};
              const audience = (broadcast.recipients as any) || {};
              const recipientList: string[] = audience.value || [];
              // Tags and "all" are read when it starts; until then (or until it is scheduled) there is no count.
              const recipientCount = broadcast.recipientCount || stats.total || (['tags', 'all'].includes(audience.type) ? 0 : recipientList.length);
              const countText = `${recipientCount.toLocaleString()} recipient${recipientCount === 1 ? '' : 's'}`;
              const audienceText =
                audience.type === 'tags' ? `Tagged ${recipientList.join(', ')}${recipientCount ? ` · ${countText}` : ''}`
                : audience.type === 'all' ? `All contacts${recipientCount ? ` · ${countText}` : ''}`
                : countText;
              const sentCount = broadcast.sentCount || stats.sent || 0;
              const failedCount = broadcast.failedCount || stats.failed || 0;

              const handleSendExisting = async () => {
                const broadcastRecipients = (broadcast.recipients as any)?.value || [];
                const broadcastMessage = (broadcast.message as any);
                
                if (audience.type !== 'all' && broadcastRecipients.length === 0) {
                  toast({ title: 'No recipients found in this broadcast', variant: 'destructive' });
                  return;
                }

                // Validate message content
                const msgType = broadcastMessage?.type || 'text';
                if (msgType !== 'text' && !broadcastMessage?.url) {
                  toast({ 
                    title: 'Cannot send: media URL missing', 
                    description: 'This broadcast has no media file stored. Please create a new broadcast with the media attached.',
                    variant: 'destructive' 
                  });
                  return;
                }
                if (msgType === 'text' && !broadcastMessage?.text) {
                  toast({ title: 'Cannot send: message text is empty', variant: 'destructive' });
                  return;
                }

                setSending(true);
                try {
                  // First check if profile is connected
                  const profileRes = await apiFetch(`/profiles/${broadcast.profileId}`);
                  if (profileRes.ok) {
                    const profileData = await profileRes.json();
                    if (profileData.status !== 'connected') {
                      toast({ 
                        title: 'WhatsApp not connected',
                        description: `Profile "${profileData.displayName || 'Unknown'}" is ${profileData.status}. Please connect WhatsApp first from the Profiles page.`,
                        variant: 'destructive' 
                      });
                      setSending(false);
                      return;
                    }
                  }

                  // A finished broadcast is not sent again: a copy of it is, as a new broadcast.
                  let id = broadcast.id;
                  if (broadcast.status !== 'draft') {
                    const copyRes = await apiFetch('/broadcast', {
                      method: 'POST',
                      body: JSON.stringify({
                        profileId: broadcast.profileId,
                        name: broadcast.name,
                        message: broadcast.message,
                        recipients: broadcast.recipients,
                        ...(broadcast.settings ? { settings: broadcast.settings } : {}),
                      }),
                    });
                    if (!copyRes.ok) {
                      const body = await copyRes.json().catch(() => ({}));
                      toast({ title: 'Broadcast not copied', description: body.message, variant: 'destructive' });
                      return;
                    }
                    id = (await copyRes.json()).id;
                  }
                  const started = await onServer(id, 'start');
                  if (started) startedToast(started.recipientCount ?? broadcastRecipients.length);
                  fetchBroadcasts();
                } catch (err) {
                  toast({ title: 'Broadcast sending failed', variant: 'destructive' });
                } finally {
                  setSending(false);
                }
              };

              const handleDelete = async () => {
                const token = localStorage.getItem('accessToken');
                try {
                  await fetch(`/api/v1/broadcast/${broadcast.id}`, {
                    method: 'DELETE',
                    headers: { Authorization: `Bearer ${token}` },
                  });
                  toast({ title: 'Broadcast deleted' });
                  fetchData();
                } catch {
                  toast({ title: 'Failed to delete broadcast', variant: 'destructive' });
                }
              };

              return (
              <div key={broadcast.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-secondary/30 transition-colors group">
                <div className="min-w-0">
                  <div className="font-medium text-foreground truncate">{broadcast.name}</div>
                  <div className="text-sm text-muted-foreground">
                    {audienceText}
                    {broadcast.status === 'scheduled' && broadcast.scheduledAt && (
                      <> · <span title={formatFull(broadcast.scheduledAt)}>starts {formatDateTime(broadcast.scheduledAt)}</span></>
                    )}
                    {broadcast.status === 'paused' && broadcast.resumeAt && (
                      <> · <span title={formatFull(broadcast.resumeAt)}>{HELD_BY[broadcast.pauseReason ?? ''] ?? 'held by the send gate'}, goes on {formatDateTime(broadcast.resumeAt)}</span></>
                    )}
                    {profiles.length > 1 && <> · {numberName(broadcast.profileId)}</>}
                    {' · '}<span title={formatFull(broadcast.createdAt)}>{formatRelative(broadcast.createdAt)}</span>
                  </div>
                </div>
                <div className="flex items-center gap-3 flex-shrink-0">
                  <div className="text-right text-sm tabular-nums">
                    <div className="text-primary">{sentCount} sent</div>
                    {failedCount > 0 && (
                      <div className="text-destructive">{failedCount} failed</div>
                    )}
                  </div>
                  {getStatusBadge(broadcast.status)}
                  {admin && broadcast.status === 'draft' && (
                    <Button
                      variant="default"
                      size="sm"
                      onClick={handleSendExisting}
                      disabled={sending}
                      className="gap-1.5 cursor-pointer"
                      aria-label="Send this broadcast now"
                    >
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                      Send
                    </Button>
                  )}
                  {admin && ['completed', 'failed'].includes(broadcast.status) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleSendExisting}
                      disabled={sending}
                      className="gap-1.5 cursor-pointer"
                      aria-label="Resend this broadcast"
                    >
                      <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                      Resend
                    </Button>
                  )}
                  {admin && broadcast.status === 'running' && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => { if (await onServer(broadcast.id, 'pause')) fetchBroadcasts(); }}
                      className="gap-1.5 cursor-pointer"
                      aria-label={`Pause broadcast ${broadcast.name}`}
                    >
                      <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                      Pause
                    </Button>
                  )}
                  {admin && broadcast.status === 'paused' && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => { if (await onServer(broadcast.id, 'resume')) fetchBroadcasts(); }}
                      className="gap-1.5 cursor-pointer"
                      aria-label={`Resume broadcast ${broadcast.name}`}
                    >
                      <Play className="w-3.5 h-3.5" aria-hidden="true" />
                      Resume
                    </Button>
                  )}
                  {admin && ['scheduled', 'running', 'paused'].includes(broadcast.status) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={async () => { if (await onServer(broadcast.id, 'cancel')) fetchBroadcasts(); }}
                      className="gap-1.5 text-destructive hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                      aria-label={`Cancel broadcast ${broadcast.name}`}
                    >
                      <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                      Cancel
                    </Button>
                  )}
                  {admin && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={handleDelete}
                      className="text-destructive hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                      aria-label={`Delete broadcast ${broadcast.name}`}
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </Button>
                  )}
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Tips */}
      <div className="bg-card rounded-2xl p-6 border border-border">
        <h3 className="flex items-center gap-2 font-semibold text-foreground mb-3">
          <Lightbulb className="w-4 h-4 text-primary" aria-hidden="true" />
          Broadcast Tips
        </h3>
        <ul className="space-y-2 text-sm text-muted-foreground">
          <li className="flex items-start gap-2">
            <span className="text-primary mt-0.5" aria-hidden="true">•</span>
            You can select recipients from your Contacts or Groups — no need to type numbers manually
          </li>
          <li className="flex items-start gap-2">
            <span className="text-primary mt-0.5" aria-hidden="true">•</span>
            Keep messages concise - shorter messages have higher engagement
          </li>
          <li className="flex items-start gap-2">
            <span className="text-primary mt-0.5" aria-hidden="true">•</span>
            The server sends a broadcast 3 to 10 seconds between messages, with a 30-second pause after every 50, and goes on if you close this page
          </li>
          <li className="flex items-start gap-2">
            <span className="text-primary mt-0.5" aria-hidden="true">•</span>
            Always comply with WhatsApp&apos;s messaging policies to avoid account restrictions
          </li>
        </ul>
      </div>
    </div>

      {/* Template Picker Modal */}
      {showTemplatePicker && newBroadcast.profileId && (
        <TemplatePicker
          profileId={newBroadcast.profileId}
          onSelect={handleTemplateSelect}
          onClose={() => setShowTemplatePicker(false)}
        />
      )}
    </>
  );
}
