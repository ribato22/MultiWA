// MultiWA Admin — Profile Detail (Session 2 Tier A redesign)
// Dark OLED design system, Lucide icons, accessible QR flow with step
// indicator, server-side phone-mismatch surfaced as an inline alert.
//
// Tokens reference: design-system/multiwa-admin/MASTER.md
// Per-page rules: design-system/multiwa-admin/pages/profile-detail.md
//
// apps/admin/src/app/dashboard/profiles/[id]/page.tsx

'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { io, Socket } from 'socket.io-client';
import { getSocketUrl } from '@/lib/socket';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { dayNumber, formatDateTime, formatFull, knowsTimeZone } from '@/lib/datetime';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import {
  ArrowLeft,
  ShieldCheck,
  ScanLine,
  Wifi,
  MessageCircle,
  PlugZap,
  RefreshCw,
  Trash2,
  AlertTriangle,
  Smartphone,
  Activity,
  Clock,
  Inbox,
  WifiOff,
  Loader2,
  Gauge,
  Save,
  Copy,
  Hash,
  X,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ProfileCallsSettings } from '@/components/calls/profile-calls-settings';
import { canConfigure, currentUser } from '@/lib/current-user';
import { api } from '@/lib/api';

// "628…, 628…" → ['628…', '628…'] for the quiet-profile alarm recipients. Only commas, semicolons and newlines
// separate: a number may hold spaces or dashes ("+62 812-3456-7890").
const splitRecipients = (s: string) => s.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);

interface Profile {
  id: string;
  displayName: string;
  phoneNumber: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  messageDelayMs?: number;
  messageDelayJitterMs?: number;
  dailyMessageLimit?: number | null;
  dailyMessageCount?: number;
  warmupEnabled?: boolean;
  settings?: { autoRejectCalls?: boolean; autoRejectCallMessage?: string; callReplyMessage?: string; quietAlarmHours?: number | null; quietAlarmNotify?: string[] };
  warmupStartPerDay?: number | null;
  warmupRampDays?: number | null;
  warmupStartedAt?: string | null;
  serviceWindowHours?: number;
  coldDailyLimit?: number | null;
  coldMessageCount?: number;
  coldCircuitState?: string;
  coldCircuitOpenedAt?: string | null;
  sessionData?: {
    jid?: string;
    name?: string;
    avatar?: string;
  };
}

type WireStatus = 'connected' | 'disconnected' | 'connecting' | 'error' | 'qr_ready' | string;

// Preset options for the delay/jitter selects. A stored value set via the API
// that isn't a preset is surfaced as a synthetic option so it stays visible and
// preservable rather than rendering a blank trigger.
const DELAY_PRESETS = [1500, 3000, 6000, 10000];
const JITTER_PRESETS = [0, 1500, 3000, 6000];

const fmtPhone = (raw: string | null | undefined): string => {
  if (!raw) return '—';
  const digits = raw.replace(/\D/g, '');
  // Group: 2 + 3-4 + 4 + remainder
  if (digits.length <= 4) return digits;
  if (digits.length <= 8) return `${digits.slice(0, 4)} ${digits.slice(4)}`;
  return `+${digits.slice(0, 2)} ${digits.slice(2, 6)} ${digits.slice(6, 10)} ${digits.slice(10)}`.trim();
};

function StatusBadge({ status }: { status: WireStatus }) {
  const s = (status || '').toLowerCase();
  let label = 'Disconnected';
  let bg = 'rgb(100 116 139 / 0.18)'; // slate-500/18
  let fg = 'rgb(148 163 184)'; // slate-400
  let border = 'rgb(100 116 139 / 0.35)';
  let pulse = false;

  if (s === 'connected') {
    label = 'Connected';
    bg = 'rgb(34 197 94 / 0.15)'; // green-500/15
    fg = 'rgb(74 222 128)'; // green-400
    border = 'rgb(34 197 94 / 0.35)';
  } else if (s === 'connecting' || s === 'qr_ready') {
    label = 'Connecting';
    bg = 'rgb(245 158 11 / 0.15)';
    fg = 'rgb(251 191 36)';
    border = 'rgb(245 158 11 / 0.35)';
    pulse = true;
  } else if (s === 'error') {
    label = 'Error';
    bg = 'rgb(239 68 68 / 0.15)';
    fg = 'rgb(248 113 113)';
    border = 'rgb(239 68 68 / 0.35)';
  }

  return (
    <span
      role="status"
      aria-label={`Profile status: ${label}`}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border"
      style={{ background: bg, color: fg, borderColor: border }}
    >
      <span
        aria-hidden
        className={pulse ? 'inline-block w-1.5 h-1.5 rounded-full' : 'inline-block w-1.5 h-1.5 rounded-full'}
        style={{
          background: fg,
          animation: pulse ? 'mw-spin 2s ease-in-out infinite' : undefined,
        }}
      />
      {label}
    </span>
  );
}

function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  const steps = [
    { n: 1, label: 'Authenticate', Icon: ShieldCheck },
    { n: 2, label: 'Scan QR', Icon: ScanLine },
    { n: 3, label: 'Online', Icon: Wifi },
  ];
  return (
    <ol className="flex items-center justify-center gap-2 text-xs">
      {steps.map(({ n, label, Icon }, i) => {
        const isActive = step === n;
        const isDone = step > n;
        const active = isActive || isDone;
        return (
          <li key={n} className="flex items-center gap-2">
            <div
              className="flex items-center gap-2 px-3 py-1.5 rounded-full border transition-colors"
              style={{
                background: active ? 'rgb(34 197 94 / 0.12)' : 'rgb(51 65 85 / 0.4)',
                borderColor: active ? 'rgb(34 197 94 / 0.4)' : 'rgb(51 65 85)',
                color: active ? 'rgb(74 222 128)' : 'rgb(148 163 184)',
              }}
            >
              <Icon className="w-3.5 h-3.5" />
              <span className="font-medium">
                {n}. {label}
              </span>
            </div>
            {i < steps.length - 1 && (
              <span
                aria-hidden
                className="block w-6 h-px"
                style={{ background: step > n ? 'rgb(34 197 94 / 0.5)' : 'rgb(51 65 85)' }}
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

export default function ProfileDetailPage() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { toast } = useToast();

  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [connectionAttempts, setConnectionAttempts] = useState(0);
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const accountIdRef = useRef<string | null>(null);

  // Sending-guardrail form state (delay + daily limit), prefilled from the profile.
  const [delayMs, setDelayMs] = useState<number>(1500);
  const [jitterMs, setJitterMs] = useState<number>(0);
  const [dailyLimit, setDailyLimit] = useState<string>(''); // '' means unlimited
  const [warmupEnabled, setWarmupEnabled] = useState(false);
  const [autoRejectCalls, setAutoRejectCalls] = useState(false);
  const [autoRejectCallMessage, setAutoRejectCallMessage] = useState('');
  const [callReplyMessage, setCallReplyMessage] = useState('');
  const [quietAlarmHours, setQuietAlarmHours] = useState('');
  const [quietAlarmNotify, setQuietAlarmNotify] = useState('');
  const [warmupStart, setWarmupStart] = useState<string>(''); // per-day start, string for number input
  const [warmupRampDays, setWarmupRampDays] = useState<string>('');
  const [coldDailyLimit, setColdDailyLimit] = useState<string>(''); // '' = fall back to default
  const [serviceWindowHours, setServiceWindowHours] = useState<string>('24');
  const [savingGuardrails, setSavingGuardrails] = useState(false);

  const profileId = params.id as string;
  // Connecting, disconnecting, deleting and the guardrails are an owner's or admin's; everyone else reads the profile.
  const [admin] = useState(() => canConfigure(currentUser()?.role));
  // A link to connect (`?action=connect`) starts nothing for a role that may not connect.
  const autoConnect = admin && searchParams.get('action') === 'connect';
  // The organization's time zone, whose days the send gate counts a warm-up in, so "today's effective cap" is the
  // gate's. Asia/Jakarta, the API's default, until it answers, or when this browser does not know the zone.
  const [timeZone, setTimeZone] = useState('Asia/Jakarta');
  useEffect(() => {
    void api.getOrganization().then((res) => {
      const zone = res.data?.timezone;
      if (zone && knowsTimeZone(zone)) setTimeZone(zone);
    });
  }, []);

  // WebSocket connection for real-time updates
  useEffect(() => {
    const wsUrl = getSocketUrl();
    const socket = io(`${wsUrl}/ws`, {
      transports: ['websocket', 'polling'],
      auth: (cb) => cb({ token: typeof window !== 'undefined' ? localStorage.getItem('accessToken') : undefined }),
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      timeout: 15000,
      forceNew: true,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      socket.emit('join', { profileId });
    });

    socket.on('qr:update', (data: { profileId: string; qrCode: string }) => {
      if (data.profileId === profileId && data.qrCode) {
        setQrCode(data.qrCode);
        setErrorReason(null);
      }
    });

    socket.on(
      'connection:status',
      (data: {
        profileId: string;
        status: string;
        phone?: string;
        phoneNumber?: string;
        reason?: string;
      }) => {
        if (data.profileId !== profileId) return;
        if (data.status === 'connected') {
          setQrCode(null);
          setConnecting(false);
          setErrorReason(null);
          fetchProfile();
          toast({
            title: 'Connected',
            description: `Linked to ${fmtPhone(data.phone || data.phoneNumber)}`,
          });
        } else if (data.status === 'disconnected') {
          setConnecting(false);
          setQrCode(null);
          fetchProfile();
        } else if (data.status === 'error') {
          setConnecting(false);
          setQrCode(null);
          setErrorReason(data.reason || 'Connection failed. Please try again.');
          fetchProfile();
          toast({
            title: 'Connection rejected',
            description: data.reason || 'Please try connecting again',
            variant: 'destructive',
          });
        }
      },
    );

    return () => {
      socket.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- per profile: fetchProfile changes only with profileId, and toast is the module's
  }, [profileId]);

  const getAccountId = async (): Promise<string | null> => {
    if (accountIdRef.current) return accountIdRef.current;
    const token = localStorage.getItem('accessToken');
    const res = await fetch('/api/v1/accounts', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const accounts = Array.isArray(data) ? data : data.data || [];
    const id = accounts[0]?.id || null;
    if (id) accountIdRef.current = id;
    return id;
  };

  // Resolves to the profile the server returned, or null when it could not be read.
  const fetchProfile = useCallback(async (): Promise<Profile | null> => {
    try {
      const token = localStorage.getItem('accessToken');
      const accountId = await getAccountId();
      if (!accountId) throw new Error('No account found');

      const res = await fetch(`/api/v1/accounts/${accountId}/profiles/${profileId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (res.ok) {
        const data = await res.json();
        const profileData = data.data || data;
        setProfile(profileData);
        if (profileData.status?.toLowerCase() === 'connected') {
          setQrCode(null);
          setConnecting(false);
          setErrorReason(null);
        }
        return profileData;
      } else if (res.status === 404) {
        setProfile(null);
      }
    } catch (error) {
      console.error('Failed to fetch profile:', error);
    } finally {
      setLoading(false);
    }
    return null;
  }, [profileId]);

  // Until this button, the only way to get a profile's UUID was to copy it out of
  // the address bar by hand.
  const copyProfileId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      toast({ title: 'Profile ID copied' });
    } catch {
      // navigator.clipboard is undefined on a plain-HTTP origin and rejects when
      // permission is denied. Say so instead of claiming it worked; the ID is
      // rendered as selectable text, so copying by hand still works.
      toast({
        title: 'Could not copy',
        description: 'Select the ID and copy it manually.',
        variant: 'destructive',
      });
    }
  };

  const handleConnect = async () => {
    setConnecting(true);
    setQrCode(null);
    setErrorReason(null);
    setConnectionAttempts((prev) => prev + 1);

    try {
      const token = localStorage.getItem('accessToken');
      const accountId = await getAccountId();
      if (!accountId) throw new Error('No account found');

      const res = await fetch(`/api/v1/accounts/${accountId}/profiles/${profileId}/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`Connect failed: ${res.status}`);
      const data = await res.json();

      if (data.qrCode) {
        setQrCode(data.qrCode);
        toast({ title: 'QR Code ready', description: 'Scan with WhatsApp to link' });
      } else if (data.status === 'connected') {
        toast({ title: 'Already connected' });
      }
      // The server records 'connecting' before it answers. Once that status has been read
      // back it owns the attempt (see isConnecting), so the local flag only has to bridge
      // the click until then.
      if (await fetchProfile()) setConnecting(false);
    } catch (error) {
      console.error('Failed to connect:', error);
      toast({ title: 'Connection failed', variant: 'destructive' });
      setConnecting(false);
    }
  };

  // Also the way out of a connection attempt: the server stops the engine and marks the
  // profile disconnected, whether it was linked or still waiting for a scan.
  const handleDisconnect = async () => {
    const wasAttempt = connecting || profile?.status?.toLowerCase() === 'connecting';
    setDisconnecting(true);
    try {
      const token = localStorage.getItem('accessToken');
      const accountId = await getAccountId();
      if (!accountId) throw new Error('No account found');
      const res = await fetch(
        `/api/v1/accounts/${accountId}/profiles/${profileId}/disconnect`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (res.ok) {
        setConnecting(false);
        setQrCode(null);
        toast({ title: wasAttempt ? 'Connection cancelled' : 'Profile disconnected' });
        fetchProfile();
      }
    } catch (error) {
      console.error('Failed to disconnect:', error);
      toast({ title: 'Disconnect failed', variant: 'destructive' });
    } finally {
      setDisconnecting(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      const token = localStorage.getItem('accessToken');
      const accountId = await getAccountId();
      if (!accountId) throw new Error('No account found');
      const res = await fetch(`/api/v1/accounts/${accountId}/profiles/${profileId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        toast({ title: 'Profile deleted' });
        router.push('/dashboard/profiles');
      }
    } catch (error) {
      console.error('Failed to delete:', error);
      toast({ title: 'Delete failed', variant: 'destructive' });
    } finally {
      setDeleting(false);
      setShowDeleteDialog(false);
    }
  };

  useEffect(() => {
    fetchProfile();
  }, [fetchProfile]);

  // Prefill the guardrail form once the profile loads. Keyed on id so refetches
  // during the QR flow don't clobber in-progress edits.
  useEffect(() => {
    if (!profile) return;
    setDelayMs(profile.messageDelayMs ?? 1500);
    setJitterMs(profile.messageDelayJitterMs ?? 0);
    setDailyLimit(
      profile.dailyMessageLimit != null ? String(profile.dailyMessageLimit) : '',
    );
    setWarmupEnabled(profile.warmupEnabled ?? false);
    setAutoRejectCalls(profile.settings?.autoRejectCalls ?? false);
    setAutoRejectCallMessage(profile.settings?.autoRejectCallMessage ?? '');
    setCallReplyMessage(profile.settings?.callReplyMessage ?? '');
    setQuietAlarmHours(profile.settings?.quietAlarmHours ? String(profile.settings.quietAlarmHours) : '');
    setQuietAlarmNotify((profile.settings?.quietAlarmNotify ?? []).join(', '));
    setWarmupStart(profile.warmupStartPerDay != null ? String(profile.warmupStartPerDay) : '');
    setWarmupRampDays(profile.warmupRampDays != null ? String(profile.warmupRampDays) : '');
    setColdDailyLimit(profile.coldDailyLimit != null ? String(profile.coldDailyLimit) : '');
    setServiceWindowHours(profile.serviceWindowHours != null ? String(profile.serviceWindowHours) : '24');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.id]);

  const handleSaveGuardrails = async () => {
    const trimmed = dailyLimit.trim();
    const parsedLimit = trimmed === '' ? null : Math.floor(Number(trimmed));
    if (parsedLimit != null && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
      toast({
        title: 'Invalid daily limit',
        description: 'Enter a whole number of 1 or more, or leave empty for unlimited.',
        variant: 'destructive',
      });
      return;
    }
    // Cold-traffic controls.
    const parsedCold = coldDailyLimit.trim() === '' ? null : Math.floor(Number(coldDailyLimit));
    if (parsedCold != null && (!Number.isFinite(parsedCold) || parsedCold < 1)) {
      toast({ title: 'Invalid cold daily limit', description: 'Enter a whole number of 1 or more, or leave empty for the default.', variant: 'destructive' });
      return;
    }
    const parsedWindow = serviceWindowHours.trim() === '' ? null : Math.floor(Number(serviceWindowHours));
    if (parsedWindow != null && (!Number.isFinite(parsedWindow) || parsedWindow < 1)) {
      toast({ title: 'Invalid service window', description: 'Enter a whole number of hours (1 or more).', variant: 'destructive' });
      return;
    }
    // Warm-up ramps the COLD cap toward its target (coldDailyLimit → dailyMessageLimit
    // → default), so it needs a valid start + ramp length.
    const parsedStart = warmupStart.trim() === '' ? null : Math.floor(Number(warmupStart));
    const parsedRampDays = warmupRampDays.trim() === '' ? null : Math.floor(Number(warmupRampDays));
    if (warmupEnabled) {
      if (parsedStart == null || !Number.isFinite(parsedStart) || parsedStart < 1) {
        toast({ title: 'Invalid warm-up start', description: 'Enter a start-per-day of 1 or more.', variant: 'destructive' });
        return;
      }
      if (parsedRampDays == null || !Number.isFinite(parsedRampDays) || parsedRampDays < 1) {
        toast({ title: 'Invalid ramp days', description: 'Enter a ramp length of 1 day or more.', variant: 'destructive' });
        return;
      }
    }
    // Quiet-profile alarm. Blank hours turns it off and is sent as null: an empty string would become 0 and be refused.
    const parsedQuietHours = quietAlarmHours.trim() === '' ? null : Number(quietAlarmHours);
    if (parsedQuietHours != null && (!Number.isInteger(parsedQuietHours) || parsedQuietHours < 1 || parsedQuietHours > 72)) {
      toast({ title: 'Invalid alarm hours', description: 'Enter a whole number of hours from 1 to 72, or leave empty to turn the alarm off.', variant: 'destructive' });
      return;
    }
    const quietRecipients = splitRecipients(quietAlarmNotify);
    if (quietRecipients.length > 5) {
      toast({ title: 'Too many alarm numbers', description: 'Enter at most 5 numbers to send the alarm to.', variant: 'destructive' });
      return;
    }
    setSavingGuardrails(true);
    try {
      const token = localStorage.getItem('accessToken');
      const res = await fetch(`/api/v1/profiles/${profileId}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messageDelayMs: delayMs,
          messageDelayJitterMs: jitterMs,
          dailyMessageLimit: parsedLimit,
          warmupEnabled,
          warmupStartPerDay: parsedStart,
          warmupRampDays: parsedRampDays,
          coldDailyLimit: parsedCold,
          serviceWindowHours: parsedWindow ?? 24,
          autoRejectCalls,
          autoRejectCallMessage: autoRejectCallMessage.trim(),
          callReplyMessage: callReplyMessage.trim(),
          quietAlarmHours: parsedQuietHours,
          quietAlarmNotify: quietRecipients,
        }),
      });
      if (res.ok) {
        toast({ title: 'Guardrails saved', description: 'Sending limits updated.' });
        fetchProfile();
      } else {
        toast({ title: 'Save failed', variant: 'destructive' });
      }
    } catch (error) {
      console.error('Failed to save guardrails:', error);
      toast({ title: 'Save failed', variant: 'destructive' });
    } finally {
      setSavingGuardrails(false);
    }
  };

  // Auto-connect via ?action=connect URL flag. Not when the server is already running an
  // attempt: reloading this URL would otherwise restart it and throw away the QR in view.
  useEffect(() => {
    const s = profile?.status?.toLowerCase();
    if (
      autoConnect &&
      profile &&
      s !== 'connected' &&
      s !== 'connecting' &&
      !connecting &&
      connectionAttempts === 0
    ) {
      handleConnect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleConnect is this render's; the conditions above decide when it runs
  }, [autoConnect, profile, connecting, connectionAttempts]);

  // Poll the profile while an attempt is running (WebSocket primary, polling fallback).
  // There is no timer here on purpose: the server ends an unscanned attempt itself and
  // reports it as disconnected, so the page follows that instead of guessing a deadline.
  useEffect(() => {
    const s = profile?.status?.toLowerCase();
    if (s === 'connected') return;
    if (!connecting && s !== 'connecting') return;
    const interval = setInterval(() => {
      fetchProfile();
    }, 5000);
    return () => clearInterval(interval);
  }, [connecting, profile?.status, fetchProfile]);

  // ───────────────────── render ─────────────────────

  // Loading skeleton
  if (loading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-5 w-40" />
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-6 space-y-4">
          <div className="flex items-center gap-4">
            <Skeleton className="w-16 h-16 rounded-full" />
            <div className="space-y-2 flex-1">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-4 w-32" />
            </div>
            <Skeleton className="h-6 w-24 rounded-full" />
          </div>
          <Skeleton className="h-64" />
        </div>
      </div>
    );
  }

  // Not found state (Lucide icon, design-system tokens)
  if (!profile) {
    return (
      <div className="max-w-2xl mx-auto text-center py-16">
        <div
          className="inline-flex items-center justify-center w-16 h-16 rounded-full mb-6"
          style={{ background: 'rgb(51 65 85 / 0.5)' }}
        >
          <Inbox className="w-8 h-8 text-slate-400" />
        </div>
        <h2 className="text-xl font-semibold text-slate-100 mb-2">Profile not found</h2>
        <p className="text-sm text-slate-400 mb-6">
          The profile you&apos;re looking for doesn&apos;t exist or has been deleted.
        </p>
        <Link href="/dashboard/profiles">
          <Button className="bg-[#22C55E] text-[#0F172A] hover:bg-[#16A34A] font-medium">
            <ArrowLeft className="w-4 h-4 mr-2" />
            Back to profiles
          </Button>
        </Link>
      </div>
    );
  }

  const status = (profile.status || '').toLowerCase();
  const isConnected = status === 'connected';
  // The server's status is the source of truth, not only this tab's click: after a reload,
  // from a second admin's tab, or on a server-side retry nothing local is set, yet an
  // attempt is still running and needs its QR panel and a way to cancel it.
  const isConnecting = !isConnected && (connecting || status === 'connecting');
  const flowStep: 1 | 2 | 3 = isConnected ? 3 : qrCode ? 2 : 1;

  // Guardrail form: derived "unlimited" flag + dirty check (disables Save when unchanged).
  const unlimited = dailyLimit.trim() === '';
  const normalizedFormLimit = unlimited ? null : Math.floor(Number(dailyLimit));
  const warmupStartN = warmupStart.trim() === '' ? null : Math.floor(Number(warmupStart));
  const warmupRampN = warmupRampDays.trim() === '' ? null : Math.floor(Number(warmupRampDays));
  const coldLimitN = coldDailyLimit.trim() === '' ? null : Math.floor(Number(coldDailyLimit));
  const serviceWindowN = serviceWindowHours.trim() === '' ? null : Math.floor(Number(serviceWindowHours));
  // The warm-up ramp climbs toward the COLD cap target: coldDailyLimit → daily
  // limit → the conservative default. Mirrors the server's COLD_DEFAULT_DAILY_LIMIT
  // (env-overridable) — this preview assumes the built-in 250 default.
  const COLD_DEFAULT = 250;
  const coldTarget = coldLimitN ?? normalizedFormLimit ?? COLD_DEFAULT;

  // Today's effective COLD cap preview, using the same ramp formula as the send gate.
  const effectiveCapToday: number | null = (() => {
    const hard = coldTarget;
    if (!warmupEnabled || hard == null || warmupStartN == null || warmupRampN == null || warmupRampN < 1 || Number.isNaN(warmupStartN)) {
      return hard;
    }
    // Match the server's re-anchor rule: the stored anchor is authoritative only
    // when warm-up is already enabled in the DB. If it is off in the DB, saving
    // (a false->true transition) will re-anchor to now, so preview from now.
    const anchor =
      profile.warmupEnabled && profile.warmupStartedAt
        ? new Date(profile.warmupStartedAt).getTime()
        : Date.now();
    const dayIndex = dayNumber(Date.now(), timeZone) - dayNumber(anchor, timeZone);
    if (dayIndex <= 0) return Math.max(0, Math.min(hard, warmupStartN));
    if (dayIndex >= warmupRampN - 1) return hard;
    const progress = dayIndex / Math.max(1, warmupRampN - 1);
    return Math.max(0, Math.min(hard, Math.round(warmupStartN + (hard - warmupStartN) * progress)));
  })();

  const guardrailsDirty =
    delayMs !== (profile.messageDelayMs ?? 1500) ||
    jitterMs !== (profile.messageDelayJitterMs ?? 0) ||
    warmupEnabled !== (profile.warmupEnabled ?? false) ||
    autoRejectCalls !== (profile.settings?.autoRejectCalls ?? false) ||
    autoRejectCallMessage.trim() !== (profile.settings?.autoRejectCallMessage ?? '') ||
    callReplyMessage.trim() !== (profile.settings?.callReplyMessage ?? '') ||
    (quietAlarmHours.trim() ? Number(quietAlarmHours) : null) !== (profile.settings?.quietAlarmHours ?? null) ||
    splitRecipients(quietAlarmNotify).join(',') !== (profile.settings?.quietAlarmNotify ?? []).join(',') ||
    (warmupStartN ?? null) !== (profile.warmupStartPerDay ?? null) ||
    (warmupRampN ?? null) !== (profile.warmupRampDays ?? null) ||
    (coldLimitN ?? null) !== (profile.coldDailyLimit ?? null) ||
    (serviceWindowN ?? 24) !== (profile.serviceWindowHours ?? 24) ||
    (Number.isNaN(normalizedFormLimit as number)
      ? true
      : normalizedFormLimit !== (profile.dailyMessageLimit ?? null));

  return (
    <div className="space-y-6">
      {/* Breadcrumb */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-2 text-sm text-slate-400"
      >
        <Link
          href="/dashboard/profiles"
          className="flex items-center gap-1.5 hover:text-slate-100 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Profiles
        </Link>
        <span className="text-slate-600">/</span>
        <span className="text-slate-100 font-medium">
          {profile.displayName || 'Unnamed'}
        </span>
      </nav>

      {/* Hero card */}
      <section
        aria-label="Profile summary"
        className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden"
      >
        <div className="p-6 flex items-start gap-4">
          <div
            aria-hidden
            className="w-16 h-16 rounded-full flex items-center justify-center text-2xl font-semibold shrink-0"
            style={{
              background: 'linear-gradient(135deg, #22C55E 0%, #16A34A 100%)',
              color: '#0F172A',
            }}
          >
            {(profile.displayName || 'P')[0].toUpperCase()}
          </div>
          <div className="flex-1 min-w-0">
            <h1 className="text-xl font-semibold text-slate-100 truncate">
              {profile.displayName || 'Unnamed profile'}
            </h1>
            <div className="flex items-center gap-2 mt-1">
              <Smartphone className="w-3.5 h-3.5 text-slate-500" />
              <span
                className="text-sm text-slate-300 tracking-tight"
                style={{ fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, "Fira Code", Menlo, monospace)' }}
              >
                {fmtPhone(profile.phoneNumber)}
              </span>
            </div>
            <div className="flex items-center gap-2 mt-0.5 min-w-0">
              <Hash className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span
                className="font-mono text-xs text-slate-500 truncate select-all"
                title={profile.id}
              >
                {profile.id}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => copyProfileId(profile.id)}
                aria-label="Copy profile ID"
                title="Copy profile ID"
                className="h-6 w-6 shrink-0 text-slate-500 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
              >
                <Copy />
              </Button>
            </div>
          </div>
          <StatusBadge status={profile.status} />
        </div>

        {/* Step indicator (visible when not yet connected) */}
        {!isConnected && (
          <div className="px-6 pb-5">
            <StepIndicator step={flowStep} />
          </div>
        )}

        {/* Phone mismatch alert */}
        {errorReason && (
          <div
            role="alert"
            className="mx-6 mb-5 rounded-xl border p-4 flex items-start gap-3"
            style={{
              background: 'rgb(239 68 68 / 0.08)',
              borderColor: 'rgb(239 68 68 / 0.35)',
            }}
          >
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" style={{ color: 'rgb(248 113 113)' }} />
            <div className="flex-1">
              <p className="text-sm font-semibold" style={{ color: 'rgb(252 165 165)' }}>
                Wrong WhatsApp account scanned
              </p>
              <p className="text-sm mt-1" style={{ color: 'rgb(254 202 202)' }}>
                {errorReason}
              </p>
              <p className="text-xs mt-2" style={{ color: 'rgb(252 165 165 / 0.8)' }}>
                Disconnect this device on your phone (WhatsApp → Settings → Linked Devices)
                and scan again with the correct number.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setErrorReason(null)}
              className="text-xs px-3 py-1.5 rounded-md transition-colors"
              style={{
                background: 'rgb(239 68 68 / 0.2)',
                color: 'rgb(252 165 165)',
              }}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* QR section (visible when connecting or QR ready, and not connected). Owner's and admin's only: the server
            sends the QR to their sockets alone, and only they connect. */}
        {admin && (qrCode || isConnecting) && !isConnected && (
          <div className="px-6 pb-6">
            <div
              className="rounded-xl border border-slate-800 bg-slate-950/40 p-6"
              aria-busy={isConnecting && !qrCode}
              aria-live="polite"
            >
              <div className="text-center">
                <h2 className="text-base font-semibold text-slate-100">
                  Scan QR with WhatsApp
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  WhatsApp on phone → Settings → Linked Devices → Link a Device
                </p>

                <div className="mt-5 inline-flex items-center justify-center">
                  {qrCode ? (
                    <div className="p-4 bg-white rounded-xl shadow-lg">
                      <img
                        src={qrCode.startsWith('data:') ? qrCode : `data:image/png;base64,${qrCode}`}
                        alt="WhatsApp QR code"
                        className="w-64 h-64"
                      />
                    </div>
                  ) : (
                    <div
                      className="flex items-center justify-center w-64 h-64 rounded-xl border border-slate-800"
                      style={{ background: 'rgb(15 23 42 / 0.6)' }}
                    >
                      <div className="text-center" role="status" aria-label="Generating QR code">
                        <Loader2 className="w-12 h-12 mx-auto text-primary mw-spin" aria-hidden="true" />
                        <p className="text-xs text-slate-400 mt-3">Generating QR code…</p>
                        <p className="text-[10px] text-slate-500 mt-1">
                          First boot can take up to 30 seconds
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                <p className="text-[11px] text-slate-500 mt-4 flex items-center justify-center gap-1.5">
                  <Clock className="w-3 h-3" />
                  The code refreshes by itself. If it isn&apos;t scanned, the attempt stops on its own.
                </p>

                <div className="mt-4 flex items-center justify-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleConnect}
                    className="border-slate-700 text-slate-200 hover:bg-slate-800 hover:text-slate-100"
                  >
                    <RefreshCw className="w-3.5 h-3.5 mr-2" />
                    Refresh QR
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleDisconnect}
                    disabled={disconnecting}
                    className="border-slate-700 text-slate-200 hover:bg-slate-800 hover:text-slate-100"
                  >
                    <X className="w-3.5 h-3.5 mr-2" aria-hidden="true" />
                    Cancel
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Detail metrics */}
      <section
        aria-label="Profile details"
        className="grid grid-cols-2 md:grid-cols-4 gap-3"
      >
        <DetailCell icon={Activity} label="Status">
          <span className="capitalize">{(profile.status || 'unknown').replace('_', ' ')}</span>
        </DetailCell>
        <DetailCell icon={Clock} label="Created">
          {profile.createdAt ? (
            <span title={formatFull(profile.createdAt)}>{formatDateTime(profile.createdAt)}</span>
          ) : (
            '—'
          )}
        </DetailCell>
        <DetailCell icon={MessageCircle} label="Messages today">
          <span className="font-mono">
            {profile.dailyMessageCount || 0} / {profile.dailyMessageLimit || 1000}
          </span>
        </DetailCell>
        <DetailCell icon={Wifi} label="Session">
          {profile.sessionData?.name || (isConnected ? 'Active' : 'None')}
        </DetailCell>
      </section>

      {/* Sending guardrails: an owner or admin changes them, everyone else reads them. The disabled fieldset disables
          every field in it; the two selects are told too. */}
      <section
        aria-label="Sending guardrails"
        className="rounded-xl border border-slate-800 bg-slate-900/50 p-5"
      >
        <fieldset disabled={!admin} aria-labelledby="guardrails-title" className="min-w-0 space-y-4">
        <div className="flex items-center gap-2">
          <Gauge className="w-4 h-4 text-slate-400" />
          <h2 id="guardrails-title" className="text-sm font-semibold text-slate-100">Sending guardrails</h2>
        </div>
        <p className="text-xs text-slate-400 max-w-2xl">
          Pace outbound messages and cap daily volume to lower the risk of WhatsApp
          rate-locks (error 463). The send gate applies these per message; a recently
          rate-locked number should stay conservative.
        </p>
        {!admin && <p className="text-xs text-slate-300">Your role can read these guardrails but not change them.</p>}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="delay" className="text-xs text-slate-300">
              Inter-message delay
            </Label>
            <Select value={String(delayMs)} onValueChange={(v) => setDelayMs(Number(v))} disabled={!admin}>
              <SelectTrigger
                id="delay"
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {!DELAY_PRESETS.includes(delayMs) && (
                  <SelectItem value={String(delayMs)}>
                    Custom ({(delayMs / 1000).toFixed(1)}s)
                  </SelectItem>
                )}
                <SelectItem value="1500">1.5 seconds</SelectItem>
                <SelectItem value="3000">3 seconds</SelectItem>
                <SelectItem value="6000">6 seconds</SelectItem>
                <SelectItem value="10000">10 seconds</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-[11px] text-slate-500">Minimum gap enforced between two sends.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="jitter" className="text-xs text-slate-300">
              Delay jitter
            </Label>
            <Select value={String(jitterMs)} onValueChange={(v) => setJitterMs(Number(v))} disabled={!admin}>
              <SelectTrigger
                id="jitter"
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {!JITTER_PRESETS.includes(jitterMs) && (
                  <SelectItem value={String(jitterMs)}>
                    Custom (up to +{(jitterMs / 1000).toFixed(1)}s)
                  </SelectItem>
                )}
                <SelectItem value="0">Off (fixed spacing)</SelectItem>
                <SelectItem value="1500">up to +1.5s</SelectItem>
                <SelectItem value="3000">up to +3s</SelectItem>
                <SelectItem value="6000">up to +6s</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-[11px] text-slate-500">Random extra delay per send so timing looks less robotic.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="limit" className="text-xs text-slate-300">
              Daily message limit
            </Label>
            <Input
              id="limit"
              type="number"
              min={0}
              inputMode="numeric"
              placeholder="Unlimited"
              value={dailyLimit}
              onChange={(e) => setDailyLimit(e.target.value)}
              disabled={unlimited}
              className="bg-slate-950/40 border-slate-800 text-slate-100 disabled:opacity-50"
            />
            <div className="flex items-center gap-2 pt-0.5">
              <Switch
                id="unlimited"
                checked={unlimited}
                onCheckedChange={(on) =>
                  setDailyLimit(on ? '' : String(profile.dailyMessageLimit ?? 1000))
                }
              />
              <Label htmlFor="unlimited" className="text-[11px] text-slate-500 cursor-pointer">
                Unlimited (not recommended)
              </Label>
            </div>
          </div>
        </div>

        {/* Cold-traffic (business-initiated) limits */}
        <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 p-4 space-y-3">
          <div>
            <div className="flex items-center gap-2">
              <Label className="text-xs font-medium text-slate-200">Cold-traffic limits</Label>
              {profile.coldCircuitState === 'open' ? (
                <span className="inline-flex items-center rounded-full bg-red-500/15 text-red-300 border border-red-500/30 px-2 py-0.5 text-[10px] font-medium">
                  ● Cold circuit paused
                </span>
              ) : (
                <span className="inline-flex items-center rounded-full bg-slate-700/40 text-slate-400 px-2 py-0.5 text-[10px]">
                  ● Cold circuit OK
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5">
              &ldquo;Cold&rdquo; = messages to people who have not messaged this number within the
              service window (first contact, OTP, notifications). These carry the reach-out-lock
              risk; replies inside the window are never capped by this.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="coldLimit" className="text-xs text-slate-300">
                Cold daily limit
              </Label>
              <Input
                id="coldLimit"
                type="number"
                min={1}
                inputMode="numeric"
                placeholder="250 (default)"
                value={coldDailyLimit}
                onChange={(e) => setColdDailyLimit(e.target.value)}
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              />
              <p className="text-[11px] text-slate-500">Max cold sends/day. Empty = 250 default.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="serviceWindow" className="text-xs text-slate-300">
                Service window (hours)
              </Label>
              <Input
                id="serviceWindow"
                type="number"
                min={1}
                inputMode="numeric"
                placeholder="24"
                value={serviceWindowHours}
                onChange={(e) => setServiceWindowHours(e.target.value)}
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              />
              <p className="text-[11px] text-slate-500">A reply within this window isn&apos;t &ldquo;cold&rdquo;.</p>
            </div>
          </div>
        </div>

        {/* Warm-up ramp */}
        <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <Label htmlFor="warmup" className="text-xs font-medium text-slate-200 cursor-pointer">
                Warm-up ramp
              </Label>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Gradually raise the <strong className="font-medium text-slate-300">cold</strong> cap
                from a low start up to its target — recommended for new or recently rate-locked
                numbers. Replies are never throttled.
              </p>
            </div>
            <Switch id="warmup" checked={warmupEnabled} onCheckedChange={setWarmupEnabled} />
          </div>
          {warmupEnabled && (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="warmupStart" className="text-xs text-slate-300">
                    Start per day
                  </Label>
                  <Input
                    id="warmupStart"
                    type="number"
                    min={1}
                    inputMode="numeric"
                    placeholder="20"
                    value={warmupStart}
                    onChange={(e) => setWarmupStart(e.target.value)}
                    className="bg-slate-950/40 border-slate-800 text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="warmupDays" className="text-xs text-slate-300">
                    Ramp days
                  </Label>
                  <Input
                    id="warmupDays"
                    type="number"
                    min={1}
                    inputMode="numeric"
                    placeholder="14"
                    value={warmupRampDays}
                    onChange={(e) => setWarmupRampDays(e.target.value)}
                    className="bg-slate-950/40 border-slate-800 text-slate-100"
                  />
                </div>
              </div>
              <p className="text-[11px] text-slate-500">
                Cold sends ramp from <span className="font-mono text-slate-300">{warmupStart || '—'}</span> to{' '}
                <span className="font-mono text-slate-300">{coldTarget}</span>
                /day over <span className="font-mono text-slate-300">{warmupRampDays || '—'}</span> days.
                {effectiveCapToday != null && (
                  <>
                    {' '}Today&apos;s effective cold cap:{' '}
                    <span className="font-mono text-emerald-300">{effectiveCapToday}</span>.
                  </>
                )}
              </p>
            </>
          )}
        </div>

        {/* Auto-reject incoming calls */}
        <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <Label htmlFor="autoRejectCalls" className="text-xs font-medium text-slate-200 cursor-pointer">
                Auto-reject incoming calls
              </Label>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Automatically decline voice/video calls to this number.
              </p>
            </div>
            <Switch id="autoRejectCalls" checked={autoRejectCalls} onCheckedChange={setAutoRejectCalls} />
          </div>
          {autoRejectCalls && (
            <div className="space-y-1.5">
              <Label htmlFor="autoRejectCallMessage" className="text-xs text-slate-300">
                Reply message (optional)
              </Label>
              <Input
                id="autoRejectCallMessage"
                type="text"
                placeholder="Maaf, panggilan tidak dilayani. Silakan chat."
                value={autoRejectCallMessage}
                onChange={(e) => setAutoRejectCallMessage(e.target.value)}
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              />
              <p className="text-[11px] text-slate-500">Sent to the caller after the call is rejected.</p>
            </div>
          )}
        </div>

        {/* Default reply for the Calls queue */}
        <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 p-4 space-y-1.5">
          <Label htmlFor="callReplyMessage" className="text-xs font-medium text-slate-200">
            Missed-call reply
          </Label>
          <Input
            id="callReplyMessage"
            type="text"
            maxLength={4096}
            placeholder="Maaf, kami melewatkan panggilan Anda. Ada yang bisa kami bantu?"
            value={callReplyMessage}
            onChange={(e) => setCallReplyMessage(e.target.value)}
            className="bg-slate-950/40 border-slate-800 text-slate-100"
          />
          <p className="text-[11px] text-slate-500">Prefilled when an agent replies to a call from the Calls page.</p>
        </div>

        {/* Quiet-profile alarm */}
        <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 p-4 space-y-3">
          <div>
            <p className="text-xs font-medium text-slate-200">Quiet-profile alarm</p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Alert when this profile stays connected but receives no messages. Silence counts only within the server&apos;s active hours.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
            <div className="space-y-1.5">
              <Label htmlFor="quietAlarmHours" className="text-xs text-slate-300">After (hours)</Label>
              <Input
                id="quietAlarmHours"
                type="number"
                min={1}
                max={72}
                step={1}
                placeholder="Off"
                value={quietAlarmHours}
                onChange={(e) => setQuietAlarmHours(e.target.value)}
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="quietAlarmNotify" className="text-xs text-slate-300">WhatsApp the alarm to</Label>
              <Input
                id="quietAlarmNotify"
                type="text"
                placeholder="628123456789, 628123456780"
                value={quietAlarmNotify}
                onChange={(e) => setQuietAlarmNotify(e.target.value)}
                className="bg-slate-950/40 border-slate-800 text-slate-100"
              />
              <p className="text-[11px] text-slate-500">Up to 5 numbers, sent through another connected profile. The admin bell always gets it.</p>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <p className="text-[11px] text-slate-500">
            Sent today:{' '}
            <span className="font-mono text-slate-300">{profile.dailyMessageCount || 0}</span>
            {!unlimited && (
              <>
                {' / '}
                <span className="font-mono text-slate-300">{dailyLimit}</span>
              </>
            )}
            {' · cold '}
            <span className="font-mono text-slate-300">{profile.coldMessageCount || 0}</span>
            {effectiveCapToday != null && (
              <>
                {' / '}
                <span className="font-mono text-slate-300">{effectiveCapToday}</span>
              </>
            )}
          </p>
          {admin && (
            <Button
              onClick={handleSaveGuardrails}
              disabled={savingGuardrails || !guardrailsDirty}
              className="bg-[#22C55E] text-[#0F172A] hover:bg-[#16A34A] font-medium disabled:opacity-50"
            >
              {savingGuardrails ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 mw-spin" aria-hidden="true" />
                  Saving…
                </>
              ) : (
                <>
                  <Save className="w-4 h-4 mr-2" />
                  Save guardrails
                </>
              )}
            </Button>
          )}
        </div>
        </fieldset>
      </section>

      {/* Its checklist names the connection and auto-reject (above): a change of either here reads it again. */}
      <ProfileCallsSettings profileId={profileId} refreshKey={`${profile.status} ${!!profile.settings?.autoRejectCalls}`} />

      {/* Actions bar: connecting, disconnecting and deleting are an owner's or admin's; Open Chat is everyone's, so a
          disconnected profile has no bar below admin. */}
      {(admin || isConnected) && (
      <section
        aria-label="Profile actions"
        className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 flex flex-wrap items-center gap-3"
      >
        {isConnected ? (
          <>
            <Link href={`/dashboard/chat?profile=${profileId}`}>
              <Button className="bg-[#22C55E] text-[#0F172A] hover:bg-[#16A34A] font-medium">
                <MessageCircle className="w-4 h-4 mr-2" />
                Open Chat
              </Button>
            </Link>
            {admin && (
              <Button
                variant="outline"
                onClick={handleDisconnect}
                disabled={disconnecting}
                className="border-slate-700 text-slate-200 hover:bg-slate-800"
              >
                {disconnecting ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 mw-spin" aria-hidden="true" />
                    Disconnecting…
                  </>
                ) : (
                  <>
                    <WifiOff className="w-4 h-4 mr-2" />
                    Disconnect
                  </>
                )}
              </Button>
            )}
          </>
        ) : (
          <Button
            onClick={handleConnect}
            disabled={isConnecting}
            className="bg-[#22C55E] text-[#0F172A] hover:bg-[#16A34A] font-medium"
          >
            {isConnecting ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 mw-spin" aria-hidden="true" />
                Connecting…
              </>
            ) : (
              <>
                <PlugZap className="w-4 h-4 mr-2" />
                Connect WhatsApp
              </>
            )}
          </Button>
        )}

        {admin && (
          <Button
            variant="outline"
            onClick={() => setShowDeleteDialog(true)}
            className="ml-auto border-red-500/40 text-red-300 hover:bg-red-500/10"
          >
            <Trash2 className="w-4 h-4 mr-2" />
            Delete profile
          </Button>
        )}
      </section>
      )}

      {/* Quick tips (only when connected) */}
      {isConnected && (
        <section
          aria-label="Quick tips"
          className="rounded-xl border p-4"
          style={{
            background: 'rgb(14 165 233 / 0.06)',
            borderColor: 'rgb(14 165 233 / 0.25)',
          }}
        >
          <h3
            className="text-sm font-semibold mb-2 flex items-center gap-2"
            style={{ color: 'rgb(125 211 252)' }}
          >
            <Activity className="w-4 h-4" />
            What you can do next
          </h3>
          <ul className="text-sm space-y-1.5" style={{ color: 'rgb(186 230 253)' }}>
            <li>• Use the Chat page to send and receive messages</li>
            <li>• Set up Webhooks to receive real-time message events</li>
            <li>• Create Templates for repeated message patterns</li>
            <li>• Configure Automation for AI-powered replies</li>
          </ul>
        </section>
      )}

      {/* Delete confirmation */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent className="bg-slate-900 border-slate-800">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-slate-100">Delete this profile?</AlertDialogTitle>
            <AlertDialogDescription className="text-slate-400">
              This will permanently delete{' '}
              <strong className="text-slate-200">{profile.displayName || 'this profile'}</strong>{' '}
              along with all associated messages and contacts. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting ? 'Deleting…' : 'Delete profile'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function DetailCell({
  icon: Icon,
  label,
  children,
}: {
  icon: typeof Activity;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <div className="flex items-center gap-2 text-xs text-slate-400 mb-1.5">
        <Icon className="w-3.5 h-3.5" />
        {label}
      </div>
      <div className="text-sm font-medium text-slate-100">{children}</div>
    </div>
  );
}