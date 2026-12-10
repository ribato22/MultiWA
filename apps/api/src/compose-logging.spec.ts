// LOG_LEVEL and LOG_FORMAT reach the api and the worker in every compose file. A setting the compose
// file does not pass does nothing: LOG_LEVEL was documented for years and reached neither.
import { describe, it, expect } from 'vitest';
import { composeService } from './testing/compose';

describe.each(['docker-compose.yml', 'docker-compose.production.yml', 'docker-compose.dev.yml'])('%s', (file) => {
  it('passes LOG_LEVEL and LOG_FORMAT to the api and the worker', () => {
    expect(composeService(file, 'api'), `${file} has no api service`).not.toBeNull();
    for (const name of ['api', 'worker']) {
      const service = composeService(file, name);
      if (!service) continue; // the dev file has no worker
      expect(service, `${file} ${name}`).toContain('LOG_LEVEL: ${LOG_LEVEL:-info}');
      expect(service, `${file} ${name}`).toContain('LOG_FORMAT: ${LOG_FORMAT:-text}');
    }
  });
});
