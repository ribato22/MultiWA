'use client';

// Quick replies: a number's saved answers. In the chat, an agent types `/` at the start of the message, or clicks the
// button beside it, and picks one of the chat's number; the text after the `/` narrows them by shortcut and title. The
// pick goes into the message box to edit, and nothing is sent by itself. On the Templates page an owner or admin adds,
// changes and deletes them, and the other roles see them.
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import Link from 'next/link';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { api, type QuickReply } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** What follows the `/` the message starts with, while the message is that one word; otherwise undefined. */
export const slashQuery = (text: string): string | undefined => /^\/(\S*)$/.exec(text)?.[1];

/** A shortcut without its leading `/`: one saved as `/hours` and one saved as `hours` are both typed `/hours`. */
const bare = (shortcut: string) => shortcut.replace(/^\//, '');

/** The replies with the query in their shortcut or title, in any case: the shortcut typed in full first, then the ones it begins. */
export function matchQuickReplies(replies: QuickReply[], query: string): QuickReply[] {
  const q = query.toLowerCase();
  const rank = (r: QuickReply) => {
    const s = bare(r.shortcut).toLowerCase();
    return s === q ? 0 : s.startsWith(q) ? 1 : 2;
  };
  return replies
    .filter((r) => bare(r.shortcut).toLowerCase().includes(q) || r.title.toLowerCase().includes(q))
    .sort((a, b) => rank(a) - rank(b));
}

/** The profile's quick replies, read again each time `reread` changes while `enabled`. Undefined until read, or when that failed. */
function useQuickReplyList(profileId: string | undefined, enabled: boolean, reread: unknown = null) {
  const [loaded, setLoaded] = useState<{ profileId: string; replies?: QuickReply[]; error?: string } | null>(null);
  useEffect(() => {
    if (!enabled || !profileId) return;
    let stale = false; // an answer for a number no longer shown, or a list closed meanwhile, is dropped
    void api.getQuickReplies(profileId).then((res) => {
      if (stale) return;
      setLoaded(Array.isArray(res.data) ? { profileId, replies: res.data } : { profileId, error: res.error || 'Could not load the quick replies' });
    });
    return () => {
      stale = true;
    };
  }, [profileId, enabled, reread]);
  // `loaded &&`: with no chat open, profileId and loaded?.profileId are both undefined.
  return loaded && loaded.profileId === profileId ? loaded : { replies: undefined, error: undefined };
}

/**
 * The composer's quick replies, for the message box `inputRef` that holds `text`, in the chat with `profileId`'s number.
 * The box keeps the focus and works the list (aria-activedescendant): ↑ and ↓ move, Enter picks, Esc closes.
 */
export function useQuickReplies(profileId: string | undefined, text: string, setText: (text: string) => void, inputRef: RefObject<HTMLElement>) {
  const listId = useId();
  const [focused, setFocused] = useState(false);
  // The button opens the list on the message as it is, and typing closes it. Esc closes it for the `/…` being typed.
  const [buttonAt, setButtonAt] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState({ query: '', index: 0 });

  const query = slashQuery(text);
  if (dismissed && query === undefined) setDismissed(false);
  const open = !!profileId && focused && (buttonAt === text || (query !== undefined && !dismissed));
  const { replies, error } = useQuickReplyList(profileId, open);
  const shown = replies ? matchQuickReplies(replies, query ?? '') : [];
  const index = active.query === (query ?? '') ? Math.min(active.index, shown.length - 1) : 0;
  const optionId = (i: number) => `${listId}-${i}`;
  const activeId = open && shown.length ? optionId(index) : undefined;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  const close = () => {
    setButtonAt(null);
    setDismissed(true); // undone at once unless the message is a `/…`
  };
  /** In place of the `/…`; from the button, after what is written. */
  const pick = (reply: QuickReply) => {
    setText(query !== undefined ? reply.message : text && !/\s$/.test(text) ? `${text} ${reply.message}` : text + reply.message);
    close();
  };
  const toggle = () => {
    if (open) return close();
    setButtonAt(text);
    setDismissed(false);
    inputRef.current?.focus();
  };
  /** The message box's keys while the list is open: true for the ones it took. */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!open) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (shown.length) setActive({ query: query ?? '', index: (index + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length });
    } else if (e.key === 'Enter' && !e.shiftKey) {
      // Never a send: a `/…` that matches nothing goes out only after Esc.
      if (shown[index]) pick(shown[index]);
    } else if (e.key === 'Escape') {
      close();
    } else {
      return false;
    }
    e.preventDefault();
    return true;
  };

  return {
    open, replies, error, shown, index, query, listId, optionId, pick, toggle, onKeyDown,
    /** For the message box, a textarea (a textbox: no combobox role on it). */
    inputProps: {
      'aria-autocomplete': 'list' as const,
      'aria-haspopup': 'listbox' as const,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': activeId,
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
    },
  };
}

/** The list above the message box. `manageHref`: where an owner or admin adds the number's first quick reply. */
export function QuickReplyList({ quick, manageHref }: { quick: ReturnType<typeof useQuickReplies>; manageHref?: string }) {
  if (!quick.open) return null;
  const { replies, error, shown, index } = quick;
  return (
    // A click in it leaves the focus in the message box, which works the list.
    <div
      className="absolute inset-x-4 bottom-full z-20 mb-2 overflow-hidden rounded-2xl border border-border bg-card shadow-xl"
      onMouseDown={(e) => e.preventDefault()}
    >
      <p className="flex justify-between gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
        <span className="font-medium">Quick replies</span>
        <span className="hidden md:inline">↑ ↓ to choose · Enter to insert · Esc to close</span>
      </p>
      {shown.length > 0 ? (
        <ul id={quick.listId} role="listbox" aria-label="Quick replies" className="max-h-64 overflow-y-auto py-1">
          {shown.map((reply, i) => (
            <li
              key={reply.id}
              id={quick.optionId(i)}
              role="option"
              aria-selected={i === index}
              onClick={() => quick.pick(reply)}
              className={`cursor-pointer px-3 py-2 ${i === index ? 'bg-secondary' : 'hover:bg-secondary/50'}`}
            >
              <span className="flex items-baseline gap-2">
                <span className="shrink-0 font-mono text-xs text-primary">/{bare(reply.shortcut)}</span>
                <span className="truncate text-sm font-medium text-foreground">{reply.title}</span>
              </span>
              <span className="block truncate text-xs text-muted-foreground">{reply.message}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status" className="px-3 py-3 text-sm text-muted-foreground">
          {error ? error : !replies ? 'Loading quick replies…' : replies.length ? `No quick reply matches /${quick.query}.` : 'This number has no quick replies yet.'}
          {replies?.length === 0 && manageHref && (
            <>
              {' '}
              <Link href={manageHref} className="font-medium text-primary underline-offset-4 hover:underline">
                Add quick replies
              </Link>
            </>
          )}
        </p>
      )}
    </div>
  );
}

const EMPTY_FORM = { shortcut: '', title: '', message: '' };

/**
 * The Templates page's Quick replies tab: the quick replies of the number picked in `numberPicker`. An owner or admin
 * (`admin`) adds, changes and deletes them; the API refuses anyone else.
 */
export function QuickRepliesManager({ profileId, admin, numberPicker }: { profileId: string; admin: boolean; numberPicker: ReactNode }) {
  const { toast } = useToast();
  const [reread, setReread] = useState(0);
  const { replies, error } = useQuickReplyList(profileId, true, reread);
  // The form: null when closed, without an id for a new quick reply.
  const [editing, setEditing] = useState<{ id?: string } | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fieldId = useId();

  const openForm = (reply?: QuickReply) => {
    setEditing({ id: reply?.id });
    setForm(reply ? { shortcut: reply.shortcut, title: reply.title, message: reply.message } : EMPTY_FORM);
    setFormError(null);
  };

  const save = async () => {
    const body = { shortcut: form.shortcut.trim(), title: form.title.trim(), message: form.message.trim() };
    if (!body.shortcut || !body.title || !body.message) return setFormError('Fill in the shortcut, the title and the message.');
    if (/\s/.test(body.shortcut)) return setFormError('A shortcut is one word, with no spaces.');
    setSaving(true);
    const res = editing?.id ? await api.updateQuickReply(editing.id, body) : await api.createQuickReply({ profileId, ...body });
    setSaving(false);
    if (res.error) return setFormError(res.error); // a shortcut the number already has: the server says so
    toast({ title: editing?.id ? 'Quick reply saved' : 'Quick reply added' });
    setEditing(null);
    setReread((n) => n + 1);
  };

  const remove = async (reply: QuickReply) => {
    if (!confirm(`Delete the quick reply ${reply.shortcut}?`)) return;
    const res = await api.deleteQuickReply(reply.id);
    if (res.error) return toast({ title: 'Could not delete the quick reply', description: res.error, variant: 'destructive' });
    toast({ title: 'Quick reply deleted' });
    setReread((n) => n + 1);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        {numberPicker}
        <p className="flex-1 text-sm text-muted-foreground">
          Agents type <kbd className="rounded border border-border px-1 font-mono">/</kbd> in a chat&apos;s message box to insert
          one of the number&apos;s quick replies.
        </p>
        {admin && (
          <Button onClick={() => openForm()} className="cursor-pointer gap-2">
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add quick reply
          </Button>
        )}
      </div>

      {error ? (
        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          {error}
        </p>
      ) : !replies ? (
        <div className="space-y-2">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-16 rounded-xl" />
          ))}
        </div>
      ) : replies.length === 0 ? (
        <div className="rounded-2xl border border-border bg-card p-12 text-center">
          <h3 className="mb-2 text-lg font-semibold text-foreground">No quick replies yet</h3>
          <p className="text-muted-foreground">
            {admin ? 'Add the answers your agents give most often.' : 'An owner or admin adds them.'}
          </p>
        </div>
      ) : (
        <ul aria-label="Quick replies" className="divide-y divide-border rounded-xl border border-border bg-card">
          {replies.map((reply) => (
            <li key={reply.id} className="flex items-start gap-4 p-4">
              {/* A column of its own, so that the titles line up whatever each shortcut's length. */}
              <div className="w-24 shrink-0 sm:w-36">
                <code className="mt-0.5 inline-block max-w-full break-all rounded bg-secondary px-2 py-0.5 font-mono text-xs text-primary">{reply.shortcut}</code>
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-medium text-foreground">{reply.title}</p>
                <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-sm text-muted-foreground">{reply.message}</p>
              </div>
              {admin && (
                <div className="flex shrink-0 gap-1">
                  <Button variant="ghost" size="sm" className="h-8 w-8 cursor-pointer p-0" aria-label={`Edit ${reply.shortcut}`} onClick={() => openForm(reply)}>
                    <Pencil className="h-4 w-4" aria-hidden="true" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 w-8 cursor-pointer p-0 text-destructive hover:text-destructive"
                    aria-label={`Delete ${reply.shortcut}`}
                    onClick={() => void remove(reply)}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-[560px]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <DialogHeader>
              <DialogTitle>{editing?.id ? 'Edit quick reply' : 'Add quick reply'}</DialogTitle>
              <DialogDescription>Agents type its shortcut after a / in a chat&apos;s message box, or search its title.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-shortcut`} className="text-sm font-medium text-foreground">Shortcut</label>
                <Input
                  id={`${fieldId}-shortcut`}
                  placeholder="/hours"
                  maxLength={50}
                  value={form.shortcut}
                  onChange={(e) => setForm((f) => ({ ...f, shortcut: e.target.value }))}
                />
                <p className="text-xs text-muted-foreground">One word, with or without the /. Each of the number&apos;s quick replies has its own.</p>
              </div>
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-title`} className="text-sm font-medium text-foreground">Title</label>
                <Input
                  id={`${fieldId}-title`}
                  placeholder="Opening hours"
                  maxLength={100}
                  value={form.title}
                  onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                />
              </div>
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-message`} className="text-sm font-medium text-foreground">Message</label>
                <Textarea
                  id={`${fieldId}-message`}
                  placeholder="We are open 8 to 9, Monday to Saturday."
                  maxLength={4096}
                  rows={5}
                  value={form.message}
                  onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))}
                />
              </div>
              {formError && (
                <p role="alert" className="text-sm text-destructive">
                  {formError}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditing(null)} className="cursor-pointer">
                Cancel
              </Button>
              <Button type="submit" disabled={saving} className="cursor-pointer">
                {saving ? 'Saving…' : editing?.id ? 'Save' : 'Add'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
