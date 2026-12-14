// MultiWA Gateway - media named by URL in a send (shared engine runtime)
// packages/engine-runtime/src/outbound-media.ts
//
// A send may name its image, video, audio or document by URL. MultiWA downloads it
// itself and hands the engine the bytes. Left to the engines, whatsapp-web.js fetches
// any URL from the server, following redirects with no size or time limit, and
// Baileys reads a value that is not http(s) as a path on the server's disk.
//
// The URL must be http(s) and pass the SSRF rule, checked again on the address dialed
// (safeFetch). Private addresses are refused unless MEDIA_ALLOW_PRIVATE_TARGETS=true, whatever
// WEBHOOK_ALLOW_PRIVATE_TARGETS says: any member can send media, so with that flag any
// member could read the private network into a chat. The exception is a URL of this
// server's own uploads, which may sit on a private host: the S3 bucket, or the API's
// /uploads/file/. A redirect is not followed, and the body is read up to MAX_MEDIA_BYTES
// within MEDIA_TIMEOUT_MS.

import { HttpException, HttpStatus } from '@nestjs/common';
import { safeFetch, WebhookUrlError } from './webhook-safety';
import { storageEnv } from './storage-settings';

/** Larger than any upload MultiWA takes (16 MB media, 20 MB documents), and still bounded. */
export const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 60_000;

/** Reads a response body up to `max` bytes. Returns null, and stops reading, when it is larger. */
export async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

/**
 * This API's own base URL, `/api/v1` included: API_BASE_URL, else where main.ts listens (API_PORT, else PORT, else
 * 3000), on localhost when it binds every address. Local uploads are linked, and served, under it at `/uploads/file/`.
 */
export function apiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.API_BASE_URL) return trimSlashes(env.API_BASE_URL);
  const bound = env.API_HOST;
  const host = !bound || bound === '0.0.0.0' || bound === '::' ? 'localhost' : bound.includes(':') ? `[${bound}]` : bound;
  return `http://${host}:${env.API_PORT || env.PORT || '3000'}/api/v1`;
}

/** `base` without its trailing slashes, in one pass (a `/\/+$/` replace backtracks on a run of slashes). */
export function trimSlashes(base: string): string {
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') end--;
  return base.slice(0, end);
}

/** The URL prefixes of this server's own uploads, from the settings the storage adapters read (storageEnv). */
function ownUploadPrefixes(env: NodeJS.ProcessEnv = storageEnv()): string[] {
  const bucket = env.S3_BUCKET || 'multiwa-media';
  const s3 = [env.S3_PUBLIC_URL, env.S3_ENDPOINT].filter((b): b is string => !!b).map((b) => `${trimSlashes(b)}/${bucket}/`);
  return [...s3, `${apiBaseUrl(env)}/uploads/file/`];
}

const refused = (message: string) => new HttpException({ error: 'MEDIA_URL_REFUSED', message }, HttpStatus.BAD_REQUEST);
const unavailable = (message: string) => new HttpException({ error: 'MEDIA_URL_UNAVAILABLE', message }, HttpStatus.BAD_GATEWAY);

/**
 * Returns `content` with the media its `url` names as `base64`, and no `url`. Content without a url comes back as it is.
 * Throws an HttpException: 400 MEDIA_URL_REFUSED for a URL MultiWA does not fetch or an answer it does not take (a
 * retry gets the same), 502 MEDIA_URL_UNAVAILABLE when the server could not be reached (a retry may work).
 */
export interface OutboundMedia {
  url?: string;
  base64?: string;
  mimetype?: string;
  filename?: string;
  [key: string]: unknown;
}

export async function resolveOutboundMedia(content: OutboundMedia): Promise<OutboundMedia> {
  if (typeof content.url !== 'string' || content.url === '') return content;
  const { url: raw, ...rest } = content;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refused('Media URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refused('Media URL must be http or https');

  const own = ownUploadPrefixes().some((prefix) => url.href.startsWith(prefix));
  const signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
  let res: Response;
  try {
    res = own
      ? // The browser reaches MinIO on localhost:9000; this server reaches it over the Docker network.
        await fetch(url.href.replace('://localhost:9000', '://minio:9000').replace('://127.0.0.1:9000', '://minio:9000'), { redirect: 'manual', signal })
      : await safeFetch(url.href, { redirect: 'manual', signal }, { allowPrivate: process.env.MEDIA_ALLOW_PRIVATE_TARGETS === 'true' });
  } catch (e) {
    if (e instanceof WebhookUrlError) throw refused('Media URL host does not resolve, or resolves to an address MultiWA does not fetch');
    throw unavailable((e as Error).name === 'TimeoutError' ? 'Media URL timed out' : 'Media URL could not be reached');
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 500) throw unavailable(`Media URL answered HTTP ${res.status}`);
    throw refused(`Media URL answered HTTP ${res.status}`);
  }
  const body = await readCapped(res, MAX_MEDIA_BYTES);
  if (!body) throw refused(`Media is larger than ${MAX_MEDIA_BYTES / 1024 / 1024} MB`);

  // As the engines did: the answer's own type first, the caller's (often just a default) when it has none.
  const served = (res.headers.get('content-type') ?? '').split(';')[0].trim();
  const mimetype = served && served !== 'application/octet-stream' ? served : content.mimetype || served || 'application/octet-stream';
  let filename = content.filename;
  if (!filename) {
    const last = url.pathname.split('/').pop();
    try {
      filename = last ? decodeURIComponent(last) : undefined;
    } catch {
      filename = last;
    }
  }
  return { ...rest, base64: body.toString('base64'), mimetype, ...(filename ? { filename } : {}) };
}
