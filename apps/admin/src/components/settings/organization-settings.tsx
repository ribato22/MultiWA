'use client';
// Settings → Organization: the organization's time zone. Its profiles' daily send limits reset at its midnight, and its
// automation hours and days, the quiet-profile alarm's hours and the dashboard's "today" follow it. An owner or admin
// changes it; the others read it.
import { useEffect, useId, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { canConfigure, currentUser } from '@/lib/current-user';
import { formatDateTime, knowsTimeZone } from '@/lib/datetime';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/hooks/use-toast';

export function OrganizationSettings() {
  const { toast } = useToast();
  const [admin] = useState(() => canConfigure(currentUser()?.role));
  const titleId = useId();
  const zoneId = useId();
  const listId = useId();
  const hintId = useId();
  const [saved, setSaved] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [zone, setZone] = useState('');
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // Read before the form shows: a Save meanwhile would write an empty zone.
  useEffect(() => {
    void api.getOrganization().then((res) => {
      if (res.data?.timezone) {
        setSaved(res.data.timezone);
        setZone(res.data.timezone);
      } else setFailed(res.error ?? 'Could not read the organization settings');
    });
  }, []);

  // The local time shown keeps up with the clock.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  // Every zone this browser knows, with UTC and the saved one, which its list can leave out.
  const zones = useMemo(() => [...new Set([...Intl.supportedValuesOf('timeZone'), 'UTC', ...(saved ? [saved] : [])])].sort(), [saved]);
  const known = knowsTimeZone(zone);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!known || saving) return;
    setSaving(true);
    const res = await api.updateOrganization({ timezone: zone });
    setSaving(false);
    if (!res.data?.timezone) {
      toast({ title: res.error ?? 'Could not save the time zone', variant: 'destructive' });
      return;
    }
    setSaved(res.data.timezone);
    setZone(res.data.timezone);
    toast({ title: 'Time zone saved' });
  };

  return (
    <section aria-labelledby={titleId} className="bg-card rounded-2xl border border-border overflow-hidden">
      <div className="p-4 border-b border-border bg-secondary/20">
        <h2 id={titleId} className="font-semibold text-foreground">Organization</h2>
        <p className="text-sm text-muted-foreground">
          Daily send limits reset at midnight in this time zone. Automation hours and days, the quiet-profile alarm and the
          dashboard&apos;s &quot;today&quot; follow it too.
        </p>
      </div>
      {failed ? (
        <p role="alert" className="p-6 text-sm text-red-400">{failed}</p>
      ) : saved === null ? (
        <div className="p-6">
          <Skeleton className="h-24 w-full max-w-md" />
        </div>
      ) : (
        <form onSubmit={save} className="p-6">
          <fieldset disabled={!admin || saving} className="min-w-0 space-y-4">
            <legend className="sr-only">Time zone</legend>
            {!admin && <p className="text-sm text-muted-foreground">Your role can read these settings but not change them.</p>}
            <div className="max-w-md space-y-2">
              <Label htmlFor={zoneId}>Time zone</Label>
              <Input
                id={zoneId}
                list={listId}
                required
                autoComplete="off"
                spellCheck={false}
                placeholder="Search, such as Asia/Jakarta"
                aria-describedby={hintId}
                aria-invalid={!known}
                value={zone}
                onChange={(e) => setZone(e.target.value)}
              />
              <datalist id={listId}>
                {zones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
              <p id={hintId} className="text-xs text-muted-foreground">
                {known ? `Local time there: ${formatDateTime(now, zone)}` : 'Pick a time zone from the list.'}
              </p>
            </div>
            {admin && (
              <Button type="submit" disabled={!known}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            )}
          </fieldset>
        </form>
      )}
    </section>
  );
}
