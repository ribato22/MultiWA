// packages/engine-runtime/src/sessions-dir.ts
//
// Where the engines keep each profile's WhatsApp session. One default for every reader and writer, in the api and the
// worker alike: with SESSIONS_DIR unset, the engine managers wrote the sessions to ./sessions, but looked for them in
// /data/sessions at start, so no profile reconnected by itself after a restart.

/** SESSIONS_DIR, or ./sessions (in the working directory) when it is unset or empty. */
export function sessionsDir(): string {
  return process.env.SESSIONS_DIR || './sessions';
}
