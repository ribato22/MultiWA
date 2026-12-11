// LOG_LEVEL and LOG_FORMAT for the API and the worker (docs/18, "Logging").
import { format } from 'util';
import { ConsoleLogger, Logger, LogLevel } from '@nestjs/common';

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

/**
 * Makes every Nest logger in this process follow LOG_LEVEL and LOG_FORMAT, and sends console.* through
 * the same logger, so the engines' console lines (and a library's) are filtered and formatted alike.
 */
export function useAppLogger(env: NodeJS.ProcessEnv = process.env): ConsoleLogger {
  const logger = new ConsoleLogger({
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
