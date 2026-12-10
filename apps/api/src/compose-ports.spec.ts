// Postgres and Redis publish their ports to this host's loopback only. Published on every interface, a server with
// no firewall in front (Docker's port rules go around ufw) offers the database under its default password, and
// Redis with none. The api and the worker reach both over the compose network, never through these ports.
import { describe, it, expect } from 'vitest';
import { composeService } from './testing/compose';

describe.each(['docker-compose.yml', 'docker-compose.dev.yml', 'docker-compose.production.yml'])('%s', (file) => {
  it.each(['postgres', 'redis'])('%s publishes on 127.0.0.1 or not at all', (name) => {
    const service = composeService(file, name);
    expect(service, `${file} has no ${name} service`).not.toBeNull();
    const ports = service!.match(/^ {6}- "[^"]+"$/gm)?.filter((line) => /\d+"$/.test(line)) ?? [];
    for (const port of ports) expect(port).toMatch(/^ {6}- "127\.0\.0\.1:/);
  });
});
