// The compose files run the release images of MULTIWA_VERSION, whose default is this checkout's release: a checkout of
// a tag runs that tag's images, so a version bump must move the default too. docker-compose.build.yml builds them from
// the checkout instead. The api and the worker get every variable in .env, so a setting the files do not list (SMTP_*,
// DURABLE_SEND, MEDIA_ALLOW_PRIVATE_TARGETS, ...) still reaches them. In production only Caddy publishes a port: the api
// trusts the forwarded address of anything on its Docker network (TRUST_PROXY).
import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { composeService, readCompose } from './testing/compose';

const { version } = JSON.parse(readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));

describe.each(['docker-compose.yml', 'docker-compose.production.yml'])('%s', (file) => {
  it.each(['api', 'worker', 'admin'])('runs the %s release image of this checkout, and builds none', (name) => {
    const service = composeService(file, name);
    expect(service).toContain(`image: ghcr.io/ribato22/multiwa-${name}:\${MULTIWA_VERSION:-${version}}`);
    expect(service).not.toMatch(/^ {4}build:/m);
  });

  it.each(['api', 'worker'])('gives the %s every variable in .env', (name) => {
    expect(composeService(file, name)).toMatch(/^ {4}env_file:/m);
  });
});

it('docker-compose.build.yml builds the three images from the checkout, under tags of their own', () => {
  for (const name of ['api', 'worker', 'admin']) {
    const service = composeService('docker-compose.build.yml', name);
    expect(service).toContain(`image: multiwa-${name}:local`);
    expect(service).toContain(`dockerfile: docker/Dockerfile.${name}`);
  }
});

it("docker-compose.production.yml publishes no port but Caddy's", () => {
  const text = readCompose('docker-compose.production.yml');
  const section = text.slice(text.search(/^services:/m), text.search(/^volumes:/m));
  const services = [...section.matchAll(/^ {2}([a-z][\w-]*):\s*$/gm)].map((m) => m[1]);
  expect(services).toEqual(['postgres', 'redis', 'api', 'worker', 'admin', 'caddy']);
  for (const name of services.filter((s) => s !== 'caddy')) {
    expect(composeService('docker-compose.production.yml', name), name).not.toMatch(/^ {4}ports:/m);
  }
});
