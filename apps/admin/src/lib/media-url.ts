// Where the dashboard loads a message's media from (content.url).

/** A file uploaded to this server, by the path the API serves it at (apps/api/.../media-file.controller.ts). */
const OWN_UPLOAD = /\/uploads\/file\/(media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,5})$/;

const STORED = /\/messages\/media\/([0-9a-f-]{36})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,5})$/;

/**
 * The API path of a media a customer sent, kept on the server (GET /messages/media/:profileId/:file), from its URL;
 * null for any other URL. It is read with the login only: see stored-media.ts.
 */
export function storedMediaPath(url?: string): string | null {
  if (!url) return null;
  let path: string;
  try {
    path = new URL(url, 'http://localhost').pathname;
  } catch {
    return null;
  }
  const m = path.match(STORED);
  return m ? `/messages/media/${m[1]}/${m[2]}` : null;
}

/**
 * A message's media URL as this browser can load it, or '' for one it must not open.
 *
 * - Only http(s): content.url is the sender's, and a `javascript:`/`data:`/`vbscript:` URL in an <a href> or
 *   window.open would be stored XSS in the dashboard's origin. A relative path stays same-origin.
 * - A file uploaded to this server is linked under the API's own base URL, often one only the server reaches
 *   (`http://localhost:3333/api/v1`, `http://api:3333/api/v1`); links from before 2.2.1 lack the `/api/v1`. The
 *   browser loads it through this dashboard's `/api/v1`, like every API call, and the file route answers same-origin
 *   requests only (Cross-Origin-Resource-Policy).
 * - MinIO's Docker hostname becomes localhost, where the browser reaches it.
 * - A media a customer sent is '': it loads with the login only (storedMediaPath).
 */
export const fixMediaUrl = (url?: string): string => {
  if (!url || storedMediaPath(url)) return '';
  const normalized = url.replace(/http:\/\/minio:9000/g, 'http://localhost:9000');
  let parsed: URL;
  try {
    parsed = new URL(normalized, 'http://localhost');
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  const own = parsed.pathname.match(OWN_UPLOAD);
  return own ? `/api/v1/uploads/file/${own[1]}` : normalized;
};
