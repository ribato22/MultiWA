'use client';

// A forgotten password: the server emails a link that works once, for an hour. A server that sends no email says so,
// and the person asks their organization's owner or an admin for the link instead.
import { useState } from 'react';
import Link from 'next/link';
import { Loader2, MailCheck, UserRoundCog } from 'lucide-react';
import { api } from '@/lib/api';
import { AUTH_BUTTON, AUTH_INPUT, AuthCard, AuthError } from '@/components/auth-card';

export default function ForgotPasswordPage() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [answer, setAnswer] = useState<{ to: string; email: boolean } | null>(null);

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const to = String(new FormData(e.currentTarget).get('email') ?? '').trim();
    setLoading(true);
    setError('');
    const res = await api.forgotPassword(to);
    setLoading(false);
    if (res.error || !res.data) {
      setError(res.error ?? 'The request failed: try again');
      return;
    }
    setAnswer({ to, email: res.data.email });
  };

  return (
    <AuthCard>
      {answer ? (
        <div role="status" className="text-center">
          <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-primary/15 border border-primary/30 text-primary flex items-center justify-center">
            {answer.email ? <MailCheck className="w-7 h-7" aria-hidden="true" /> : <UserRoundCog className="w-7 h-7" aria-hidden="true" />}
          </div>
          {answer.email ? (
            <>
              <h1 className="text-2xl font-bold text-foreground mb-2">Check your email</h1>
              <p className="text-muted-foreground">
                If an account uses <span className="font-medium text-foreground break-all">{answer.to}</span>, a link to choose a
                new password is on its way. It works once, within an hour.
              </p>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-bold text-foreground mb-2">Ask for a reset link</h1>
              <p className="text-muted-foreground">
                This server sends no email. Ask your organization&apos;s owner or an admin for a reset link: they make one in
                Settings → Team.
              </p>
            </>
          )}
        </div>
      ) : (
        <>
          <h1 className="text-2xl font-bold text-foreground mb-2">Forgot your password?</h1>
          <p className="text-muted-foreground mb-8">Enter your email address, and we&apos;ll send you a link to choose a new one.</p>
          {error && <AuthError>{error}</AuthError>}
          <form onSubmit={submit} className="space-y-5">
            <div>
              <label htmlFor="email" className="block text-sm font-medium text-foreground mb-2">
                Email address
              </label>
              <input id="email" type="email" name="email" required autoComplete="email" className={AUTH_INPUT} placeholder="you@company.com" />
            </div>
            <button type="submit" disabled={loading} className={AUTH_BUTTON}>
              {loading ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-5 h-5 mw-spin" aria-hidden="true" />
                  Sending…
                </span>
              ) : (
                'Send reset link'
              )}
            </button>
          </form>
        </>
      )}
      <p className="mt-6 text-center text-sm">
        <Link href="/auth/login" className="text-primary hover:text-primary/80 font-medium">
          Back to sign in
        </Link>
      </p>
    </AuthCard>
  );
}
