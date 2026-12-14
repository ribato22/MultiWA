// MultiWA Admin - a webhook's delivery attempts, and sending one again
// apps/admin/src/app/dashboard/webhooks/deliveries-dialog.tsx

'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, RotateCw, XCircle } from 'lucide-react';
import { api, Webhook, WebhookDelivery } from '@/lib/api';
import { formatDateTime, formatFull } from '@/lib/datetime';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** The HTTP status the target answered, or that no answer came. */
function StatusBadge({ delivery }: { delivery: WebhookDelivery }) {
  return (
    // The solid variants: small text on a tinted red fails the contrast minimum (WCAG AA).
    <Badge variant={delivery.success ? 'default' : 'destructive'} className="tabular-nums shrink-0">
      {delivery.statusCode === null ? 'No answer' : delivery.statusCode}
    </Badge>
  );
}

export function DeliveriesDialog({ webhook, onOpenChange }: { webhook: Webhook | null; onOpenChange: (open: boolean) => void }) {
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [redelivering, setRedelivering] = useState<string | null>(null);
  // What the last redelivery came to, said in the dialog: a toast would sit behind the modal.
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  /** The first page, or with a cursor the page after it. */
  const load = useCallback(async (cursor?: string) => {
    if (!webhook) return;
    setLoading(true);
    const res = await api.getWebhookDeliveries(webhook.id, cursor);
    const page = res.data;
    if (page) {
      setDeliveries((rows) => (cursor ? [...rows, ...page.deliveries] : page.deliveries));
      setNextCursor(page.nextCursor);
      setError(null);
    } else {
      setError(res.error || 'The deliveries could not be loaded');
    }
    setLoading(false);
  }, [webhook]);

  useEffect(() => {
    setDeliveries([]);
    setNextCursor(null);
    setExpanded(null);
    setError(null);
    setOutcome(null);
    void load();
  }, [load]);

  const redeliver = async (delivery: WebhookDelivery) => {
    if (!webhook) return;
    setRedelivering(delivery.id);
    setOutcome(null);
    const res = await api.redeliverWebhook(webhook.id, delivery.id);
    setRedelivering(null);
    const sent = res.data;
    if (sent?.success) {
      setOutcome({ ok: true, text: `Delivered again: the URL answered ${sent.statusCode}.` });
    } else {
      const why = sent ? (sent.statusCode === null ? sent.response : `the URL answered ${sent.statusCode}`) : res.error;
      setOutcome({ ok: false, text: `Not delivered: ${why || 'unknown error'}.` });
    }
    // The new attempt is the newest row.
    void load();
  };

  return (
    <Dialog open={webhook !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[720px]">
        <DialogHeader>
          <DialogTitle>Deliveries</DialogTitle>
          <DialogDescription className="font-mono text-xs truncate">{webhook?.url}</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Every attempt, the latest first. A failed delivery is tried up to 10 times over about 8.5 hours. Redeliver
          sends one again now, to the URL as it is set.
        </p>
        <p role="status" className="min-h-5 flex items-center gap-2 text-sm text-foreground">
          {outcome && (outcome.ok
            ? <CheckCircle2 className="w-4 h-4 shrink-0 text-primary" aria-hidden="true" />
            : <XCircle className="w-4 h-4 shrink-0 text-red-500" aria-hidden="true" />)}
          {outcome?.text}
        </p>

        <div className="max-h-[55vh] overflow-y-auto -mx-1 px-1">
          {error ? (
            <p role="alert" className="py-6 text-sm text-destructive">{error}</p>
          ) : loading && deliveries.length === 0 ? (
            <div className="space-y-3 py-2" aria-label="Loading deliveries">
              {[0, 1, 2].map((i) => <Skeleton key={i} className="h-9 w-full" />)}
            </div>
          ) : deliveries.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">No deliveries yet. A test or an event creates the first one.</p>
          ) : (
            <ul className="divide-y divide-border" aria-label="Deliveries">
              {deliveries.map((d) => {
                const open = expanded === d.id;
                return (
                  <li key={d.id} className="py-2.5">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        aria-expanded={open}
                        aria-controls={`delivery-${d.id}`}
                        onClick={() => setExpanded(open ? null : d.id)}
                        className="flex flex-1 min-w-0 items-center gap-3 rounded-md py-1 text-left cursor-pointer hover:bg-secondary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {open
                          ? <ChevronDown className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          : <ChevronRight className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
                        <StatusBadge delivery={d} />
                        <span className="font-mono text-xs text-foreground truncate">{d.event}</span>
                        <time
                          dateTime={d.createdAt}
                          title={formatFull(d.createdAt)}
                          className="ml-auto text-xs text-muted-foreground tabular-nums whitespace-nowrap"
                        >
                          {formatDateTime(d.createdAt)}
                        </time>
                      </button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => redeliver(d)}
                        disabled={!d.redeliverable || redelivering !== null}
                        aria-describedby={d.redeliverable ? undefined : `delivery-cut-${d.id}`}
                        className="cursor-pointer shrink-0"
                      >
                        {redelivering === d.id ? 'Sending…' : 'Redeliver'}
                      </Button>
                    </div>
                    {!d.redeliverable && (
                      <p id={`delivery-cut-${d.id}`} className="mt-1 pl-7 text-xs text-muted-foreground">
                        The log did not keep this payload in full, so it cannot be sent again.
                      </p>
                    )}
                    {open && (
                      <div id={`delivery-${d.id}`} className="mt-2 pl-7 space-y-2">
                        <div>
                          <div className="text-xs font-medium text-muted-foreground mb-1">
                            {d.statusCode === null ? 'Why no answer came' : 'Answer'}
                          </div>
                          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-secondary/40 border border-border/60 p-2 text-xs">
                            {d.response || '(empty)'}
                          </pre>
                        </div>
                        <div>
                          <div className="text-xs font-medium text-muted-foreground mb-1">Payload</div>
                          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-secondary/40 border border-border/60 p-2 text-xs">
                            {JSON.stringify(d.payload, null, 2)}
                          </pre>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="ghost" onClick={() => load()} disabled={loading} className="gap-2 cursor-pointer">
            <RotateCw className="w-4 h-4" aria-hidden="true" />
            Refresh
          </Button>
          {nextCursor && (
            <Button variant="outline" onClick={() => load(nextCursor)} disabled={loading} className="cursor-pointer">
              Load more
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
