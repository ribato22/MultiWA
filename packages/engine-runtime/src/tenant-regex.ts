// A pattern a tenant saves (an automation's regex trigger, or a message_matches condition) runs on every inbound
// message, in the process that hosts every WhatsApp session. One that backtracks badly on some text, such as ^(a+)+$,
// stalls them all (ReDoS): 28 characters already take over a second. safe-regex2, which Fastify's router uses for the
// same purpose, refuses a repetition inside a repetition; the API refuses such a pattern when it is saved, and a pattern
// saved before that matches nothing. Only the start of a message is tested.
//
// safe-regex2 cannot find every such pattern: ^(\w|\d)*$ passes it and runs for seconds on 30 digits, and .*.*.*=x on
// 500 characters. So a pattern also runs in a vm script, which V8 stops at TENANT_REGEX_TIMEOUT_MS, and one stopped
// MAX_TIMEOUTS times is off.
import vm from 'node:vm';
import { Logger } from '@nestjs/common';
import safeRegex from 'safe-regex2';

/** The longest pattern a tenant may save. */
export const MAX_TENANT_PATTERN = 200;
/** How much of a message a tenant's pattern is tested against. */
export const MAX_TENANT_REGEX_INPUT = 4096;
/** How long a tenant's pattern may run on one message. A match takes microseconds; a pattern that backtracks runs on. */
export const TENANT_REGEX_TIMEOUT_MS = 50;
/** A pattern stopped this often matches nothing until the process restarts. More than one: a busy host can stall once. */
const MAX_TIMEOUTS = 3;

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
const timeouts = new Map<string, number>();
const logger = new Logger('TenantRegex');
const keyOf = (pattern: unknown, flags: unknown) => `${String(flags ?? 'i')}/${String(pattern)}`;
// ponytail: V8 starts a watchdog per run, about 0.1 to 0.3 ms; run a message's patterns in one script if that adds up.
const sandbox = vm.createContext({ re: null, text: '' });
const exec = new vm.Script('re.exec(text)');

/**
 * The tenant's pattern compiled, or null when it is not safe to run. `g` and `y` are dropped: they make test() depend on
 * the text tested before. Compiled once.
 */
export function tenantRegex(pattern: unknown, flags?: unknown): RegExp | null {
  const key = keyOf(pattern, flags);
  let regex = compiled.get(key);
  if (regex === undefined) {
    regex = unsafePatternReason(pattern, flags) ? null : new RegExp(pattern as string, String(flags ?? 'i').replace(/[gy]/g, ''));
    if (compiled.size >= 1000) compiled.delete(compiled.keys().next().value as string);
    compiled.set(key, regex);
  }
  return regex;
}

/**
 * The tenant's pattern run on the start of `text`: its match, null when it does not match (or is not safe to run), or
 * 'timeout' when it ran past TENANT_REGEX_TIMEOUT_MS and was stopped.
 */
export function matchTenantRegex(pattern: unknown, flags: unknown, text: string): RegExpExecArray | null | 'timeout' {
  const regex = tenantRegex(pattern, flags);
  if (!regex) return null;
  sandbox.re = regex;
  sandbox.text = text.slice(0, MAX_TENANT_REGEX_INPUT);
  try {
    return exec.runInContext(sandbox, { timeout: TENANT_REGEX_TIMEOUT_MS }) as RegExpExecArray | null;
  } catch (e) {
    if ((e as { code?: string }).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
    const key = keyOf(pattern, flags);
    const count = (timeouts.get(key) ?? 0) + 1;
    timeouts.set(key, count);
    if (count >= MAX_TIMEOUTS) compiled.set(key, null);
    const shown = String(pattern).slice(0, MAX_TENANT_PATTERN).replace(/[\r\n]/g, '');
    logger.warn(
      `A pattern ran past ${TENANT_REGEX_TIMEOUT_MS} ms and was stopped (${count} of ${MAX_TIMEOUTS}${count >= MAX_TIMEOUTS ? ': it now matches nothing until a restart' : ''}): ${shown}`,
    );
    return 'timeout';
  } finally {
    sandbox.re = null;
    sandbox.text = '';
  }
}

/** Whether the start of `text` matches the tenant's pattern. An unsafe or invalid pattern, or one stopped, matches nothing. */
export function testTenantRegex(pattern: unknown, flags: unknown, text: string): boolean {
  const match = matchTenantRegex(pattern, flags, text);
  return match !== null && match !== 'timeout';
}
