// The api reads CORS_ORIGINS and DEFAULT_ENGINE. Each compose file lists a service's environment explicitly, so a
// variable it does not pass never reaches the container: both did nothing in the production stack, whose api got
// WHATSAPP_ENGINE instead, a variable nothing reads.
import { describe, it, expect } from 'vitest';
import { composeService, readCompose } from './testing/compose';

describe.each(['docker-compose.yml', 'docker-compose.production.yml'])('%s', (file) => {
  it('passes CORS_ORIGINS and DEFAULT_ENGINE to the api', () => {
    const api = composeService(file, 'api');
    expect(api, `${file} has no api service`).not.toBeNull();
    expect(api).toMatch(/^ +CORS_ORIGINS: \$\{CORS_ORIGINS:-[^}]+\}$/m);
    expect(api).toMatch(/^ +DEFAULT_ENGINE: \$\{DEFAULT_ENGINE:-whatsapp-web-js\}$/m);
  });

  it('passes DEFAULT_ENGINE to the worker', () => {
    expect(composeService(file, 'worker')).toMatch(/^ +DEFAULT_ENGINE: \$\{DEFAULT_ENGINE:-whatsapp-web-js\}$/m);
  });

  it('sets no WHATSAPP_ENGINE, which nothing reads', () => {
    expect(readCompose(file)).not.toContain('WHATSAPP_ENGINE');
  });
});
