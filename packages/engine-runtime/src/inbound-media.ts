// MultiWA Gateway - Inbound media handling (shared engine runtime)
// packages/engine-runtime/src/inbound-media.ts
//
// Single implementation of "keep a downloaded inbound WhatsApp media with its message", shared by the api and the
// worker. The media goes to the inbound media store (inbound-media-store.ts), read back through the API with a login.
// Without that store it is inlined as a base64 data URL, as before, up to 5 MB: large data URLs in the messages table
// bloat Postgres, so bigger media is not kept.

import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { apiBaseUrl } from './outbound-media';
import { inboundMediaStore, type InboundMediaStore } from './inbound-media-store';

export interface InboundMediaLike {
  mimetype?: string;
  filename?: string;
  /** base64-encoded media payload (no data: prefix). */
  data?: string;
}

export interface InboundMediaContent {
  mimetype?: string;
  filename?: string;
  hasMedia?: boolean;
  url?: string;
  /** Set when the media exceeded the cap and was NOT inlined. */
  mediaOmitted?: boolean;
  /** Decoded size of the media in bytes (present whenever `data` was). */
  mediaBytes?: number;
  /** Where the inbound media store keeps it (inbound/<profileId>/<file>); `url` is the API's route to it. */
  mediaKey?: string;
}

const DEFAULT_MAX_INBOUND_MEDIA_BYTES = 64 * 1024 * 1024; // 64 MB
/** The most a media inlined in the database may be: without a store, or when the store fails. */
const INLINE_MAX_BYTES = 5 * 1024 * 1024;

/** The largest inbound media kept. Override with MAX_INBOUND_MEDIA_BYTES. */
export function inboundMediaMaxBytes(): number {
  const n = Number(process.env.MAX_INBOUND_MEDIA_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_INBOUND_MEDIA_BYTES;
}

/** The largest media inlined in the database as a data URL: without a store, when the store fails, and in a backfill. */
export function inboundInlineMaxBytes(): number {
  return Math.min(inboundMediaMaxBytes(), INLINE_MAX_BYTES);
}

/** Decoded byte length of a base64 string (ignoring padding subtleties). */
function base64Bytes(b64: string): number {
  return Math.floor((b64.length * 3) / 4);
}

/**
 * Populate `content` from a downloaded inbound media object. The base64 data URL
 * is inlined ONLY when it is under the size cap (default 5 MB); oversized media
 * is flagged (`mediaOmitted`) instead of stored, so a single large video can't
 * bloat the messages table / exhaust the DB. Returns the (mutated) content.
 */
export function applyInboundMedia<T extends InboundMediaContent>(
  content: T,
  media: InboundMediaLike | null | undefined,
  maxBytes: number = inboundMediaMaxBytes(),
): T {
  if (!media) return content;
  content.mimetype = media.mimetype;
  content.filename = media.filename;
  content.hasMedia = true;
  if (media.data) {
    const bytes = base64Bytes(media.data);
    content.mediaBytes = bytes;
    if (bytes <= maxBytes) {
      content.url = `data:${media.mimetype};base64,${media.data}`;
    } else {
      content.mediaOmitted = true;
    }
  }
  return content;
}

/** The extension a stored media gets by its type, and the type the API serves it as. Any other type is stored as .bin. */
export const INBOUND_MEDIA_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  '3gp': 'video/3gpp',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  amr: 'audio/amr',
  wav: 'audio/wav',
  pdf: 'application/pdf',
};
const EXTENSION_OF: Record<string, string> = Object.fromEntries(Object.entries(INBOUND_MEDIA_TYPES).map(([ext, type]) => [type, ext]));

const logger = new Logger('InboundMedia');

/**
 * As applyInboundMedia, keeping the media in the inbound media store: `url` is then the API's route to it, which
 * needs a login. Up to MAX_INBOUND_MEDIA_BYTES (64 MB by default). Without a store, or when the store fails, the media
 * is inlined as before, up to 5 MB.
 */
export async function keepInboundMedia<T extends InboundMediaContent>(
  content: T,
  media: InboundMediaLike | null | undefined,
  profileId: string,
  store?: InboundMediaStore | null,
): Promise<T> {
  const maxBytes = inboundMediaMaxBytes();
  const inline = () => applyInboundMedia(content, media, inboundInlineMaxBytes());
  if (!media?.data || base64Bytes(media.data) > maxBytes) return inline();
  const kept = store === undefined ? await inboundMediaStore() : store;
  if (!kept) return inline();
  const bytes = Buffer.from(media.data, 'base64');
  const type = (media.mimetype ?? '').split(';')[0].trim().toLowerCase();
  const file = `${randomUUID()}.${EXTENSION_OF[type] ?? 'bin'}`;
  const key = `inbound/${profileId}/${file}`;
  try {
    await kept.put(key, bytes, type || 'application/octet-stream');
  } catch (e) {
    logger.warn(`An inbound media was not stored, so it is kept in the database if it is small enough: ${(e as Error).message}`);
    return inline();
  }
  content.mimetype = media.mimetype;
  content.filename = media.filename;
  content.hasMedia = true;
  content.mediaBytes = bytes.length;
  content.mediaKey = key;
  content.url = `${apiBaseUrl()}/messages/media/${profileId}/${file}`;
  return content;
}
