// One sessions directory for every reader and writer. With SESSIONS_DIR unset, the engine managers wrote the sessions
// to ./sessions but looked for them in /data/sessions at start, so no profile reconnected by itself after a restart.
import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionsDir } from '@multiwa/engine-runtime';

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');

describe('sessionsDir', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is SESSIONS_DIR when it is set', () => {
    vi.stubEnv('SESSIONS_DIR', '/data/sessions');
    expect(sessionsDir()).toBe('/data/sessions');
  });

  it.each([undefined, ''])('is ./sessions when SESSIONS_DIR is %j', (value) => {
    vi.stubEnv('SESSIONS_DIR', value);
    expect(sessionsDir()).toBe('./sessions');
  });

  it.each(['apps/api/src/modules/profiles/engine-manager.service.ts', 'apps/worker/src/engine/engine-manager.service.ts'])(
    '%s looks for the sessions where it writes them: through sessionsDir, with no default of its own',
    (file) => {
      const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
      expect(source).not.toMatch(/process\.env\.SESSIONS_DIR/);
      expect(source.match(/sessionsDir\(\)/g)).toHaveLength(3); // hasValidSession, autoReconnectProfiles, createEngine
    },
  );
});
