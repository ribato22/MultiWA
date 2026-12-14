// Failed sign-ins per key: an account and an address, an account, or a user's 2FA codes. The per-address throttle on the
// sign-in routes lets many addresses share the guessing of one account's password, or of its 2FA code (10^6 codes, 3
// of them right at any time). Past the cap the key takes no further try until its window ends; a right answer clears it.
// ponytail: counted in this process, like the pending 2FA sign-ins; with several API replicas each counts its own.
import { HttpException, HttpStatus } from '@nestjs/common';

const WINDOW_MS = 15 * 60 * 1000;
/** Keys a caller can make up (any email) are capped, so the table cannot grow without end. */
const MAX_KEYS = 10_000;

export class FailedSignIns {
  private readonly tries = new Map<string, { count: number; until: number }>();

  /** `max` failures per window, 15 minutes unless given. OWASP ASVS 2.2.1 allows at most 100 an hour. */
  constructor(
    private readonly max: number,
    private readonly windowMs = WINDOW_MS,
  ) {}

  /**
   * Counts a try for `key`, or throws 429 when it has used up its tries. A right answer then calls clear(). Counted
   * before the answer is checked, so tries sent at once cannot all slip under the cap.
   */
  attempt(key: string, now = Date.now()): void {
    const entry = this.tries.get(key);
    if (entry && entry.until > now) {
      if (entry.count >= this.max) {
        const minutes = Math.ceil((entry.until - now) / 60_000);
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'TOO_MANY_FAILED_SIGN_INS',
            message: `Too many failed sign-ins for this account. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      entry.count += 1;
      return;
    }
    this.tries.delete(key);
    if (this.tries.size >= MAX_KEYS) {
      for (const [k, e] of this.tries) if (e.until <= now) this.tries.delete(k);
      if (this.tries.size >= MAX_KEYS) this.tries.delete(this.tries.keys().next().value as string);
    }
    this.tries.set(key, { count: 1, until: now + this.windowMs });
  }

  clear(key: string): void {
    this.tries.delete(key);
  }
}

/**
 * The addresses each account signed in from lately, its last 5, so that wrong passwords sent from elsewhere cannot lock
 * it out there. Only a right password adds one. At most 10,000 accounts, the oldest forgotten first.
 * ponytail: in this process; a restart forgets them, and the account's next sign-in adds its address back.
 */
export class KnownAddresses {
  private readonly byAccount = new Map<string, string[]>();

  has(account: string, address: string): boolean {
    return this.byAccount.get(account)?.includes(address) ?? false;
  }

  add(account: string, address: string): void {
    const addresses = [...(this.byAccount.get(account) ?? []).filter((a) => a !== address), address].slice(-5);
    this.byAccount.delete(account);
    this.byAccount.set(account, addresses);
    if (this.byAccount.size > MAX_KEYS) this.byAccount.delete(this.byAccount.keys().next().value as string);
  }
}
