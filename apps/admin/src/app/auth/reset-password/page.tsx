'use client';

// A reset link's page. Its token is in the fragment (#token=…), which the browser sends to no server. The new password
// works at once, and every device signed in to the account is signed out.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { AUTH_BUTTON, AUTH_INPUT, AuthCard, AuthError } from '@/components/auth-card';

const NEW_LINK = (
  <Link href="/auth/forgot-password" className="font-medium underline underline-offset-2">
    Ask for a new link
  </Link>
);

export default function ResetPasswordPage() {
  // undefined until the page has read its address; null when the address has no token.
  const [token, setToken] = useState<string | null>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // The server refused the link itself (used, expired or unknown): the way on is a new one.
  const [spent, setSpent] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    setToken(new URLSearchParams(window.location.hash.slice(1)).get('token') || null);
  }, []);

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const password = String(form.get('password') ?? '');
    if (password !== form.get('confirm')) {
      setError('The two passwords are not the same.');
      setSpent(false);
      return;
    }
    setLoading(true);
    setError('');
    const res = await api.resetPassword(token!, password);
    setLoading(false);
    if (res.error) {
      setError(res.error);
      setSpent(res.status === 400);
      return;
    }
    setDone(true);
  };

  if (token === undefined) return <AuthCard>{null}</AuthCard>;

  return (
    <AuthCard>
      {done ? (
        <div role="status" className="text-center">
          <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-primary/15 border border-primary/30 text-primary flex items-center justify-center">
            <CheckCircle2 className="w-7 h-7" aria-hidden="true" />
          </div>
          <h1 className="text-2xl font-bold text-foreground mb-2">Password changed</h1>
          <p className="text-muted-foreground mb-6">Sign in with your new password. Every device that was signed in to your account is signed out.</p>
          <Link href="/auth/login" className={`${AUTH_BUTTON} inline-block`}>
            Sign in
          </Link>
        </div>
      ) : !token ? (
        <div role="status">
          <h1 className="text-2xl font-bold text-foreground mb-2">This link is incomplete</h1>
          <p className="text-muted-foreground">Open the link from your email again, all of it. {NEW_LINK}</p>
        </div>
      ) : (
        <>
          <h1 className="text-2xl font-bold text-foreground mb-2">Choose a new password</h1>
          <p className="text-muted-foreground mb-8">At least 12 characters. Every device signed in to your account will be signed out.</p>
          {error && (
            <AuthError>
              {error}
              {spent && <p className="mt-2">{NEW_LINK}</p>}
            </AuthError>
          )}
          <form onSubmit={submit} className="space-y-5">
            <div>
              <label htmlFor="password" className="block text-sm font-medium text-foreground mb-2">
                New password
              </label>
              <input id="password" type="password" name="password" required minLength={12} autoComplete="new-password" className={AUTH_INPUT} />
            </div>
            <div>
              <label htmlFor="confirm" className="block text-sm font-medium text-foreground mb-2">
                New password, again
              </label>
              <input id="confirm" type="password" name="confirm" required minLength={12} autoComplete="new-password" className={AUTH_INPUT} />
            </div>
            <button type="submit" disabled={loading} className={AUTH_BUTTON}>
              {loading ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-5 h-5 mw-spin" aria-hidden="true" />
                  Saving…
                </span>
              ) : (
                'Set new password'
              )}
            </button>
          </form>
        </>
      )}
    </AuthCard>
  );
}
