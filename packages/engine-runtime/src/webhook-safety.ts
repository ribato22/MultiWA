// MultiWA Gateway - Webhook / outbound-URL SSRF guard (shared engine runtime)
// packages/engine-runtime/src/webhook-safety.ts
//
// Tenant-controlled URLs (webhook targets, custom-AI endpoints) are fetched
// server-side, so without validation a tenant can point them at internal
// services — cloud metadata (169.254.169.254), other containers, admin panels
// on the Docker network, etc. This is a classic SSRF.
//
// Policy:
//   • Only http/https.
//   • Link-local addresses (cloud metadata among them) and the other metadata endpoints are ALWAYS blocked,
//     as is an IPv6 address that carries a blocked IPv4 one (IPv4-mapped, NAT64, 6to4).
//   • By default (WEBHOOK_ALLOW_PRIVATE_TARGETS != "true") loopback, private,
//     link-local and other reserved ranges are blocked — safe for public /
//     multi-tenant deployments. Every resolved A/AAAA address is checked, so a
//     hostname that maps to an internal IP is rejected too.
//   • Self-hosted operators who deliver to internal services (Chatwoot, Typebot,
//     n8n on the same network) set WEBHOOK_ALLOW_PRIVATE_TARGETS=true to allow
//     private/loopback targets. Metadata endpoints stay blocked even then.
//   • The legacy localhost -> host.docker.internal rewrite is applied ONLY when
//     private targets are allowed (it was the SSRF amplifier otherwise).
//
// A hostname can resolve to a public address when the URL is checked and to an internal one when it is dialed (DNS
// rebinding). So a tenant's URL is fetched with safeFetch, whose connections run the same check on the address they
// actually dial (guardedLookup), and which never follows a redirect.

import { lookup } from 'node:dns/promises';
import { lookup as dialLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIPv4, isIPv6, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookUrlError';
  }
}

// Always blocked, regardless of the private-targets flag: no webhook, bot or media server lives there.
const alwaysBlock = (() => {
  const bl = new BlockList();
  bl.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local: IMDS 169.254.169.254 (AWS/GCP/Azure/OCI), ECS 169.254.170.2
  bl.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata
  bl.addSubnet('fe80::', 10, 'ipv6'); // IPv6 link-local
  bl.addAddress('fd00:ec2::254', 'ipv6'); // AWS IMDS over IPv6
  return bl;
})();

// Blocked unless WEBHOOK_ALLOW_PRIVATE_TARGETS=true.
const privateBlock = (() => {
  const bl = new BlockList();
  // IPv4 loopback / private / link-local / reserved / test / multicast
  bl.addSubnet('0.0.0.0', 8, 'ipv4');
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('169.254.0.0', 16, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.0.0.0', 24, 'ipv4');
  bl.addSubnet('192.0.2.0', 24, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('198.18.0.0', 15, 'ipv4');
  bl.addSubnet('198.51.100.0', 24, 'ipv4');
  bl.addSubnet('203.0.113.0', 24, 'ipv4');
  bl.addSubnet('224.0.0.0', 4, 'ipv4');
  bl.addSubnet('240.0.0.0', 4, 'ipv4');
  // IPv6 loopback / unspecified / ULA / link-local / multicast / doc
  bl.addAddress('::1', 'ipv6');
  bl.addAddress('::', 'ipv6');
  bl.addSubnet('fc00::', 7, 'ipv6');
  bl.addSubnet('fe80::', 10, 'ipv6');
  bl.addSubnet('ff00::', 8, 'ipv6');
  bl.addSubnet('2001:db8::', 32, 'ipv6');
  bl.addSubnet('64:ff9b:1::', 48, 'ipv6'); // local-use NAT64 (RFC 8215): an IPv4 address of any kind behind it
  return bl;
})();

function allowPrivateTargets(): boolean {
  return process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS === 'true';
}

// dns.lookup can return IPv4-mapped IPv6 (::ffff:a.b.c.d); check the real v4.
function normalize(ip: string): { addr: string; family: 'ipv4' | 'ipv6' } {
  const mapped = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (mapped) return { addr: mapped[1], family: 'ipv4' };
  return { addr: ip, family: isIPv4(ip) ? 'ipv4' : 'ipv6' };
}

/** The 8 groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  let host: string;
  try {
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1); // canonical: hex groups, a dotted tail converted
  } catch {
    return null;
  }
  const [head, tail] = host.split('::');
  const groups = (part: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const a = groups(head);
  const b = tail === undefined ? [] : groups(tail);
  const all = tail === undefined ? a : [...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b];
  return all.length === 8 ? all : null;
}

/**
 * The IPv4 address an IPv6 address carries and reaches: IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d),
 * NAT64 (64:ff9b::a.b.c.d) or 6to4 (2002:aabb:ccdd::). A connection to it can end at that IPv4 address.
 */
function embeddedIPv4(ip: string): string | undefined {
  const g = ipv6Groups(ip);
  if (!g) return undefined;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && g[5] === 0xffff) return v4(g[6], g[7]);
  if (zero(0, 6) && (g[6] !== 0 || g[7] > 1)) return v4(g[6], g[7]); // not :: or ::1
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return undefined;
}

function addressIsBlocked(ip: string, allowPrivate: boolean): boolean {
  const { addr, family } = normalize(ip.replace(/%.*$/, '')); // a zone id (fe80::1%eth0) is not part of the address
  try {
    if (alwaysBlock.check(addr, family)) return true;
    if (!allowPrivate && privateBlock.check(addr, family)) return true;
  } catch {
    return true; // not an address BlockList reads: refuse it
  }
  const v4 = family === 'ipv6' ? embeddedIPv4(addr) : undefined;
  return v4 !== undefined && addressIsBlocked(v4, allowPrivate);
}

// Docker convenience, only when private targets are explicitly allowed.
function rewriteLocalhostForDocker(url: URL): void {
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
    url.hostname = 'host.docker.internal';
  }
}

/**
 * Validate a tenant-controlled URL and return the URL string to fetch. Throws
 * {@link WebhookUrlError} if the scheme is unsupported or the target resolves to
 * a blocked address. Callers should fetch with `redirect: 'error'`.
 *
 * `allowPrivate: false` blocks private targets even when WEBHOOK_ALLOW_PRIVATE_TARGETS is set, for URLs that are
 * never internal (a browser's push service).
 */
export async function assertWebhookUrlSafe(rawUrl: string, opts: { allowPrivate?: boolean } = {}): Promise<string> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError('Invalid webhook URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebhookUrlError(`Unsupported webhook URL scheme "${url.protocol}"`);
  }

  const allowPrivate = opts.allowPrivate ?? allowPrivateTargets();
  if (allowPrivate) {
    rewriteLocalhostForDocker(url);
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, ''); // strip IPv6 brackets

  // Literal IP: validate directly, no DNS.
  if (isIPv4(hostname) || isIPv6(hostname)) {
    if (addressIsBlocked(hostname, allowPrivate)) {
      throw new WebhookUrlError('Webhook target address is not allowed');
    }
    return url.toString();
  }

  // Hostname: resolve every address and validate each.
  let results: Array<{ address: string; family: number }>;
  try {
    results = await lookup(hostname, { all: true });
  } catch {
    throw new WebhookUrlError(`Webhook host "${hostname}" could not be resolved`);
  }
  if (results.length === 0) {
    throw new WebhookUrlError(`Webhook host "${hostname}" did not resolve`);
  }
  for (const { address } of results) {
    if (addressIsBlocked(address, allowPrivate)) {
      throw new WebhookUrlError('Webhook target resolves to a blocked address');
    }
  }

  return url.toString();
}

/**
 * A lookup for net.connect that refuses a blocked address. It runs when the socket dials, on the addresses it may dial,
 * so a name that resolved to a public address when the URL was checked and resolves to an internal one now (DNS
 * rebinding) is refused.
 */
export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dialLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      const list = addresses as unknown as LookupAddress[];
      if (list.length === 0 || list.some(({ address }) => addressIsBlocked(address, allowPrivate))) {
        return callback(new WebhookUrlError('Target resolves to a blocked address'), '');
      }
      if (options.all) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  };
}

const agents = new Map<string, http.Agent>();

/** An agent whose every connection goes through guardedLookup, for a client that takes an agent (web-push). */
export function guardedAgent(protocol: 'https:', allowPrivate: boolean): https.Agent;
export function guardedAgent(protocol: 'http:' | 'https:', allowPrivate: boolean): http.Agent;
export function guardedAgent(protocol: 'http:' | 'https:', allowPrivate: boolean): http.Agent {
  const key = `${protocol}${allowPrivate}`;
  let agent = agents.get(key);
  if (!agent) {
    const options = { lookup: guardedLookup(allowPrivate) };
    agent = protocol === 'https:' ? new https.Agent(options) : new http.Agent(options);
    agents.set(key, agent);
  }
  return agent;
}

export interface SafeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** On a 3xx: 'error' (the default) rejects, 'manual' resolves with it. A redirect is never followed. */
  redirect?: 'error' | 'manual';
}

/** Headers the request itself sets: a caller's (a webhook's custom headers) never replace them. */
const OWN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);

/**
 * fetch() for a URL a tenant chose. The URL passes assertWebhookUrlSafe, and its connection passes guardedLookup, so a
 * name that turns internal only when it is dialed (DNS rebinding) is refused too. A redirect is never followed.
 * Resolves with a standard Response whose body streams. Rejects with WebhookUrlError for a refused target, with the
 * signal's reason when it aborts (a TimeoutError for AbortSignal.timeout), and with the network error otherwise.
 * `allowPrivate` defaults to WEBHOOK_ALLOW_PRIVATE_TARGETS.
 */
export async function safeFetch(rawUrl: string, init: SafeFetchInit = {}, opts: { allowPrivate?: boolean } = {}): Promise<Response> {
  const allowPrivate = opts.allowPrivate ?? allowPrivateTargets();
  const url = new URL(await assertWebhookUrlSafe(rawUrl, { allowPrivate }));
  const { body, signal } = init;
  const merged = new Headers({ accept: '*/*', 'user-agent': 'MultiWA' });
  for (const [name, value] of Object.entries(init.headers ?? {})) merged.set(name, value);
  const headers: Record<string, string> = {};
  merged.forEach((value, name) => {
    if (!OWN_HEADERS.has(name)) headers[name] = value;
  });
  if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
  signal?.throwIfAborted();
  const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
  return new Promise<Response>((resolve, reject) => {
    const req = (protocol === 'https:' ? https : http).request(
      url,
      { method: init.method ?? 'GET', headers, agent: guardedAgent(protocol, allowPrivate), signal },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && init.redirect !== 'manual') {
          res.destroy();
          return reject(new TypeError(`Redirect not followed: HTTP ${status}`));
        }
        try {
          const head = new Headers();
          for (const [name, value] of Object.entries(res.headers)) for (const v of [value ?? []].flat()) head.append(name, v);
          const empty = status === 204 || status === 205 || status === 304 || req.method === 'HEAD';
          const stream = empty ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
          resolve(new Response(stream, { status, statusText: res.statusMessage, headers: head }));
        } catch (e) {
          res.destroy();
          reject(e);
        }
      },
    );
    req.on('error', (e) => reject(signal?.aborted ? signal.reason : e));
    req.end(body);
  });
}
