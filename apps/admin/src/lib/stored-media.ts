// A media a customer sent is kept on the server and read with the login (GET /messages/media/:profileId/:file): an
// <img>, <video> or <audio> cannot send the Bearer header, so the dashboard fetches the bytes and shows a blob: of them.
'use client';

import { useEffect, useState } from 'react';
import { api } from './api';
import { storedMediaPath } from './media-url';

/**
 * A blob: URL of the stored media at this URL: '' while it loads, null when it could not be loaded, '' for any other
 * URL. It is revoked when the URL changes and when the caller unmounts.
 * ponytail: each media shown is fetched whole, a long video too; play one by byte ranges if that ever weighs.
 */
export function useStoredMedia(url?: string): string | null {
  const path = storedMediaPath(url);
  const [src, setSrc] = useState<string | null>('');
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    let made = '';
    setSrc('');
    void api.fetchBlob(path, abort.signal).then(({ blob }) => {
      if (abort.signal.aborted) return;
      if (!blob) return setSrc(null);
      made = URL.createObjectURL(blob);
      setSrc(made);
    });
    return () => {
      abort.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [path]);
  return path ? src : '';
}

/** Saves a stored media under this name, fetched with the login first. False when it could not be fetched. */
export async function saveStoredMedia(path: string, filename: string): Promise<boolean> {
  const { blob } = await api.fetchBlob(path);
  if (!blob) return false;
  const href = URL.createObjectURL(blob);
  Object.assign(document.createElement('a'), { href, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
  return true;
}
