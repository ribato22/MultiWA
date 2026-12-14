// LOG_LEVEL and LOG_FORMAT for the API and the worker (docs/18, "Logging").
import { format } from 'util';
import { ConsoleLogger, Logger, LogLevel } from '@nestjs/common';
import { redactLogText } from './sentry';

export type AppLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** LOG_LEVEL: the least severe level logged, `debug`, `info` (the default), `warn` or `error`. */
export function logLevel(raw = process.env.LOG_LEVEL): AppLogLevel {
  const level = raw?.trim().toLowerCase() || 'info';
  if (level === 'debug' || level === 'info' || level === 'warn' || level === 'error') return level;
  throw new Error(`LOG_LEVEL is "${raw}": use debug, info, warn or error`);
}

/** LOG_FORMAT: `json` for one JSON object per line, `text` (the default) for readable lines. */
export function logAsJson(raw = process.env.LOG_FORMAT): boolean {
  const value = raw?.trim().toLowerCase() || 'text';
  if (value === 'text' || value === 'json') return value === 'json';
  throw new Error(`LOG_FORMAT is "${raw}": use text or json`);
}

const NEST_LEVELS: LogLevel[] = ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'];
const LEAST: Record<AppLogLevel, LogLevel> = { debug: 'verbose', info: 'log', warn: 'warn', error: 'error' };

// A line's text, or an error's stack, without phone numbers, chat ids or emails.
const redactLogValue = (value: any): any =>
  typeof value === 'string' ? redactLogText(value) : value instanceof Error ? redactLogText(value.stack ?? value.message) : value;

/** Nest's ConsoleLogger, but its info, warn, error and fatal lines name no phone number, chat id or email. */
class AppLogger extends ConsoleLogger {
  override log(message: any, ...rest: any[]) { super.log(redactLogValue(message), ...rest.map(redactLogValue)); }
  override warn(message: any, ...rest: any[]) { super.warn(redactLogValue(message), ...rest.map(redactLogValue)); }
  override error(message: any, ...rest: any[]) { super.error(redactLogValue(message), ...rest.map(redactLogValue)); }
  override fatal(message: any, ...rest: any[]) { super.fatal(redactLogValue(message), ...rest.map(redactLogValue)); }
}

/**
 * Fastify's request log fields, as its own serializer writes them, with the url's phone numbers, chat ids and
 * emails left out (GET /customers/by-phone/:phone runs for every chat the dashboard opens).
 */
export function requestLogFields(req: { method: string; url: string; headers?: Record<string, unknown>; host?: string; ip?: string; socket?: { remotePort?: number } }) {
  let url = req.url;
  try {
    url = decodeURIComponent(url);
  } catch {
    // A malformed escape: the url as it came.
  }
  return {
    method: req.method,
    url: redactLogText(url),
    version: req.headers?.['accept-version'] as string | undefined,
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/**
 * Makes every Nest logger in this process follow LOG_LEVEL and LOG_FORMAT, and sends console.* through
 * the same logger, so the engines' console lines (and a library's) are filtered and formatted alike. Only
 * debug lines may name a phone number, a chat id or an email (docs/18): the others are redacted.
 */
export function useAppLogger(env: NodeJS.ProcessEnv = process.env): ConsoleLogger {
  const logger = new AppLogger({
    logLevels: NEST_LEVELS.slice(NEST_LEVELS.indexOf(LEAST[logLevel(env.LOG_LEVEL)])),
    json: logAsJson(env.LOG_FORMAT),
  });
  Logger.overrideLogger(logger);
  // ponytail: console.* is rerouted rather than the engines' ~100 console calls rewritten; give the
  // adapters a Logger of their own when they are next reworked, and drop this. It cannot loop:
  // ConsoleLogger writes to process.stdout and process.stderr, not to console.
  console.debug = (...args: unknown[]) => logger.debug(format(...args), 'console');
  console.log = console.info = (...args: unknown[]) => logger.log(format(...args), 'console');
  console.warn = (...args: unknown[]) => logger.warn(format(...args), 'console');
  console.error = (...args: unknown[]) => logger.error(format(...args), 'console');
  return logger;
}
