// Tests for the shared inbound-media helper: the same logic the api and the worker use to keep a downloaded WhatsApp
// media, in the inbound media store, or inline under a size cap so an oversized base64 payload can't bloat the
// messages table.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { applyInboundMedia, apiBaseUrl, inboundInlineMaxBytes, inboundMediaMaxBytes, keepInboundMedia, type InboundMediaStore } from '@multiwa/engine-runtime';

// A ~N-byte media: base64 length ≈ 4/3 * bytes, so to get `bytes` decoded we need
// a base64 string of length ceil(bytes * 4 / 3).
const b64OfBytes = (bytes: number) => 'A'.repeat(Math.ceil((bytes * 4) / 3));

describe('applyInboundMedia', () => {
  it('leaves content untouched when there is no media', () => {
    const content: any = {};
    expect(applyInboundMedia(content, null)).toBe(content);
    expect(content).toEqual({});
  });

  it('sets metadata but no url when the media has no data', () => {
    const content: any = {};
    applyInboundMedia(content, { mimetype: 'image/png', filename: 'x.png' });
    expect(content).toMatchObject({ mimetype: 'image/png', filename: 'x.png', hasMedia: true });
    expect(content.url).toBeUndefined();
  });

  it('inlines a base64 data URL when under the cap', () => {
    const content: any = {};
    applyInboundMedia(content, { mimetype: 'image/jpeg', data: 'aGVsbG8=' }, 1024);
    expect(content.url).toBe('data:image/jpeg;base64,aGVsbG8=');
    expect(content.hasMedia).toBe(true);
    expect(content.mediaOmitted).toBeUndefined();
    expect(content.mediaBytes).toBeGreaterThan(0);
  });

  it('does NOT inline oversized media — flags mediaOmitted instead', () => {
    const content: any = {};
    const maxBytes = 1024;
    applyInboundMedia(content, { mimetype: 'video/mp4', data: b64OfBytes(maxBytes * 4) }, maxBytes);
    expect(content.url).toBeUndefined();
    expect(content.mediaOmitted).toBe(true);
    expect(content.hasMedia).toBe(true);
    expect(content.mediaBytes).toBeGreaterThan(maxBytes);
  });

  it('defaults the cap to 64 MB, and takes MAX_INBOUND_MEDIA_BYTES', () => {
    expect(inboundMediaMaxBytes()).toBe(64 * 1024 * 1024);
    vi.stubEnv('MAX_INBOUND_MEDIA_BYTES', '1000');
    expect(inboundMediaMaxBytes()).toBe(1000);
    vi.stubEnv('MAX_INBOUND_MEDIA_BYTES', 'lots');
    expect(inboundMediaMaxBytes()).toBe(64 * 1024 * 1024);
    vi.unstubAllEnvs();
  });

  it('inlines in the database (and a backfill) at most 5 MB, or less when MAX_INBOUND_MEDIA_BYTES says so', () => {
    expect(inboundInlineMaxBytes()).toBe(5 * 1024 * 1024);
    vi.stubEnv('MAX_INBOUND_MEDIA_BYTES', '1000');
    expect(inboundInlineMaxBytes()).toBe(1000);
    vi.unstubAllEnvs();
  });
});

describe('keepInboundMedia', () => {
  const store = () => ({ put: vi.fn().mockResolvedValue(undefined) }) as unknown as InboundMediaStore & { put: ReturnType<typeof vi.fn> };
  const FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the media in the store, under the profile, and links the API's route to it", async () => {
    const kept = store();
    const content: any = await keepInboundMedia({}, { mimetype: 'audio/ogg; codecs=opus', filename: 'note.ogg', data: 'aGVsbG8=' }, 'p1', kept);

    const [key, bytes, type] = kept.put.mock.calls[0];
    expect(key).toMatch(/^inbound\/p1\/[0-9a-f-]{36}\.ogg$/);
    expect(bytes.toString()).toBe('hello');
    expect(type).toBe('audio/ogg');
    expect(content).toEqual({
      mimetype: 'audio/ogg; codecs=opus',
      filename: 'note.ogg',
      hasMedia: true,
      mediaBytes: 5,
      mediaKey: key,
      url: `${apiBaseUrl()}/messages/media/p1/${key.slice('inbound/p1/'.length)}`,
    });
  });

  it('a type it does not know is kept as .bin, and one with no type as a download', async () => {
    const kept = store();
    await keepInboundMedia({}, { mimetype: 'application/zip', data: 'aGVsbG8=' }, 'p1', kept);
    await keepInboundMedia({}, { data: 'aGVsbG8=' }, 'p1', kept);
    expect(kept.put.mock.calls.map((c: any[]) => [c[0].split('.').pop(), c[2]])).toEqual([['bin', 'application/zip'], ['bin', 'application/octet-stream']]);
    expect(kept.put.mock.calls[0][0].slice('inbound/p1/'.length)).toMatch(FILE);
  });

  it('keeps nothing over MAX_INBOUND_MEDIA_BYTES: it is flagged, as before', async () => {
    vi.stubEnv('MAX_INBOUND_MEDIA_BYTES', '1024');
    const kept = store();
    const content: any = await keepInboundMedia({}, { mimetype: 'video/mp4', data: b64OfBytes(4096) }, 'p1', kept);
    expect(kept.put).not.toHaveBeenCalled();
    expect(content).toMatchObject({ hasMedia: true, mediaOmitted: true });
    expect(content.url).toBeUndefined();
  });

  it('without a store, inlines the media up to 5 MB, as before', async () => {
    const small: any = await keepInboundMedia({}, { mimetype: 'image/jpeg', data: 'aGVsbG8=' }, 'p1', null);
    expect(small.url).toBe('data:image/jpeg;base64,aGVsbG8=');
    const big: any = await keepInboundMedia({}, { mimetype: 'video/mp4', data: b64OfBytes(6 * 1024 * 1024) }, 'p1', null);
    expect(big).toMatchObject({ mediaOmitted: true });
    expect(big.url).toBeUndefined();
  });

  it('inlines it when the store fails, and says so', async () => {
    const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const kept = store();
    kept.put.mockRejectedValueOnce(new Error('disk full'));
    const content: any = await keepInboundMedia({}, { mimetype: 'image/jpeg', data: 'aGVsbG8=' }, 'p1', kept);
    expect(content.url).toBe('data:image/jpeg;base64,aGVsbG8=');
    expect(content.mediaKey).toBeUndefined();
    expect(warned).toHaveBeenCalledWith('An inbound media was not stored, so it is kept in the database if it is small enough: disk full');
    warned.mockRestore();
  });

  it('a media with no data keeps its type and name only, and asks no store', async () => {
    const kept = store();
    const content: any = await keepInboundMedia({}, { mimetype: 'image/png', filename: 'x.png' }, 'p1', kept);
    expect(content).toEqual({ mimetype: 'image/png', filename: 'x.png', hasMedia: true });
    expect(kept.put).not.toHaveBeenCalled();
    expect(await keepInboundMedia({ text: 'hi' } as any, null, 'p1', kept)).toEqual({ text: 'hi' });
  });
});
