// TRUST_PROXY: which address the API takes as the client's.
//
// The global ThrottlerGuard keys a signed-out call, and the sign-in lockout every wrong password, on req.ip. Behind
// nginx without trustProxy that is nginx's address for every caller, so all of them shared one count.
// Trusting X-Forwarded-For too far is worse: the caller could pick its own address.

import { describe, it, expect } from 'vitest';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { requestIdOf, trustProxySetting } from './app.factory';

const NGINX = '172.18.0.5'; // a Docker network address, inside 172.16.0.0/12
const CLIENT = '198.51.100.7';

async function clientIp(trustProxy: ReturnType<typeof trustProxySetting>, peer: string, forwardedFor: string): Promise<string> {
  const app = new FastifyAdapter({ trustProxy }).getInstance();
  app.get('/ip', async (req) => req.ip);
  const res = await app.inject({ method: 'GET', url: '/ip', remoteAddress: peer, headers: { 'x-forwarded-for': forwardedFor } });
  await app.close();
  return res.body;
}

describe('trustProxySetting', () => {
  it('trusts no proxy unless TRUST_PROXY is set', async () => {
    expect(trustProxySetting(undefined)).toBe(false);
    expect(trustProxySetting(' ')).toBe(false);
    expect(trustProxySetting('false')).toBe(false);
    expect(await clientIp(trustProxySetting(undefined), NGINX, CLIENT)).toBe(NGINX);
  });

  it('takes the address the listed proxy appended, not one the caller wrote', async () => {
    // nginx appends $remote_addr to whatever X-Forwarded-For the caller sent.
    expect(await clientIp(trustProxySetting('172.16.0.0/12'), NGINX, `203.0.113.66, ${CLIENT}`)).toBe(CLIENT);
  });

  it('trusts one hop only, so a caller inside the proxy range cannot pick its address either', async () => {
    // Fastify's own list form walks on through every listed hop and would answer 203.0.113.66.
    expect(await clientIp(trustProxySetting('172.16.0.0/12'), NGINX, '203.0.113.66, 172.20.0.7')).toBe('172.20.0.7');
  });

  it('ignores X-Forwarded-For from a peer that is not a listed proxy', async () => {
    expect(await clientIp(trustProxySetting('172.16.0.0/12, 127.0.0.1'), CLIENT, '203.0.113.66')).toBe(CLIENT);
  });

  it('refuses a value that is not an address list, instead of silently trusting nothing or everything', () => {
    // A hop count is what `trust proxy` takes elsewhere; Fastify 5 ignores a number.
    for (const value of ['1', 'true', 'uniquelocal', '172.16.0.0/12,nginx']) {
      expect(() => trustProxySetting(value)).toThrow(/TRUST_PROXY/);
    }
  });
});

// X-Request-Id: the id in Fastify's log lines for a request, and in its response.
describe('requestIdOf', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("keeps a proxy's or a caller's tidy id", () => {
    expect(requestIdOf('3f2b9c1d0e7a46c58b1d2e3f4a5b6c7d')).toBe('3f2b9c1d0e7a46c58b1d2e3f4a5b6c7d'); // nginx's $request_id
    expect(requestIdOf('edge-7f3a.42:1_x')).toBe('edge-7f3a.42:1_x');
    expect(requestIdOf('a'.repeat(128))).toBe('a'.repeat(128));
  });

  it('makes a UUID when there is none, or it is not tidy', () => {
    for (const header of [undefined, '', 'a b', 'a,b', '<script>', 'café', 'a'.repeat(129), ['a', 'b']]) {
      expect(requestIdOf(header)).toMatch(UUID);
    }
    expect(requestIdOf(undefined)).not.toBe(requestIdOf(undefined));
  });
});
