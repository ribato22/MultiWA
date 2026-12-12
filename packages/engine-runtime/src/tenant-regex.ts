// A pattern a tenant saves (an automation's regex trigger, or a message_matches condition) runs on every inbound
// message, in the process that hosts every WhatsApp session. One that backtracks badly on some text, such as ^(a+)+$,
// stalls them all (ReDoS): 28 characters already take over a second. safe-regex2, which Fastify's router uses for the
// same purpose, refuses a repetition inside a repetition; the API refuses such a pattern when it is saved, and a pattern
// saved before that matches nothing. Only the start of a message is tested.
import safeRegex from 'safe-regex2';

/** The longest pattern a tenant may save. */
export const MAX_TENANT_PATTERN = 200;
/** How much of a message a tenant's pattern is tested against. */
export const MAX_TENANT_REGEX_INPUT = 4096;

/** Why a tenant's pattern cannot be saved, or null when it can. */
export function unsafePatternReason(pattern: unknown, flags?: unknown): string | null {
  if (typeof pattern !== 'string' || pattern === '') return 'The pattern is empty';
  if (pattern.length > MAX_TENANT_PATTERN) return `The pattern is longer than ${MAX_TENANT_PATTERN} characters`;
  if (flags != null && typeof flags !== 'string') return 'The flags must be text, such as "i"';
  try {
    new RegExp(pattern, (flags as string | undefined) ?? 'i');
  } catch (e) {
    return `Invalid pattern: ${(e as Error).message}`;
  }
  if (!safeRegex(pattern)) {
    return 'The pattern repeats a repetition, such as (a+)+, or repeats too often; it could take very long on some messages';
  }
  return null;
}

const compiled = new Map<string, RegExp | null>();

/**
 * The tenant's pattern compiled, or null when it is not safe to run. `g` and `y` are dropped: they make test() depend on
 * the text tested before. Compiled once.
 */
export function tenantRegex(pattern: unknown, flags?: unknown): RegExp | null {
  const key = `${String(flags ?? 'i')}/${String(pattern)}`;
  let regex = compiled.get(key);
  if (regex === undefined) {
    regex = unsafePatternReason(pattern, flags) ? null : new RegExp(pattern as string, String(flags ?? 'i').replace(/[gy]/g, ''));
    if (compiled.size >= 1000) compiled.delete(compiled.keys().next().value as string);
    compiled.set(key, regex);
  }
  return regex;
}

/** Whether the start of `text` matches the tenant's pattern. An unsafe or invalid pattern matches nothing. */
export function testTenantRegex(pattern: unknown, flags: unknown, text: string): boolean {
  return tenantRegex(pattern, flags)?.test(text.slice(0, MAX_TENANT_REGEX_INPUT)) ?? false;
}
